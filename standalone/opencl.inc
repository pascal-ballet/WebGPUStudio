#define CL_TARGET_OPENCL_VERSION 120
#ifdef __APPLE__
#include <OpenCL/opencl.h>
#else
#include <CL/cl.h>
#endif

#include <limits>
#include <memory>
#include <type_traits>

template <auto release>
struct ClRelease {
    template <typename T>
    void operator()(T* resource) const { release(resource); }
};

template <typename Handle, auto release>
using ClObject = std::unique_ptr<std::remove_pointer_t<Handle>, ClRelease<release>>;

void checkCl(cl_int status, std::string_view operation) {
    if (status != CL_SUCCESS) {
        throw std::runtime_error(std::string(operation) + " (OpenCL error " + std::to_string(status) + ")");
    }
}

cl_device_id findOpenClDevice() {
    cl_uint count = 0;
    const auto platformStatus = clGetPlatformIDs(0, nullptr, &count);
    require(platformStatus == CL_SUCCESS && count != 0, "No OpenCL platform found. Install an OpenCL driver for your device.");
    std::vector<cl_platform_id> platforms(count);
    checkCl(clGetPlatformIDs(count, platforms.data(), nullptr), "List OpenCL platforms");

    constexpr std::array<cl_device_type, 4> types{CL_DEVICE_TYPE_GPU, CL_DEVICE_TYPE_ACCELERATOR, CL_DEVICE_TYPE_CPU, CL_DEVICE_TYPE_ALL};
    for (const auto type : types) {
        for (const auto platform : platforms) {
            cl_uint deviceCount = 0;
            const auto status = clGetDeviceIDs(platform, type, 0, nullptr, &deviceCount);
            if (status == CL_DEVICE_NOT_FOUND || !deviceCount) continue;
            checkCl(status, "Count OpenCL devices");
            std::vector<cl_device_id> devices(deviceCount);
            checkCl(clGetDeviceIDs(platform, type, deviceCount, devices.data(), nullptr), "List OpenCL devices");
            for (const auto device : devices) {
                cl_bool available = false, compiler = false, littleEndian = false;
                checkCl(clGetDeviceInfo(device, CL_DEVICE_AVAILABLE, sizeof(available), &available, nullptr), "Check device availability");
                checkCl(clGetDeviceInfo(device, CL_DEVICE_COMPILER_AVAILABLE, sizeof(compiler), &compiler, nullptr), "Check compiler availability");
                checkCl(clGetDeviceInfo(device, CL_DEVICE_ENDIAN_LITTLE, sizeof(littleEndian), &littleEndian, nullptr), "Check device byte order");
                if (available && compiler && littleEndian) return device;
            }
        }
    }
    throw std::runtime_error("No available little-endian OpenCL device with a source compiler.");
}

class Simulation {
public:
    explicit Simulation(const fs::path& assets) : device(findOpenClDevice()) {
        cl_int status = 0;
        context.reset(clCreateContext(nullptr, 1, &device, nullptr, nullptr, &status));
        checkCl(status, "Create OpenCL context");
        queue.reset(clCreateCommandQueue(context.get(), device, 0, &status));
        checkCl(status, "Create in-order OpenCL command queue");

        for (const auto& spec : bufferSpecs) {
            auto initial = readFile(assets / spec.file);
            require(initial.size() == spec.bytes, "Invalid size for " + std::string(spec.file));
            Memory buffer(clCreateBuffer(context.get(), CL_MEM_READ_WRITE | CL_MEM_COPY_HOST_PTR,
                                         initial.size(), initial.data(), &status));
            checkCl(status, "Initialize buffer " + std::string(spec.name));
            storage.push_back(std::move(buffer));
        }
        for (const auto& spec : shaderSpecs) compileShader(spec, assets);
    }

