(function (global) {
  'use strict';

  const encoder = new TextEncoder();
  const backends = {
    wgsl: { extension: '.wgsl', templates: ['webgpu.inc'] },
    opencl: { extension: '.cl', templates: ['opencl.inc'], label: 'OpenCL' },
    cuda: { extension: '.cu', templates: ['cuda.inc', 'cuda-helpers.cuh'], label: 'CUDA' },
  };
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

  function buildSimulation(project, options, core, target) {
    const files = [];
    const backend = backends[target];
    const webGpu = target === 'wgsl';
    const cuda = target === 'cuda';
    const uniformBindings = ['step', 'mouseX', 'mouseY', 'mouseZ', 'mouseBtn', 'key']
      .map((key) => core.UNIFORM_BINDINGS[key]);
    const bufferIndices = new Map(project.textures.map((texture, index) => [texture.id, index]));
    const shaders = new Map(project.shaders.map((shader) => [shader.id, { ...shader }]));
    const shaderIndices = new Map();
    const shaderSpecs = [];
    const bufferSpecs = project.textures.map((texture, index) => {
      const type = core.normalizeTextureType(texture.type);
      const dimensions = ['x', 'y', 'z'].map((axis) => positiveUint(texture.size[axis]));
      const initial = core.flattenTextureToTypedArray(texture);
      const path = 'buffer-' + index + '.bin';
      files.push(['simulation/' + path, new Uint8Array(initial.buffer, initial.byteOffset, initial.byteLength)]);
      return { name: texture.name, file: path, dimensions, type, bytes: initial.byteLength };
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
      const path = 'shader-' + index + backend.extension;
      const indices = selected.map((texture) => bufferIndices.get(texture.id));
      let entryPoint = core.sanitizeEntryName(shader.name);
      let source = code;
      const shaderSpec = { file: path, buffers: indices };
      if (!webGpu) {
        const bindings = new Map(selected.map((texture, order) => [core.BUFFER_BINDING_OFFSET + order, {
          order, capacity: texture.size.x * texture.size.y * texture.size.z,
        }]));
        uniformBindings.forEach((binding, order) => bindings.set(binding, { order: selected.length + order }));
        try {
          if (cuda) {
            shaderSpec.launcher = 'launchShader' + index;
            source = global.WebGPUStudioCuda.translate(code, entryPoint, bindings, shaderSpec.launcher);
          } else {
            source = global.WebGPUStudioOpenCL.translate(code, entryPoint, bindings);
          }
        } catch (error) {
          throw new Error(shader.name + ' (' + backend.label + '): ' + error.message, { cause: error });
        }
        entryPoint = 'wgstudio_kernel';
      }
      files.push(['simulation/' + path, source]);
      shaderSpec.entryPoint = entryPoint;
      shaderSpecs.push(shaderSpec);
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

    return {
      files,
      simulation: {
        name: options.name,
        view2D: Boolean(options.view2D),
        view3D: Boolean(options.view3D),
        initialBuffer: bufferIndices.get(options.selectedBufferId) ?? 0,
        firstStorageBinding: core.BUFFER_BINDING_OFFSET,
        uniformBindings,
        maxDispatch,
        bufferSpecs,
        shaderSpecs,
        commands,
      },
    };
  }

  function buildCppProject(project, options, core, target) {
    const webGpu = target === 'wgsl';
    const cuda = target === 'cuda';
    const { files, simulation } = buildSimulation(project, options, core, target);
    const kinds = { int: 'I32', uint: 'U32', float: 'F32', vec3f: 'Vec3', vec4f: 'Vec4' };
    const bufferDefinitions = simulation.bufferSpecs.map(({ name, file, dimensions, type, bytes }) =>
      '    {' + [cppString(name), cppString(file), ...dimensions, 'ValueType::' + kinds[type], bytes].join(', ') + '},');
    const shaderDefinitions = simulation.shaderSpecs.map(({ file, entryPoint, buffers, launcher }) => {
      const fields = [cppString(file), cppString(entryPoint), '{' + buffers.join(', ') + '}'];
      if (launcher) fields.push(launcher);
      return '    {' + fields.join(', ') + '},';
    });
    const instructions = simulation.commands.map((command) => {
      if ('repeat' in command) return '    {Op::Loop, ' + command.repeat + '},';
      if ('start' in command) return '    {Op::End, ' + command.start + '},';
      return '    {Op::Dispatch, ' + [command.shader, ...command.dimensions].join(', ') + '},';
    });

    files.push(['project.inc', [
      'const char* projectName = ' + cppString(simulation.name) + ';',
      'constexpr bool view2D = ' + simulation.view2D + ';',
      'constexpr bool view3D = ' + simulation.view3D + ';',
      'constexpr size_t initialBuffer = ' + simulation.initialBuffer + ';',
      ...(webGpu ? [
        'constexpr uint32_t firstStorageBinding = ' + simulation.firstStorageBinding + ';',
        'constexpr std::array<uint32_t, 6> uniformBindings = {' + simulation.uniformBindings.join(', ') + '};',
        'constexpr uint32_t maxDispatch = ' + simulation.maxDispatch + ';',
      ] : cuda ? simulation.shaderSpecs.map(({ launcher }) =>
        'cudaError_t ' + launcher + '(dim3, void**, cudaStream_t);') : []),
      'const std::vector<BufferSpec> bufferSpecs = {', ...bufferDefinitions, '};',
      'const std::vector<ShaderSpec> shaderSpecs = {', ...shaderDefinitions, '};',
      'const std::vector<Instruction> instructions = {', ...instructions, '};',
      '',
    ].join('\n')]);

    files.push(['CMakeLists.txt', [
      'cmake_minimum_required(VERSION 3.24)',
      'project(WebGPUStudioStandalone LANGUAGES C CXX' + (cuda ? ' CUDA' : '') + ')',
      'set(CMAKE_CXX_STANDARD 20)',
      'set(CMAKE_CXX_STANDARD_REQUIRED ON)',
      'find_package(Threads REQUIRED)',
      'add_executable(standalone main.cpp)',
      ...(webGpu ? [
        'find_package(Dawn REQUIRED CONFIG)',
        'target_link_libraries(standalone PRIVATE dawn::webgpu_dawn)',
      ] : cuda ? [
        'target_sources(standalone PRIVATE', ...simulation.shaderSpecs.map(({ file }) => '  simulation/' + file), ')',
        'set_target_properties(standalone PROPERTIES CUDA_STANDARD 17 CUDA_STANDARD_REQUIRED ON CUDA_RUNTIME_LIBRARY Static)',
        'target_include_directories(standalone PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}" ${CMAKE_CUDA_TOOLKIT_INCLUDE_DIRECTORIES})',
        'target_compile_definitions(standalone PRIVATE WITH_CUDA)',
        'target_compile_options(standalone PRIVATE "$<$<COMPILE_LANG_AND_ID:CUDA,NVIDIA>:--fmad=false>")',
      ] : [
        'find_package(OpenCL QUIET)',
        'if(NOT TARGET OpenCL::OpenCL)',
        '  include(FetchContent)',
        '  FetchContent_Declare(opencl_headers GIT_REPOSITORY https://github.com/KhronosGroup/OpenCL-Headers.git GIT_TAG v2025.07.22 GIT_SHALLOW TRUE)',
        '  FetchContent_Declare(opencl_loader GIT_REPOSITORY https://github.com/KhronosGroup/OpenCL-ICD-Loader.git GIT_TAG v2025.07.22 GIT_SHALLOW TRUE)',
        '  set(OPENCL_ICD_LOADER_BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)',
        '  FetchContent_MakeAvailable(opencl_headers opencl_loader)',
        'endif()',
        'target_compile_definitions(standalone PRIVATE WITH_OPENCL)',
        'target_link_libraries(standalone PRIVATE OpenCL::OpenCL)',
      ]),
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
      ...(webGpu ? [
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
      ] : []),
      '  add_custom_command(TARGET standalone POST_BUILD COMMAND ${CMAKE_COMMAND}',
      ...(webGpu ? ['    "-DDXC_DIR=${STANDALONE_DXC_DIR}"'] : []),
      '    "-DDESTINATION=$<TARGET_FILE_DIR:standalone>"',
      '    "-DRUNTIME_DLLS=$<JOIN:$<TARGET_RUNTIME_DLLS:standalone>,;>"',
      '    -P "${CMAKE_CURRENT_SOURCE_DIR}/copy-runtime.cmake" VERBATIM)',
      'endif()',
      '',
    ].join('\n')]);
    files.push(['copy-runtime.cmake', [
      ...(webGpu ? [
        'foreach(name dxcompiler.dll dxil.dll d3dcompiler_47.dll)',
        '  if(EXISTS "${DXC_DIR}/${name}")',
        '    list(APPEND RUNTIME_DLLS "${DXC_DIR}/${name}")',
        '  endif()',
        'endforeach()',
      ] : []),
      'foreach(dll IN LISTS RUNTIME_DLLS)',
      '  file(COPY "${dll}" DESTINATION "${DESTINATION}")',
      'endforeach()',
      '',
    ].join('\n')]);
    return files;
  }

  const openClBuildInstructions = [
    '## Build', '',
    'Install CMake 3.24 or later, Git, a C++20 toolchain and an OpenCL driver.',
    'CMake looks for the OpenCL SDK and fetches the Khronos headers and ICD',
    'loader if needed. The OpenCL driver provides the actual compute device.', '',
    'From the directory where you extracted the archive:', '',
    '    cmake -S . -B build -DCMAKE_BUILD_TYPE=Release',
    '    cmake --build build --config Release', '',
    'For graphical views, CMake finds or builds raylib 5.5.', '',
    '## Shader conversion', '',
    'The .cl files are generated from the Studio WGSL shaders and are editable.',
    'The converter targets OpenCL C 1.2 and supports Studio storage buffers,',
    'scalar/vector arithmetic, helper functions, parameters and common control flow.',
    'Some WGSL constructs are outside this subset, including textures, atomics,',
    'shared workgroup variables and f16. Conversion errors identify the shader',
    'and the line in its combined WGSL source when available.', '', '',
  ].join('\n');

  const cudaBuildInstructions = [
    '## Build', '',
    'Install CMake 3.24 or later, a C++20 host toolchain supported by the NVIDIA',
    'CUDA Toolkit, and the Toolkit on Windows or Linux. To run the application,',
    'you need a compatible NVIDIA GPU and driver.', '',
    'From the directory where you extracted the archive, build for the installed GPU:', '',
    '    cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_CUDA_ARCHITECTURES=native',
    '    cmake --build build --config Release', '',
    'To build for another GPU, replace native with its numeric CUDA architecture.',
    'For graphical views, CMake finds or builds raylib 5.5.', '',
    '## Shader conversion', '',
    'The .cu files are generated from the Studio WGSL shaders and compiled into',
    'the executable. Rebuild after editing them. The converter supports Studio',
    'storage buffers, scalar and vector types, helper functions, parameters, and',
    'common control flow. WGSL textures, atomics, workgroup variables and f16',
    'are outside the supported subset. Conversion errors identify the shader',
    'and the line in its combined WGSL source when available.', '', '',
  ].join('\n');

  function supports(engine, target) {
    return (engine === 'cpp' && Object.hasOwn(backends, target)) || (engine === 'js' && target === 'wgsl');
  }

  async function fetchTemplate(path) {
    const response = await fetch('standalone/' + path);
    if (!response.ok) throw new Error('HTTP ' + response.status + ' (' + path + ')');
    return response.text();
  }

  async function createBrowserProject(project, options, core) {
    const { files, simulation } = buildSimulation(project, options, core, 'wgsl');
    const templates = ['index.html', 'styles.css', 'app.js', 'simulation.js', 'README.md'];
    if (simulation.view2D || simulation.view3D) templates.push('views.js');
    files.push(['project.json', JSON.stringify({
      ...simulation,
      language: options.language?.split('-')[0] === 'fr' ? 'fr' : 'en',
    }, null, 2) + '\n']);
    const templateFiles = await Promise.all(templates.map(async (name) => [name, await fetchTemplate('browser/' + name)]));
    return createZip([...files, ...templateFiles]);
  }

  async function create(project, options, core) {
    const target = Object.hasOwn(backends, options.target) ? options.target : 'wgsl';
    const engine = options.engine ?? 'cpp';
    if (!supports(engine, target)) throw new Error('Unsupported standalone export combination.');
    if (engine === 'js') return createBrowserProject(project, options, core);
    const files = buildCppProject(project, options, core, target);
    const templates = ['main.cpp', ...backends[target].templates, 'README.md'];
    if (options.view2D || options.view3D) templates.push('visualization.inc');
    const templateFiles = await Promise.all(templates.map(async (name) => {
      let source = await fetchTemplate(name);
      if (target === 'opencl' && name === 'README.md') {
        source = source.replace('WGSL compute shaders', 'OpenCL C 1.2 kernels')
          .replace(/^## Build[\s\S]*?(?=^## Run)/m, openClBuildInstructions);
      }
      if (target === 'cuda' && name === 'README.md') {
        source = source.replace('WGSL compute shaders', 'CUDA C++ kernels')
          .replace(/^## Build[\s\S]*?(?=^## Run)/m, cudaBuildInstructions);
      }
      return [name, source];
    }));
    return createZip([...files, ...templateFiles]);
  }

  global.WebGPUStudioStandalone = { create, supports };
})(typeof window !== 'undefined' ? window : globalThis);
