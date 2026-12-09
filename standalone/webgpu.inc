#include <webgpu/webgpu_cpp.h>

constexpr auto callbackMode = wgpu::CallbackMode::WaitAnyOnly;

class Simulation {
public:
    explicit Simulation(const fs::path& assets) {
        const auto feature = wgpu::InstanceFeatureName::TimedWaitAny;
        wgpu::InstanceDescriptor instanceDesc{};
        instanceDesc.requiredFeatureCount = 1;
        instanceDesc.requiredFeatures = &feature;
        instance = wgpu::CreateInstance(&instanceDesc);
        require(instance != nullptr, "Could not initialize WebGPU.");

        std::string error;
        wgpu::Adapter adapter;
        wait(instance.RequestAdapter(nullptr, callbackMode,
            [&](wgpu::RequestAdapterStatus status, wgpu::Adapter result, wgpu::StringView message) {
                if (status == wgpu::RequestAdapterStatus::Success) adapter = std::move(result);
                else error = std::string(message);
            }));
        require(adapter != nullptr, "No WebGPU adapter: " + error);

        wgpu::Limits limits{};
        limits.maxComputeWorkgroupsPerDimension = maxDispatch;
        for (const auto& spec : bufferSpecs) {
            limits.maxBufferSize = std::max(limits.maxBufferSize == wgpu::kLimitU64Undefined ? uint64_t{} : limits.maxBufferSize,
                                            spec.bytes);
        }
        limits.maxStorageBufferBindingSize = limits.maxBufferSize;
        for (const auto& spec : shaderSpecs) {
            const auto count = static_cast<uint32_t>(spec.buffers.size());
            if (count != 0 && (limits.maxStorageBuffersPerShaderStage == wgpu::kLimitU32Undefined ||
                               count > limits.maxStorageBuffersPerShaderStage)) {
                limits.maxStorageBuffersPerShaderStage = count;
                limits.maxBindingsPerBindGroup = firstStorageBinding + count;
            }
        }

        wgpu::DeviceDescriptor deviceDesc{};
        deviceDesc.requiredLimits = &limits;
        wait(adapter.RequestDevice(&deviceDesc, callbackMode,
            [&](wgpu::RequestDeviceStatus status, wgpu::Device result, wgpu::StringView message) {
                if (status == wgpu::RequestDeviceStatus::Success) device = std::move(result);
                else error = std::string(message);
            }));
        require(device != nullptr, "Could not create a WebGPU device: " + error);
        queue = device.GetQueue();

        device.PushErrorScope(wgpu::ErrorFilter::Validation);
        for (const auto& spec : bufferSpecs) {
            const auto initial = readFile(assets / spec.file);
            require(initial.size() == spec.bytes, "Invalid size for " + std::string(spec.file));
            auto buffer = makeBuffer(spec.bytes, wgpu::BufferUsage::Storage | wgpu::BufferUsage::CopyDst |
                                                    wgpu::BufferUsage::CopySrc);
            queue.WriteBuffer(buffer, 0, initial.data(), initial.size());
            storage.push_back(std::move(buffer));
        }
        for (auto& uniform : uniforms) {
            uniform = makeBuffer(4, wgpu::BufferUsage::Uniform | wgpu::BufferUsage::CopyDst);
        }
        checkValidation("GPU buffer initialization");
        for (const auto& spec : shaderSpecs) {
            compileShader(spec, assets);
        }
    }

    void step(const Input& input = {}) {
        const std::array values = {static_cast<uint32_t>(steps), input.mouseX, input.mouseY,
                                   input.mouseZ, input.mouseButton, input.key};
        device.PushErrorScope(wgpu::ErrorFilter::Validation);
        for (size_t i = 0; i < values.size(); ++i) {
            queue.WriteBuffer(uniforms[i], 0, &values[i], sizeof(values[i]));
        }

        auto encoder = device.CreateCommandEncoder();
        auto pass = encoder.BeginComputePass();
        forEachDispatch(loopCounters, [&](const Instruction& instruction) {
            const auto& shader = pipelines[instruction.operand];
            pass.SetPipeline(shader.pipeline);
            pass.SetBindGroup(0, shader.group);
            pass.DispatchWorkgroups(instruction.x, instruction.y, instruction.z);
        });
        pass.End();
        submit(encoder);
        checkValidation("Simulation step");
        ++steps;
    }

    uint64_t stepCount() const { return steps; }

    void finish() const {
        bool ok = false;
        std::string error;
        wait(queue.OnSubmittedWorkDone(callbackMode, [&](wgpu::QueueWorkDoneStatus status, wgpu::StringView message) {
            ok = status == wgpu::QueueWorkDoneStatus::Success;
            if (!ok) error = std::string(message);
        }));
        require(ok, "GPU execution failed: " + error);
    }