    void step(const Input& input = {}) {
        const std::array<cl_uint, 6> values{static_cast<cl_uint>(steps), input.mouseX, input.mouseY,
                                            input.mouseZ, input.mouseButton, input.key};
        for (const auto& shader : kernels) {
            for (cl_uint i = 0; i < values.size(); ++i) {
                checkCl(clSetKernelArg(shader.handle.get(), shader.bufferCount + i, sizeof(cl_uint), &values[i]),
                        "Set OpenCL input argument");
            }
        }
        forEachDispatch(loopCounters, [&](const Instruction& instruction) {
            const auto& shader = kernels[instruction.operand];
            const std::array<uint32_t, 3> groups{instruction.x, instruction.y, instruction.z};
            std::array<size_t, 3> globalSize{};
            for (size_t axis = 0; axis < groups.size(); ++axis) {
                require(groups[axis] <= std::numeric_limits<size_t>::max() / shader.localSize[axis],
                        "OpenCL dispatch size exceeds the host address range.");
                globalSize[axis] = groups[axis] * shader.localSize[axis];
            }
            checkCl(clEnqueueNDRangeKernel(queue.get(), shader.handle.get(), 3, nullptr,
                                         globalSize.data(), shader.localSize.data(), 0, nullptr, nullptr),
                    "Dispatch OpenCL kernel " + std::string(shaderSpecs[instruction.operand].file));
        });
        ++steps;
    }

    uint64_t stepCount() const { return steps; }

    void finish() const { checkCl(clFinish(queue.get()), "Wait for OpenCL computation"); }

    std::vector<uint32_t> readBuffer(size_t index) const {
        const auto bytes = static_cast<size_t>(bufferSpecs[index].bytes);
        std::vector<uint32_t> data(bytes / sizeof(uint32_t));
        checkCl(clEnqueueReadBuffer(queue.get(), storage[index].get(), CL_TRUE, 0, bytes,
                                   data.data(), 0, nullptr, nullptr), "Read OpenCL buffer");
        return data;
    }

private:
    using Context = ClObject<cl_context, clReleaseContext>;
    using Queue = ClObject<cl_command_queue, clReleaseCommandQueue>;
    using Memory = ClObject<cl_mem, clReleaseMemObject>;
    using Program = ClObject<cl_program, clReleaseProgram>;
    using Kernel = ClObject<cl_kernel, clReleaseKernel>;

    struct CompiledShader {
        Kernel handle;
        std::array<size_t, 3> localSize{};
        cl_uint bufferCount;
    };

    cl_device_id device;
    Context context;
    Queue queue;
    std::vector<Memory> storage;
    std::vector<CompiledShader> kernels;
    std::vector<uint32_t> loopCounters;
    uint64_t steps = 0;

    void compileShader(const ShaderSpec& spec, const fs::path& assets) {
        const auto code = readFile(assets / spec.file);
        const auto* source = code.data();
        const auto length = code.size();
        cl_int status = 0;
        Program program(clCreateProgramWithSource(context.get(), 1, &source, &length, &status));
        checkCl(status, "Load OpenCL source " + std::string(spec.file));
        status = clBuildProgram(program.get(), 1, &device, "-cl-std=CL1.2", nullptr, nullptr);
        if (status != CL_SUCCESS) {
            size_t length = 0;
            clGetProgramBuildInfo(program.get(), device, CL_PROGRAM_BUILD_LOG, 0, nullptr, &length);
            std::string log(length, '\0');
            if (length) clGetProgramBuildInfo(program.get(), device, CL_PROGRAM_BUILD_LOG, length, log.data(), nullptr);
            if (!log.empty() && log.back() == '\0') log.pop_back();
            checkCl(status, "Compile " + std::string(spec.file) + "\n" + log);
        }

        CompiledShader shader{Kernel(clCreateKernel(program.get(), spec.entryPoint, &status)), {},
                              static_cast<cl_uint>(spec.buffers.size())};
        checkCl(status, "Create OpenCL kernel " + std::string(spec.entryPoint));
        checkCl(clGetKernelWorkGroupInfo(shader.handle.get(), device, CL_KERNEL_COMPILE_WORK_GROUP_SIZE,
                                        sizeof(shader.localSize), shader.localSize.data(), nullptr),
                "Read OpenCL kernel workgroup size");
        require(std::ranges::all_of(shader.localSize, [](size_t size) { return size != 0; }),
                "An OpenCL kernel must declare its workgroup size.");
        for (cl_uint i = 0; i < shader.bufferCount; ++i) {
            const auto handle = storage[spec.buffers[i]].get();
            checkCl(clSetKernelArg(shader.handle.get(), i, sizeof(handle), &handle), "Bind OpenCL buffer");
        }
        kernels.push_back(std::move(shader));
    }
};
