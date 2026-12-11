export async function fetchAsset(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response;
}

export class Simulation {
  static async create(project, { unavailable, noAdapter, onError }) {
    if (!navigator.gpu) throw new Error(unavailable);
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error(noAdapter);
    const maxBytes = project.bufferSpecs.reduce((max, buffer) => Math.max(max, buffer.bytes), 4);
    const maxStorage = project.shaderSpecs.reduce((max, shader) => Math.max(max, shader.buffers.length), 0);
    const device = await adapter.requestDevice({
      requiredLimits: {
        maxBufferSize: maxBytes,
        maxStorageBufferBindingSize: maxBytes,
        maxStorageBuffersPerShaderStage: maxStorage,
        maxBindingsPerBindGroup: Math.max(...project.uniformBindings, project.firstStorageBinding + maxStorage - 1) + 1,
        maxComputeWorkgroupsPerDimension: project.maxDispatch,
      },
    });
    const simulation = new Simulation(project, device);
    try {
      await simulation.initialize();
    } catch (error) {
      device.destroy();
      throw error;
    }
    device.addEventListener('uncapturederror', (event) => {
      event.preventDefault();
      onError(event.error.message);
    });
    device.lost.then((info) => { if (info.reason !== 'destroyed') onError(info.message || noAdapter); });
    return simulation;
  }

  constructor(project, device) {
    this.project = project;
    this.device = device;
    this.queue = device.queue;
    this.steps = 0;
  }

  async validate(label, action) {
    this.device.pushErrorScope('validation');
    let validation;
    let result;
    try {
      result = await action();
    } finally {
      validation = await this.device.popErrorScope();
    }
    if (validation) throw new Error(`${label}: ${validation.message}`);
    return result;
  }

  async initialize() {
    await this.validate('GPU buffers', () => {
      this.storage = this.project.bufferSpecs.map(({ name, bytes }) => this.device.createBuffer({
        label: name, size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      }));
      this.uniforms = this.project.uniformBindings.map(() => this.device.createBuffer({
        size: 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }));
    });
    await this.reset();
    this.shaders = [];
    for (const spec of this.project.shaderSpecs) {
      const response = await fetchAsset('simulation/' + spec.file);
      this.shaders.push(await this.compile(spec, await response.text()));
    }
  }

  async compile(spec, code) {
    return this.validate(spec.file, async () => {
      const module = this.device.createShaderModule({ label: spec.file, code });
      if (module.getCompilationInfo) {
        const { messages } = await module.getCompilationInfo();
        const errors = messages.filter((message) => message.type === 'error');
        if (errors.length) {
          throw new Error(`${spec.file}\n` + errors.map(({ lineNum, linePos, message }) =>
            `${lineNum}:${linePos} ${message}`).join('\n'));
        }
      }

      const layoutEntries = [];
      const entries = [];
      const bind = (binding, type, buffer) => {
        layoutEntries.push({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } });
        entries.push({ binding, resource: { buffer } });
      };
      spec.buffers.forEach((index, i) => bind(this.project.firstStorageBinding + i, 'storage', this.storage[index]));
      this.uniforms.forEach((buffer, i) => bind(this.project.uniformBindings[i], 'uniform', buffer));
      const bindGroupLayout = this.device.createBindGroupLayout({ entries: layoutEntries });
      const pipeline = await this.device.createComputePipelineAsync({
        label: spec.file,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
        compute: { module, entryPoint: spec.entryPoint },
      });
      const group = this.device.createBindGroup({ layout: bindGroupLayout, entries });
      return { pipeline, group };
    });
  }

  async reset() {
    const initialData = await Promise.all(this.project.bufferSpecs.map(async ({ file, bytes }) => {
      const response = await fetchAsset('simulation/' + file);
      const data = await response.arrayBuffer();
      if (data.byteLength !== bytes) throw new Error(file + ': invalid buffer size');
      return data;
    }));
    await this.validate('Initial buffer upload', () => {
      initialData.forEach((data, i) => this.queue.writeBuffer(this.storage[i], 0, data));
    });
    await this.queue.onSubmittedWorkDone();
    this.steps = 0;
  }

  async step(input = {}) {
    await this.validate('Compute dispatch', () => {
      const values = new Uint32Array([this.steps, input.x, input.y, input.z, input.button, input.key]);
      this.uniforms.forEach((buffer, i) => this.queue.writeBuffer(buffer, 0, values.subarray(i, i + 1)));
      const encoder = this.device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      const loops = [];
      const { commands } = this.project;
      for (let pc = 0; pc < commands.length; pc += 1) {
        const command = commands[pc];
        if ('repeat' in command) {
          loops.push(command.repeat);
        } else if ('start' in command) {
          if (--loops[loops.length - 1]) pc = command.start;
          else loops.pop();
        } else {
          const { pipeline, group } = this.shaders[command.shader];
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, group);
          pass.dispatchWorkgroups(...command.dimensions);
        }
      }
      pass.end();
      this.queue.submit([encoder.finish()]);
    });
    await this.queue.onSubmittedWorkDone();
    this.steps += 1;
  }

  async readBuffer(index) {
    const { bytes, file } = this.project.bufferSpecs[index];
    if (!this.staging || this.staging.size < bytes) {
      this.staging?.destroy();
      this.staging = this.device.createBuffer({
        size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
    }
    await this.validate(file, () => {
      const encoder = this.device.createCommandEncoder();
      encoder.copyBufferToBuffer(this.storage[index], 0, this.staging, 0, bytes);
      this.queue.submit([encoder.finish()]);
    });
    await this.staging.mapAsync(GPUMapMode.READ, 0, bytes);
    try {
      return this.staging.getMappedRange(0, bytes).slice(0);
    } finally {
      this.staging.unmap();
    }
  }
}
