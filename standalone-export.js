(function (global) {
  'use strict';

  const encoder = new TextEncoder();
  const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    }
    return value;
  });

  // ZIP with stored entries. Binary buffers are added directly to the Blob.
  function createZip(files) {
    const chunks = [];
    const directory = [];
    let offset = 0;
    let directorySize = 0;
    const maxSize = 0xffffffff;
    if (files.length >= 0xffff) throw new Error('ZIP entry limit exceeded.');

    for (const [path, content] of files) {
      const name = encoder.encode(path);
      const data = typeof content === 'string' ? encoder.encode(content) : content;
      const length = data.byteLength;
      if (length >= maxSize || offset + 30 + name.length + length >= maxSize) {
        throw new Error('The standalone exceeds the ZIP size limit.');
      }

      let crc = 0xffffffff;
      for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
      crc ^= 0xffffffff;

      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x800, true);
      local.setUint16(12, 0x21, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, length, true);
      local.setUint32(22, length, true);
      local.setUint16(26, name.length, true);
      chunks.push(local.buffer, name, data);

      const central = new DataView(new ArrayBuffer(46));
      central.setUint32(0, 0x02014b50, true);
      central.setUint16(4, 20, true);
      central.setUint16(6, 20, true);
      central.setUint16(8, 0x800, true);
      central.setUint16(14, 0x21, true);
      central.setUint32(16, crc, true);
      central.setUint32(20, length, true);
      central.setUint32(24, length, true);
      central.setUint16(28, name.length, true);
      central.setUint32(42, offset, true);
      directory.push(central.buffer, name);
      directorySize += 46 + name.length;
      offset += 30 + name.length + length;
    }

    if (offset + directorySize + 22 >= maxSize) throw new Error('The standalone exceeds the ZIP size limit.');
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, directorySize, true);
    end.setUint32(16, offset, true);
    return new Blob([...chunks, ...directory, end.buffer], { type: 'application/zip' });
  }

  function cppString(value) {
    // Use fixed-width octal escapes for UTF-8 bytes outside safe printable ASCII.
    const bytes = encoder.encode(value);
    return '"' + Array.from(bytes, (byte) => (
      byte >= 32 && byte < 127 && byte !== 34 && byte !== 92
        ? String.fromCharCode(byte)
        : '\\' + byte.toString(8).padStart(3, '0')
    )).join('') + '"';
  }

  function positiveUint(value, fallback = 1) {
    const number = Number(value ?? fallback);
    if (!Number.isInteger(number) || number < 1 || number > 0xffffffff) {
      throw new Error('Invalid simulation dimension or repeat count: ' + value);
    }
    return number;
  }

  function buildProject(project, options, core) {
    const files = [];
    const bufferIndices = new Map(project.textures.map((texture, index) => [texture.id, index]));
    const shaders = new Map(project.shaders.map((shader) => [shader.id, { ...shader }]));
    const shaderIndices = new Map();
    const shaderDefinitions = [];
    const bufferDefinitions = project.textures.map((texture, index) => {
      const type = core.normalizeTextureType(texture.type);
      const kinds = { int: 'I32', uint: 'U32', float: 'F32', vec3f: 'Vec3', vec4f: 'Vec4' };
      const dimensions = ['x', 'y', 'z'].map((axis) => positiveUint(texture.size[axis]));
      const initial = core.flattenTextureToTypedArray(texture);
      const path = 'buffer-' + index + '.bin';
      files.push(['simulation/' + path, new Uint8Array(initial.buffer, initial.byteOffset, initial.byteLength)]);
      return '    {' + [cppString(texture.name), cppString(path), ...dimensions, 'ValueType::' + kinds[type], initial.byteLength].join(', ') + '},';
    });

    const translate = (key, fallback) => project.t?.(key, null, fallback) ?? fallback;

    function getShaderIndex(id) {
      if (shaderIndices.has(id)) return shaderIndices.get(id);
      const shader = shaders.get(id);
      if (!shader) throw new Error(translate('export.invalid_pass', 'An active pass has no compute shader.'));
      const selected = core.getShaderSelectedTextures(shader, project.textures, project.device);
      const primary = selected[0];
      const primaryName = primary ? core.sanitizedIdentifier(primary.name || 'Buffer1', 'Buffer1') : null;
      const code = core.buildSingleShaderWGSLWithMap(
        project, shader, core.USER_BINDING_OFFSET, primaryName, primary?.type,
      ).code;
      const index = shaderIndices.size;
      const path = 'shader-' + index + '.wgsl';
      const indices = selected.map((texture) => bufferIndices.get(texture.id));
      files.push(['simulation/' + path, code]);
      shaderDefinitions.push('    {' + [cppString(path), cppString(core.sanitizeEntryName(shader.name)), '{' + indices.join(', ') + '}'].join(', ') + '},');
      shaderIndices.set(id, index);
      return index;
    }

    if (!core.validateLoopStructure(project.pipeline)) {
      throw new Error(translate('export.invalid_loop', 'The pass list contains an unmatched loop marker.'));
    }

    const commands = [];
    const loops = [];
    let maxDispatch = 1;
    let activePasses = 0;
    for (const pass of project.pipeline) {
      if (pass.type === 'loopStart') {
        loops.push(commands.length);
        commands.push({ repeat: positiveUint(Math.max(1, parseInt(pass.repeat, 10) || 1)) });
      } else if (pass.type === 'loopEnd') {
        const start = loops.pop();
        if (start === commands.length - 1) commands.pop();
        else commands.push({ start });
      } else if ((pass.type || 'step') === 'step' && pass.activated !== false) {
        const dimensions = ['x', 'y', 'z'].map((axis) => positiveUint(pass.dispatch?.[axis] || 1));
        maxDispatch = Math.max(maxDispatch, ...dimensions);
        commands.push({ shader: getShaderIndex(pass.shaderId), dimensions });
        activePasses += 1;
      }
    }
    if (!activePasses) throw new Error(translate('export.no_pass', 'Add an active compute pass before exporting.'));

    const instructions = commands.map((command) => {
      if ('repeat' in command) return '    {Op::Loop, ' + command.repeat + '},';
      if ('start' in command) return '    {Op::End, ' + command.start + '},';
      return '    {Op::Dispatch, ' + [command.shader, ...command.dimensions].join(', ') + '},';
    });

    const uniformBindings = ['step', 'mouseX', 'mouseY', 'mouseZ', 'mouseBtn', 'key']
      .map((key) => core.UNIFORM_BINDINGS[key]);
    files.push(['project.inc', [
      'const char* projectName = ' + cppString(options.name) + ';',
      'constexpr bool view2D = ' + Boolean(options.view2D) + ';',
      'constexpr bool view3D = ' + Boolean(options.view3D) + ';',
      'constexpr size_t initialBuffer = ' + (bufferIndices.get(options.selectedBufferId) ?? 0) + ';',
      'constexpr uint32_t firstStorageBinding = ' + core.BUFFER_BINDING_OFFSET + ';',
      'constexpr std::array<uint32_t, 6> uniformBindings = {' + uniformBindings.join(', ') + '};',
      'constexpr uint32_t maxDispatch = ' + maxDispatch + ';',
      'const std::vector<BufferSpec> bufferSpecs = {', ...bufferDefinitions, '};',
      'const std::vector<ShaderSpec> shaderSpecs = {', ...shaderDefinitions, '};',
      'const std::vector<Instruction> instructions = {', ...instructions, '};',
      '',
    ].join('\n')]);

    files.push(['CMakeLists.txt', [
      'cmake_minimum_required(VERSION 3.24)',
      'project(WebGPUStudioStandalone LANGUAGES C CXX)',
      'set(CMAKE_CXX_STANDARD 20)',
      'set(CMAKE_CXX_STANDARD_REQUIRED ON)',
      'find_package(Threads REQUIRED)',
      'find_package(Dawn REQUIRED CONFIG)',
      'add_executable(standalone main.cpp)',
      'target_link_libraries(standalone PRIVATE dawn::webgpu_dawn)',
      ...(options.view2D || options.view3D ? [
        'include(FetchContent)',
        'set(BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)',
        'find_package(raylib 5.5 QUIET)',
        'if(NOT TARGET raylib)',
        '  FetchContent_Declare(raylib GIT_REPOSITORY https://github.com/raysan5/raylib.git GIT_TAG 5.5 GIT_SHALLOW TRUE)',
        '  FetchContent_MakeAvailable(raylib)',
        'endif()',
        'target_compile_definitions(standalone PRIVATE WITH_VISUALIZATION)',
        'target_link_libraries(standalone PRIVATE raylib)',
      ] : []),
      'add_custom_target(simulation_assets ALL',
      '  COMMAND ${CMAKE_COMMAND} -E copy_directory',
      '    "${CMAKE_CURRENT_SOURCE_DIR}/simulation" "$<TARGET_FILE_DIR:standalone>/simulation"',
      '  VERBATIM)',
      'add_dependencies(standalone simulation_assets)',
      'if(WIN32)',
      '  set(target_arch "${CMAKE_CXX_COMPILER_ARCHITECTURE_ID}")',
      '  if(NOT target_arch)',
      '    set(target_arch "${CMAKE_SYSTEM_PROCESSOR}")',
      '  endif()',
      '  string(TOLOWER "${target_arch}" target_arch)',
      '  if(target_arch MATCHES "arm64|aarch64")',
      '    set(dxc_arch arm64)',
      '  elseif(CMAKE_SIZEOF_VOID_P EQUAL 8)',
      '    set(dxc_arch x64)',
      '  else()',
      '    set(dxc_arch x86)',
      '  endif()',
      '  find_path(STANDALONE_DXC_DIR NAMES dxcompiler.dll',
      '    HINTS ENV WindowsSdkDir "[HKLM/SOFTWARE/Microsoft/Windows Kits/Installed Roots;KitsRoot10]"',
      '    PATH_SUFFIXES "Redist/D3D/${dxc_arch}" NO_DEFAULT_PATH)',
      '  if(NOT STANDALONE_DXC_DIR)',
      '    message(STATUS "DXC runtime not found. For Direct3D 12, set STANDALONE_DXC_DIR.")',
      '  endif()',
      '  add_custom_command(TARGET standalone POST_BUILD COMMAND ${CMAKE_COMMAND}',
      '    "-DDXC_DIR=${STANDALONE_DXC_DIR}"',
      '    "-DDESTINATION=$<TARGET_FILE_DIR:standalone>"',
      '    "-DRUNTIME_DLLS=$<JOIN:$<TARGET_RUNTIME_DLLS:standalone>,;>"',
      '    -P "${CMAKE_CURRENT_SOURCE_DIR}/copy-runtime.cmake" VERBATIM)',
      'endif()',
      '',
    ].join('\n')]);
    files.push(['copy-runtime.cmake', [
      'foreach(name dxcompiler.dll dxil.dll d3dcompiler_47.dll)',
      '  if(EXISTS "${DXC_DIR}/${name}")',
      '    list(APPEND RUNTIME_DLLS "${DXC_DIR}/${name}")',
      '  endif()',
      'endforeach()',
      'foreach(dll IN LISTS RUNTIME_DLLS)',
      '  file(COPY "${dll}" DESTINATION "${DESTINATION}")',
      'endforeach()',
      '',
    ].join('\n')]);
    return files;
  }

  async function create(project, options, core) {
    const files = buildProject(project, options, core);
    const templates = ['main.cpp', 'README.md'];
    if (options.view2D || options.view3D) templates.push('visualization.inc');
    const templateFiles = await Promise.all(templates.map(async (name) => {
      const response = await fetch('standalone/' + name);
      if (!response.ok) throw new Error('HTTP ' + response.status + ' (' + name + ')');
      return [name, await response.text()];
    }));
    return createZip([...files, ...templateFiles]);
  }

  global.WebGPUStudioStandalone = { create };
})(typeof window !== 'undefined' ? window : globalThis);
