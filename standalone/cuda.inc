#include <memory>
#include <type_traits>

void checkCuda(cudaError_t status, std::string_view operation) {
    if (status != cudaSuccess) {
        throw std::runtime_error(std::string(operation) + " (CUDA: " + cudaGetErrorString(status) + ")");
    }
}

class Simulation {
public:
    explicit Simulation(const fs::path& assets) {
        cudaStream_t handle = nullptr;
        checkCuda(cudaStreamCreateWithFlags(&handle, cudaStreamNonBlocking),
                  "Create CUDA stream. Check the NVIDIA GPU and driver installation");
        stream.reset(handle);
        storage.reserve(bufferSpecs.size());
        for (const auto& spec : bufferSpecs) {
            const auto initial = readFile(assets / spec.file);
            require(initial.size() == spec.bytes, "Invalid size for " + std::string(spec.file));
            void* allocation = nullptr;
            checkCuda(cudaMalloc(&allocation, initial.size()), "Allocate CUDA buffer " + std::string(spec.name));
            storage.emplace_back(allocation);
            checkCuda(cudaMemcpyAsync(allocation, initial.data(), initial.size(), cudaMemcpyHostToDevice, stream.get()),
                      "Initialize CUDA buffer " + std::string(spec.name));
            finish();
        }
    }

    void step(const Input& input = {}) {
        std::array<uint32_t, 6> values{static_cast<uint32_t>(steps), input.mouseX, input.mouseY,
                                       input.mouseZ, input.mouseButton, input.key};
        forEachDispatch(loopCounters, [&](const Instruction& instruction) {
            const auto& spec = shaderSpecs[instruction.operand];
            buffers.resize(spec.buffers.size());
            arguments.clear();
            for (size_t i = 0; i < buffers.size(); ++i) {
                buffers[i] = storage[spec.buffers[i]].get();
                arguments.push_back(&buffers[i]);
            }
            for (auto& value : values) arguments.push_back(&value);
            checkCuda(spec.launch(dim3(instruction.x, instruction.y, instruction.z), arguments.data(), stream.get()),
                      "Dispatch CUDA kernel " + std::string(spec.file));
        });
        ++steps;
    }

    uint64_t stepCount() const { return steps; }

    void finish() const { checkCuda(cudaStreamSynchronize(stream.get()), "Wait for CUDA computation"); }

    std::vector<uint32_t> readBuffer(size_t index) const {
        finish();
        const auto bytes = static_cast<size_t>(bufferSpecs[index].bytes);
        std::vector<uint32_t> data(bytes / sizeof(uint32_t));
        checkCuda(cudaMemcpy(data.data(), storage[index].get(), bytes, cudaMemcpyDeviceToHost), "Read CUDA buffer");
        return data;
    }

private:
    struct ReleaseStream {
        void operator()(cudaStream_t handle) const { cudaStreamDestroy(handle); }
    };
    struct ReleaseMemory {
        void operator()(void* allocation) const { cudaFree(allocation); }
    };

    std::unique_ptr<std::remove_pointer_t<cudaStream_t>, ReleaseStream> stream;
    std::vector<std::unique_ptr<void, ReleaseMemory>> storage;
    std::vector<void*> buffers;
    std::vector<void*> arguments;
    std::vector<uint32_t> loopCounters;
    uint64_t steps = 0;
};