    std::vector<uint32_t> readBuffer(size_t index) {
        const auto bytes = bufferSpecs[index].bytes;
        device.PushErrorScope(wgpu::ErrorFilter::Validation);
        if (!staging || staging.GetSize() < bytes) {
            staging = makeBuffer(bytes, wgpu::BufferUsage::CopyDst | wgpu::BufferUsage::MapRead);
        }
        auto encoder = device.CreateCommandEncoder();
        encoder.CopyBufferToBuffer(storage[index], 0, staging, 0, bytes);
        submit(encoder);
        checkValidation("Readback copy");

        bool ok = false;
        std::string error;
        std::vector<uint32_t> result(static_cast<size_t>(bytes / sizeof(uint32_t)));
        wait(staging.MapAsync(wgpu::MapMode::Read, 0, static_cast<size_t>(bytes), callbackMode,
            [&](wgpu::MapAsyncStatus status, wgpu::StringView message) {
                ok = status == wgpu::MapAsyncStatus::Success;
                if (!ok) error = std::string(message);
            }));
        require(ok, "GPU readback failed: " + error);
        const auto* mapped = staging.GetConstMappedRange(0, static_cast<size_t>(bytes));
        if (mapped) std::memcpy(result.data(), mapped, static_cast<size_t>(bytes));
        staging.Unmap();
        require(mapped != nullptr, "GPU readback returned an empty mapping.");
        return result;
    }

private:
    struct Pipeline {
        wgpu::ComputePipeline pipeline;
        wgpu::BindGroup group;
    };

    wgpu::Instance instance;
    wgpu::Device device;
    wgpu::Queue queue;
    std::vector<wgpu::Buffer> storage;
    std::array<wgpu::Buffer, uniformBindings.size()> uniforms;
    std::vector<Pipeline> pipelines;
    wgpu::Buffer staging;
    std::vector<uint32_t> loopCounters;
    uint64_t steps = 0;

    void wait(wgpu::Future future) const {
        require(instance.WaitAny(future, UINT64_MAX) == wgpu::WaitStatus::Success, "WebGPU wait failed.");
    }

    void checkValidation(std::string_view operation) const {
        bool ok = false;
        std::string error;
        wait(device.PopErrorScope(callbackMode,
            [&](wgpu::PopErrorScopeStatus status, wgpu::ErrorType type, wgpu::StringView message) {
                ok = status == wgpu::PopErrorScopeStatus::Success && type == wgpu::ErrorType::NoError;
                if (!ok) error = std::string(message);
            }));
        if (!ok) throw std::runtime_error(std::string(operation) + ": " + error);
    }

    wgpu::Buffer makeBuffer(uint64_t bytes, wgpu::BufferUsage usage) const {
        wgpu::BufferDescriptor desc{};
        desc.size = bytes;
        desc.usage = usage;
        return device.CreateBuffer(&desc);
    }

    void submit(const wgpu::CommandEncoder& encoder) const {
        const auto commands = encoder.Finish();
        queue.Submit(1, &commands);
    }

    void compileShader(const ShaderSpec& spec, const fs::path& assets) {
        const auto code = readFile(assets / spec.file);
        device.PushErrorScope(wgpu::ErrorFilter::Validation);
        wgpu::ShaderSourceWGSL source{};
        source.code = wgpu::StringView(code.data(), code.size());
        wgpu::ShaderModuleDescriptor moduleDesc{};
        moduleDesc.nextInChain = &source;
        auto module = device.CreateShaderModule(&moduleDesc);

        std::vector<wgpu::BindGroupLayoutEntry> layoutEntries;
        std::vector<wgpu::BindGroupEntry> bindings;
        auto bind = [&](uint32_t slot, wgpu::BufferBindingType type, const wgpu::Buffer& buffer) {
            wgpu::BindGroupLayoutEntry layout{};
            layout.binding = slot;
            layout.visibility = wgpu::ShaderStage::Compute;
            layout.buffer.type = type;
            layoutEntries.push_back(layout);

            wgpu::BindGroupEntry entry{};
            entry.binding = slot;
            entry.buffer = buffer;
            entry.size = buffer.GetSize();
            bindings.push_back(entry);
        };

        for (size_t i = 0; i < spec.buffers.size(); ++i) {
            bind(firstStorageBinding + static_cast<uint32_t>(i), wgpu::BufferBindingType::Storage, storage[spec.buffers[i]]);
        }
        for (size_t i = 0; i < uniforms.size(); ++i) {
            bind(uniformBindings[i], wgpu::BufferBindingType::Uniform, uniforms[i]);
        }

        wgpu::BindGroupLayoutDescriptor groupLayoutDesc{};
        groupLayoutDesc.entries = layoutEntries.data();
        groupLayoutDesc.entryCount = layoutEntries.size();
        const auto groupLayout = device.CreateBindGroupLayout(&groupLayoutDesc);
        wgpu::PipelineLayoutDescriptor pipelineLayoutDesc{};
        pipelineLayoutDesc.bindGroupLayoutCount = 1;
        pipelineLayoutDesc.bindGroupLayouts = &groupLayout;

        wgpu::ComputePipelineDescriptor pipelineDesc{};
        pipelineDesc.layout = device.CreatePipelineLayout(&pipelineLayoutDesc);
        pipelineDesc.compute.module = module;
        pipelineDesc.compute.entryPoint = spec.entryPoint;
        auto pipeline = device.CreateComputePipeline(&pipelineDesc);

        wgpu::BindGroupDescriptor groupDesc{};
        groupDesc.layout = groupLayout;
        groupDesc.entries = bindings.data();
        groupDesc.entryCount = bindings.size();
        auto group = device.CreateBindGroup(&groupDesc);
        checkValidation(spec.file);
        pipelines.push_back({std::move(pipeline), std::move(group)});
    }
};
