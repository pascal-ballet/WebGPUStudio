#include <algorithm>
#include <array>
#include <bit>
#include <charconv>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <iterator>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#ifdef WITH_CUDA
#include <cuda_runtime_api.h>
#endif

namespace fs = std::filesystem;
static_assert(std::endian::native == std::endian::little, "Simulation buffers use little-endian data.");

enum class ValueType { I32, U32, F32, Vec3, Vec4 };

struct BufferSpec {
    const char* name;
    const char* file;
    uint32_t width, height, depth;
    ValueType type;
    uint64_t bytes;
};

struct ShaderSpec {
    const char* file;
    const char* entryPoint;
    std::vector<size_t> buffers;
#ifdef WITH_CUDA
    cudaError_t (*launch)(dim3, void**, cudaStream_t);
#endif
};

enum class Op { Dispatch, Loop, End };

struct Instruction {
    Op op;
    uint32_t operand; // Shader index, loop count, or matching loop start.
    uint32_t x = 0, y = 0, z = 0;
};

#include "project.inc"

struct Input {
    uint32_t mouseX = 0, mouseY = 0, mouseZ = 0, mouseButton = 0, key = 0;
};

std::string readFile(const fs::path& path) {
    std::ifstream file(path, std::ios::binary);
    if (!file) throw std::runtime_error("Cannot open " + path.string());
    return {std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>()};
}

void require(bool ok, const std::string& message) {
    if (!ok) throw std::runtime_error(message);
}

template <typename Dispatch>
void forEachDispatch(std::vector<uint32_t>& loopCounters, Dispatch dispatch) {
    loopCounters.clear();
    for (size_t pc = 0; pc < instructions.size(); ++pc) {
        const auto& instruction = instructions[pc];
        switch (instruction.op) {
            case Op::Dispatch:
                dispatch(instruction);
                break;
            case Op::Loop:
                loopCounters.push_back(instruction.operand);
                break;
            case Op::End:
                if (--loopCounters.back()) pc = instruction.operand;
                else loopCounters.pop_back();
                break;
        }
    }
}

#ifdef WITH_OPENCL
#include "opencl.inc"
#elif defined(WITH_CUDA)
#include "cuda.inc"
#else
#include "webgpu.inc"
#endif

#ifdef WITH_VISUALIZATION
#include "visualization.inc"
#endif

struct Options {
    fs::path data;
    fs::path output;
    std::optional<uint64_t> steps;
    bool headless = false;
    bool help = false;
};

Options parseOptions(int argc, char** argv) {
    Options options;
    options.data = fs::absolute(fs::path(argv[0])).parent_path() / "simulation";
    for (int i = 1; i < argc; ++i) {
        const std::string_view arg = argv[i];
        if (arg == "--help") {
            options.help = true;
        } else if (arg == "--headless") {
            options.headless = true;
        } else if (arg == "--data" || arg == "--output" || arg == "--steps") {
            require(i + 1 < argc, "Missing value for " + std::string(arg));
            const std::string_view value = argv[++i];
            if (arg == "--data") options.data = value;
            else if (arg == "--output") options.output = value;
            else {
                uint64_t count = 0;
                const auto parsed = std::from_chars(value.data(), value.data() + value.size(), count);
                require(parsed.ec == std::errc{} && parsed.ptr == value.data() + value.size(), "Invalid step count.");
                options.steps = count;
            }
        } else {
            throw std::runtime_error("Unknown argument: " + std::string(arg));
        }
    }
    return options;
}

void writeOutput(Simulation& simulation, const fs::path& directory) {
    fs::create_directories(directory);
    for (size_t i = 0; i < bufferSpecs.size(); ++i) {
        const auto path = directory / bufferSpecs[i].file;
        const auto data = simulation.readBuffer(i);
        std::ofstream file(path, std::ios::binary | std::ios::trunc);
        file.write(reinterpret_cast<const char*>(data.data()), static_cast<std::streamsize>(bufferSpecs[i].bytes));
        file.close();
        require(static_cast<bool>(file), "Could not write " + path.string());
    }
}

int main(int argc, char** argv) {
    try {
        const auto options = parseOptions(argc, argv);
        if (options.help) {
            std::cout << "Usage: standalone [--headless] [--steps N] [--data DIR] [--output DIR]\n";
            return 0;
        }
        Simulation simulation(options.data);
        std::optional<std::chrono::steady_clock::time_point> started;
#ifdef WITH_VISUALIZATION
        if (!options.headless && !bufferSpecs.empty()) {
            runVisualization(simulation, options.steps);
        } else
#endif
        {
            simulation.finish();
            started = std::chrono::steady_clock::now();
            for (uint64_t i = 0; i < options.steps.value_or(1); ++i) simulation.step();
        }
        simulation.finish();
        const auto finished = std::chrono::steady_clock::now();
        if (!options.output.empty()) writeOutput(simulation, options.output);
        std::cout << projectName << ": " << simulation.stepCount() << " step(s) completed.\n";
        if (started) {
            const std::chrono::duration<double> elapsed = finished - *started;
            std::cout << std::fixed << std::setprecision(6)
                      << "Simulation time: " << elapsed.count() << " seconds.\n";
        }
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "WebGPUStudio: " << error.what() << '\n';
        return 1;
    }
}
