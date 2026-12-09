#include <raylib.h>
#include <cmath>

unsigned char channel(float value) {
    return static_cast<unsigned char>(std::lround(std::clamp(value, 0.0f, 1.0f) * 255.0f));
}

float fraction(uint32_t bits) {
    const auto value = std::bit_cast<float>(bits);
    return std::isfinite(value) ? value - std::floor(value) : 0.0f;
}

Color cellColor(const std::vector<uint32_t>& data, const BufferSpec& spec, uint32_t x, uint32_t y, uint32_t z) {
    const size_t index = (static_cast<size_t>(z) * spec.height + y) * spec.width + x;
    switch (spec.type) {
        case ValueType::I32:
        case ValueType::U32: {
            const auto value = data[index];
            return {static_cast<unsigned char>(value), static_cast<unsigned char>(value >> 8),
                    static_cast<unsigned char>(value >> 16), static_cast<unsigned char>(value >> 24)};
        }
        case ValueType::F32:
            return ColorFromHSV(fraction(data[index]) * 300.0f, 1.0f, 1.0f);
        case ValueType::Vec3:
        case ValueType::Vec4: {
            const uint32_t* lanes = data.data() + index * 4;
            return {channel(fraction(lanes[0])), channel(fraction(lanes[1])), channel(fraction(lanes[2])),
                    spec.type == ValueType::Vec4 ? channel(fraction(lanes[3])) : static_cast<unsigned char>(255)};
        }
    }
    return BLANK;
}

uint32_t sampleCoordinate(uint32_t index, uint32_t count, uint32_t dimension) {
    return static_cast<uint32_t>((static_cast<uint64_t>(index) * dimension) / count);
}

Rectangle fitSlice(const BufferSpec& spec) {
    const float width = static_cast<float>(spec.width);
    const float height = static_cast<float>(spec.height);
    const float scale = std::min(GetScreenWidth() / width, std::max(1, GetScreenHeight() - 64) / height);
    const float w = scale * width, h = scale * height;
    return {(GetScreenWidth() - w) / 2.0f, 32 + (GetScreenHeight() - 64 - h) / 2.0f, w, h};
}

class SliceTexture {
public:
    ~SliceTexture() { if (texture.id) UnloadTexture(texture); }

    void update(const BufferSpec& spec, const std::vector<uint32_t>& data, uint32_t z) {
        const auto scale = std::max(1.0, std::max(spec.width, spec.height) / 1024.0);
        const auto width = static_cast<uint32_t>(std::max(1.0, std::round(spec.width / scale)));
        const auto height = static_cast<uint32_t>(std::max(1.0, std::round(spec.height / scale)));
        pixels.resize(static_cast<size_t>(width) * height);
        for (uint32_t row = 0; row < height; ++row) {
            const uint32_t y = spec.height - 1 - sampleCoordinate(row, height, spec.height);
            for (uint32_t column = 0; column < width; ++column) {
                const uint32_t x = sampleCoordinate(column, width, spec.width);
                pixels[static_cast<size_t>(row) * width + column] = cellColor(data, spec, x, y, z);
            }
        }
        if (texture.width != static_cast<int>(width) || texture.height != static_cast<int>(height)) {
            if (texture.id) UnloadTexture(texture);
            Image image{pixels.data(), static_cast<int>(width), static_cast<int>(height), 1,
                        PIXELFORMAT_UNCOMPRESSED_R8G8B8A8};
            texture = LoadTextureFromImage(image);
            require(texture.id != 0, "Could not create the slice texture.");
            SetTextureFilter(texture, TEXTURE_FILTER_POINT);
        } else {
            UpdateTexture(texture, pixels.data());
        }
    }

    void draw(Rectangle area) const {
        if (!texture.id) return;
        const Rectangle source{0, 0, static_cast<float>(texture.width), static_cast<float>(texture.height)};
        DrawTexturePro(texture, source, area, {0, 0}, 0, WHITE);
    }

private:
    Texture2D texture{};
    std::vector<Color> pixels;
};

Vector3 volumeSize(const BufferSpec& spec) {
    const float scale = static_cast<float>(std::max({spec.width, spec.height, spec.depth}));
    return {2 * spec.width / scale, 2 * spec.depth / scale, 2 * spec.height / scale};
}

