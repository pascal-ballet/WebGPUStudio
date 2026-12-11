#pragma once

#include <cuda_runtime.h>
#include <type_traits>

using uint = unsigned int;
static_assert(sizeof(uint) == 4 && sizeof(int) == 4 && sizeof(float) == 4);

template <typename T, unsigned N>
struct wg_vec;

template <typename T>
struct alignas(sizeof(T) * 2) wg_vec<T, 2> {
    T x, y;
    __device__ T& operator[](uint i) { return i == 0 ? x : y; }
};

template <typename T>
struct alignas(sizeof(T) * 4) wg_vec<T, 3> {
    T x, y, z;
    __device__ T& operator[](uint i) { return i == 0 ? x : i == 1 ? y : z; }
};

template <typename T>
struct alignas(sizeof(T) * 4) wg_vec<T, 4> {
    T x, y, z, w;
    __device__ T& operator[](uint i) { return i == 0 ? x : i == 1 ? y : i == 2 ? z : w; }
};

static_assert(sizeof(wg_vec<float, 3>) == 16 && sizeof(wg_vec<float, 4>) == 16);

template <typename T>
__device__ T wg_lane(T scalar, uint) { return scalar; }

template <typename T, uint N>
__device__ T wg_lane(wg_vec<T, N> vector, uint i) { return vector[i]; }

template <uint N, typename Operation, typename... Args>
__device__ auto wg_map(Operation apply, Args... args) {
    using T = decltype(apply(wg_lane(args, 0)...));
    wg_vec<T, N> result{};
    for (uint i = 0; i < N; ++i) result[i] = apply(wg_lane(args, i)...);
    return result;
}

template <typename T, typename U>
__host__ __device__ constexpr T wg_scalar_cast(U value) {
    if constexpr (std::is_same_v<U, float> && std::is_same_v<T, int>) {
        if (value != value) return 0;
        if (value <= -2147483648.0f) return -2147483647 - 1;
        if (value >= 2147483648.0f) return 2147483647;
    } else if constexpr (std::is_same_v<U, float> && std::is_same_v<T, uint>) {
        if (!(value > 0.0f)) return 0;
        if (value >= 4294967296.0f) return 0xffffffffu;
    } else if constexpr (std::is_same_v<U, uint> && std::is_same_v<T, int>) {
        if (value >= 0x80000000u) return -1 - static_cast<int>(~value);
    }
    return static_cast<T>(value);
}

template <typename T, uint N, typename Value>
__device__ auto wg_vec_cast(Value value) {
    return wg_map<N>([](auto item) { return wg_scalar_cast<T>(item); }, value);
}

template <typename T, uint N, typename U>
__device__ void wg_append(wg_vec<T, N>& result, uint& index, U scalar) {
    result[index++] = scalar;
}

template <typename T, uint N, uint M>
__device__ void wg_append(wg_vec<T, N>& result, uint& index, wg_vec<T, M> vector) {
    for (uint i = 0; i < M; ++i) result[index++] = vector[i];
}

template <typename T, uint N, typename... Parts>
__device__ auto wg_make_vec(Parts... parts) {
    wg_vec<T, N> result{};
    uint index = 0;
    (wg_append(result, index, parts), ...);
    return result;
}

template <uint... Indices, typename T, uint N>
__device__ auto wg_swizzle(wg_vec<T, N> vector) {
    return wg_vec<T, sizeof...(Indices)>{vector[Indices]...};
}

template <typename T, typename U>
__device__ T wg_bitcast(U value) {
    if constexpr (std::is_same_v<T, U>) return value;
    else if constexpr (std::is_same_v<T, float>) return __uint_as_float(static_cast<uint>(value));
    else if constexpr (std::is_same_v<U, float> && std::is_same_v<T, int>) return __float_as_int(value);
    else if constexpr (std::is_same_v<U, float>) return __float_as_uint(value);
    else return wg_scalar_cast<T>(value);
}

template <typename T, typename U, typename Operation>
__device__ void wg_update(T& target, U rhs, Operation apply) {
    target = apply(target, rhs);
}

__host__ __device__ constexpr int wg_negate(int value) { return wg_scalar_cast<int>(0u - static_cast<uint>(value)); }

template <typename T>
__host__ __device__ constexpr T wg_divide(T a, T b) {
    if (b == 0) return a;
    if constexpr (std::is_same_v<T, int>) {
        if (a == (-2147483647 - 1) && b == -1) return a;
    }
    return a / b;
}

