# WebGPUStudio standalone export

This archive contains a C++20 application, WGSL compute shaders and a
snapshot of the Studio buffer values. The simulation starts its step
counter at zero, using that snapshot. Pass order, workgroup counts,
nested loops, parameters and helper functions come from the project.

## Build

Install CMake 3.24 or later, a C++20 toolchain and a recent native Dawn
package (for example Dawn v20261207.211936). The path passed to CMake
should be the Dawn installation directory containing the CMake package.

- Dawn packages: https://github.com/google/dawn/releases
- Building and installing Dawn: https://dawn.googlesource.com/dawn/+/refs/heads/main/docs/quickstart-cmake.md

From the directory where you extracted the archive:

    cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH="path/to/Dawn"
    cmake --build build --config Release

For exports with a graphical view, CMake finds raylib 5.5 or downloads
and builds it. Building raylib on Linux may require desktop development
packages (X11 and OpenGL, depending on your setup). The simulation uses
Dawn for compute whether or not a view is present.

On Windows, the build copies the DirectX shader compiler DLLs from the
Windows SDK redistributable directory when available. If you use a
separate [DXC release](https://github.com/microsoft/DirectXShaderCompiler/releases),
pass -DSTANDALONE_DXC_DIR="path/to/DXC/bin/x64" (or the matching
architecture) when configuring for Direct3D 12.

## Run

Run the executable named standalone from the build directory (some
generators place it under build/Release). Keep the simulation directory
beside it, or use --data DIR to specify its location.

    standalone --headless --steps 100 --output results

Without a view, the default is one step. With a view, running with no
arguments opens the window and advances the simulation until it closes.
Use --headless to run without a window, --steps N to limit the number
of steps, and --steps 0 to inspect or dump the original buffers. With a
window, the view remains open when the step limit is reached.

Headless runs report the number of completed steps and their elapsed
time in seconds. The measurement includes waiting for the GPU to finish
the requested steps. Initialization and optional buffer output are outside
the measurement.

The optional output directory receives one binary file per buffer,
named as in project.inc. Layout is little-endian, X then Y then Z, with
32-bit components. vec3<f32> cells have one extra 32-bit padding lane.
Do not use the simulation input directory as the output directory
unless you intend to replace the initial values for subsequent runs.

## Visualization

The 2D view shows one XY slice at a time. Page Up and Page Down select Z.
The 3D view shows a sampled voxel volume. Drag with the right mouse
button to orbit and use the wheel to zoom. The standalone reads values
from the GPU to render the selected buffer. Large buffers are sampled
for display, while computation and binary output retain full resolution.

Use [ and ] to switch buffers, Space to pause or resume, and Enter to
advance one step while paused. If both views were exported, use Tab to
switch between them.