void drawVolume(const BufferSpec& spec, const std::vector<uint32_t>& data, Camera3D camera) {
    const auto size = volumeSize(spec);
    const auto nx = std::min(spec.width, uint32_t{32});
    const auto ny = std::min(spec.height, uint32_t{32});
    const auto nz = std::min(spec.depth, uint32_t{32});
    const Vector3 spacing{size.x / nx, size.y / nz, size.z / ny};
    BeginMode3D(camera);
    for (uint32_t z = 0; z < nz; ++z) {
        for (uint32_t y = 0; y < ny; ++y) {
            for (uint32_t x = 0; x < nx; ++x) {
                auto color = cellColor(data, spec, sampleCoordinate(x, nx, spec.width),
                                       sampleCoordinate(y, ny, spec.height), sampleCoordinate(z, nz, spec.depth));
                if (spec.type == ValueType::Vec3) color.a = std::max({color.r, color.g, color.b});
                if (color.a == 0) continue;
                const Vector3 position{(x + 0.5f) * spacing.x - size.x / 2,
                                       (z + 0.5f) * spacing.y - size.y / 2,
                                       (y + 0.5f) * spacing.z - size.z / 2};
                color.a = 255;
                DrawCubeV(position, {spacing.x * 0.9f, spacing.y * 0.9f, spacing.z * 0.9f}, color);
            }
        }
    }
    DrawCubeWiresV({0, 0, 0}, size, GRAY);
    EndMode3D();
}

uint32_t coordinate(float normalized, uint32_t size) {
    return static_cast<uint32_t>(std::clamp(static_cast<double>(normalized) * size, 0.0, size - 1.0));
}

uint32_t studioKey(int key) {
    if ((key >= KEY_A && key <= KEY_Z) || (key >= KEY_ZERO && key <= KEY_NINE)) return key;
    switch (key) {
        case KEY_SPACE: return 32;
        case KEY_ENTER: return 13;
        case KEY_LEFT: return 37;
        case KEY_UP: return 38;
        case KEY_RIGHT: return 39;
        case KEY_DOWN: return 40;
        case KEY_PAGE_UP: return 33;
        case KEY_PAGE_DOWN: return 34;
        default: return 0;
    }
}

Input readInput(const BufferSpec& spec, Rectangle area, uint32_t slice, bool volume, Camera3D camera) {
    Input input{};
    input.mouseZ = slice;
    const auto mouse = GetMousePosition();
    if (volume) {
        const auto size = volumeSize(spec);
        const BoundingBox box{{-size.x / 2, -size.y / 2, -size.z / 2},
                              {size.x / 2, size.y / 2, size.z / 2}};
        const auto hit = GetRayCollisionBox(GetScreenToWorldRay(mouse, camera), box);
        if (hit.hit) {
            input.mouseX = coordinate(hit.point.x / size.x + 0.5f, spec.width);
            input.mouseY = coordinate(hit.point.z / size.z + 0.5f, spec.height);
            input.mouseZ = coordinate(hit.point.y / size.y + 0.5f, spec.depth);
        }
    } else if (CheckCollisionPointRec(mouse, area)) {
        input.mouseX = coordinate((mouse.x - area.x) / area.width, spec.width);
        input.mouseY = spec.height - 1 - coordinate((mouse.y - area.y) / area.height, spec.height);
    }

    if (IsMouseButtonDown(MOUSE_BUTTON_LEFT)) input.mouseButton = 1;
    else if (IsMouseButtonDown(MOUSE_BUTTON_MIDDLE)) input.mouseButton = 2;
    else if (IsMouseButtonDown(MOUSE_BUTTON_RIGHT)) input.mouseButton = 3;

    for (int key = KEY_A; key <= KEY_Z; ++key) {
        if (IsKeyDown(key)) input.key = studioKey(key);
    }
    for (int key = KEY_ZERO; key <= KEY_NINE; ++key) {
        if (IsKeyDown(key)) input.key = studioKey(key);
    }
    for (int key : {KEY_SPACE, KEY_ENTER, KEY_LEFT, KEY_UP, KEY_RIGHT, KEY_DOWN, KEY_PAGE_UP, KEY_PAGE_DOWN}) {
        if (IsKeyDown(key)) input.key = studioKey(key);
    }
    return input;
}