template <typename T>
__host__ __device__ constexpr T wg_remainder(T a, T b) {
    if (b == 0) return 0;
    if constexpr (std::is_same_v<T, int>) {
        if (b == -1) return 0;
    }
    return a % b;
}

template <typename T>
__device__ T wg_select(T a, T b, bool condition) { return condition ? b : a; }

template <typename T>
__device__ T wg_min(T a, T b) { return b < a ? b : a; }

template <typename T>
__device__ T wg_max(T a, T b) { return a < b ? b : a; }

template <typename T>
__device__ T wg_clamp(T value, T low, T high) { return wg_min(wg_max(value, low), high); }

__device__ inline float wg_clamp(float value, float low, float high) { return fminf(fmaxf(value, low), high); }

template <typename T>
__device__ T wg_sign(T value) { return static_cast<T>((T{} < value) - (value < T{})); }

__device__ inline int wg_abs(int value) { return value < 0 ? wg_negate(value) : value; }
__device__ inline float wg_fract(float value) { return value - floorf(value); }
__device__ inline float wg_degrees(float value) { return value * 57.29577951308232f; }
__device__ inline float wg_radians(float value) { return value * 0.017453292519943295f; }
__device__ inline float wg_step(float edge, float value) { return value < edge ? 0.0f : 1.0f; }
__device__ inline float wg_mix(float a, float b, float weight) { return a * (1.0f - weight) + b * weight; }

__device__ inline float wg_smoothstep(float low, float high, float value) {
    const float t = wg_clamp((value - low) / (high - low), 0.0f, 1.0f);
    return t * t * (3.0f - 2.0f * t);
}

template <typename T>
__device__ T wg_popcount(T value) { return static_cast<T>(__popc(static_cast<uint>(value))); }

template <typename T>
__device__ T wg_clz(T value) { return static_cast<T>(__clz(static_cast<uint>(value))); }

template <typename T>
__device__ T wg_reverse_bits(T value) { return wg_scalar_cast<T>(__brev(static_cast<uint>(value))); }

template <typename T, uint N>
__device__ T wg_dot(wg_vec<T, N> a, wg_vec<T, N> b) {
    T sum{};
    for (uint i = 0; i < N; ++i) {
        if constexpr (std::is_same_v<T, int>) {
            sum = wg_scalar_cast<int>(static_cast<uint>(sum) + static_cast<uint>(a[i]) * static_cast<uint>(b[i]));
        } else {
            sum += a[i] * b[i];
        }
    }
    return sum;
}

__device__ inline float wg_length(float value) { return fabsf(value); }
__device__ inline float wg_distance(float a, float b) { return fabsf(a - b); }

template <uint N>
__device__ float wg_length(wg_vec<float, N> value) { return sqrtf(wg_dot(value, value)); }

template <uint N>
__device__ float wg_distance(wg_vec<float, N> a, wg_vec<float, N> b) {
    return wg_length(wg_map<N>([](float x, float y) { return x - y; }, a, b));
}

template <uint N>
__device__ auto wg_normalize(wg_vec<float, N> value) {
    return wg_map<N>([](float x, float length) { return x / length; }, value, wg_length(value));
}

__device__ inline wg_vec<float, 3> wg_cross(wg_vec<float, 3> a, wg_vec<float, 3> b) {
    return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x};
}

template <uint N>
__device__ auto wg_reflect(wg_vec<float, N> incident, wg_vec<float, N> normal) {
    return wg_map<N>([](float i, float n, float scale) { return i - scale * n; },
                     incident, normal, 2.0f * wg_dot(normal, incident));
}

template <uint N>
__device__ auto wg_refract(wg_vec<float, N> incident, wg_vec<float, N> normal, float eta) {
    const float dot = wg_dot(normal, incident);
    const float k = 1.0f - eta * eta * (1.0f - dot * dot);
    if (k < 0.0f) return wg_vec<float, N>{};
    return wg_map<N>([](float i, float n, float e, float scale) { return e * i - scale * n; },
                     incident, normal, eta, eta * dot + sqrtf(k));
}

template <uint N>
__device__ auto wg_faceForward(wg_vec<float, N> normal, wg_vec<float, N> incident, wg_vec<float, N> reference) {
    if (wg_dot(reference, incident) < 0.0f) return normal;
    return wg_map<N>([](float value) { return -value; }, normal);
}