void runVisualization(Simulation& simulation, std::optional<uint64_t> maxSteps) {
    SetConfigFlags(FLAG_WINDOW_RESIZABLE);
    InitWindow(1024, 750, projectName);
    require(IsWindowReady(), "Could not open the visualization window.");
    struct WindowGuard { ~WindowGuard() { CloseWindow(); } } windowGuard;
    SetWindowMinSize(400, 200);
    SetTargetFPS(60);

    SliceTexture texture;
    size_t index = initialBuffer;
    uint32_t slice = 0;
    bool paused = false;
    bool volume = !view2D;
    bool dirty = true;
    bool sliceDirty = true;
    float angle = 0.8f, elevation = 0.7f, distance = 4;
    Camera3D camera{{}, {0, 0, 0}, {0, 1, 0}, 45, CAMERA_PERSPECTIVE};
    std::vector<uint32_t> data;

    while (!WindowShouldClose()) {
        if (IsKeyPressed(KEY_SPACE)) paused = !paused;
        if (view2D && view3D && IsKeyPressed(KEY_TAB)) {
            volume = !volume;
            sliceDirty = true;
        }
        const auto count = bufferSpecs.size();
        if (IsKeyPressed(KEY_RIGHT_BRACKET) || IsKeyPressed(KEY_LEFT_BRACKET)) {
            index = IsKeyPressed(KEY_RIGHT_BRACKET) ? (index + 1) % count : (index + count - 1) % count;
            slice = 0;
            dirty = true;
        }
        const auto& spec = bufferSpecs[index];
        const Rectangle area = fitSlice(spec);
        if (!volume) {
            if (IsKeyPressed(KEY_PAGE_UP) && slice < spec.depth - 1) { ++slice; sliceDirty = true; }
            if (IsKeyPressed(KEY_PAGE_DOWN) && slice > 0) { --slice; sliceDirty = true; }
        } else {
            if (IsMouseButtonDown(MOUSE_BUTTON_RIGHT)) {
                const auto delta = GetMouseDelta();
                angle -= delta.x * 0.01f;
                elevation = std::clamp(elevation + delta.y * 0.01f, -1.5f, 1.5f);
            }
            distance = std::clamp(distance - GetMouseWheelMove() * 0.25f, 2.0f, 12.0f);
            camera.position = {distance * std::cos(elevation) * std::sin(angle),
                               distance * std::sin(elevation),
                               distance * std::cos(elevation) * std::cos(angle)};
        }

        const bool reachedLimit = maxSteps && simulation.stepCount() >= *maxSteps;
        if (!reachedLimit && (!paused || IsKeyPressed(KEY_ENTER))) {
            simulation.step(readInput(spec, area, slice, volume, camera));
            dirty = true;
        }
        if (dirty) {
            data = simulation.readBuffer(index);
            sliceDirty = true;
            dirty = false;
        }
        if (!volume && sliceDirty) {
            texture.update(spec, data, slice);
            sliceDirty = false;
        }

        BeginDrawing();
        ClearBackground({21, 28, 40, 255});
        if (volume) drawVolume(spec, data, camera);
        else texture.draw(area);
        const auto title = std::string(volume ? "3D  |  " : "2D  |  ") + spec.name +
            "  |  Step " + std::to_string(simulation.stepCount()) + (paused ? " (paused)" : "") +
            (volume ? "" : "  |  Z = " + std::to_string(slice));
        DrawRectangle(0, 0, GetScreenWidth(), 32, {12, 17, 26, 255});
        DrawText(title.c_str(), 10, 8, 16, RAYWHITE);
        DrawRectangle(0, GetScreenHeight() - 30, GetScreenWidth(), 30, {12, 17, 26, 255});
        const auto controls = std::string("Space: pause   Enter: step   [ / ]: buffer   ") +
            (view2D && view3D ? "Tab: view   " : "") +
            (volume ? "Right drag: orbit   Wheel: zoom" : "PgUp / PgDn: slice");
        DrawText(controls.c_str(), 10, GetScreenHeight() - 23, 15, RAYWHITE);
        EndDrawing();
    }
}
