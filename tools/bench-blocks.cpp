// Feed game frames into Rasterminal's stock Framebuffer. No model loader,
// rasterization, terminal detection or image protocol is involved.
#include "src/terminal/framebuffer.h"
#include <cstring>
#include <cstdint>

namespace {
// The verification pass copies the actual ANSI stream before present() returns.
// Timed passes use Rasterminal's discard_output() just like its own benchmark.
thread_local uint8_t *dst;
thread_local size_t room;
thread_local bool overflow;

int64_t save(const char *data, size_t len) noexcept {
    if (!dst || len > room) overflow = true;
    else {
        std::memcpy(dst, data, len);
        dst += len;
        room -= len;
    }
    return static_cast<int64_t>(len);
}
}

extern "C" {
Framebuffer *blocks_create(int cols, int rows, int verify) noexcept {
    if (cols < 1 || rows < 1 || cols > 65535 || rows > 32767 ||
        int64_t{cols} * rows > 4096 * 1152) return nullptr;
    try {
        GraphicsConfig cfg;
        cfg.backend = GraphicsBackend::Blocks;
        auto *fb = new Framebuffer(cols, rows * 2, true, ColorMode::TrueColor, cfg, false, save);
        if (!verify) fb->discard_output();
        return fb;
    } catch (...) { return nullptr; }
}

void blocks_free(Framebuffer *fb) noexcept { delete fb; }

// readPixels supplies bottom-up RGBA. The CPU renderer normally writes its
// own top-down, packed depth+RGB buffer. Report this conversion separately.
int blocks_stage(Framebuffer *fb, const uint8_t *rgba, int len) noexcept {
    if (!fb || !rgba || len != fb->width() * fb->height() * 4) return -1;
    size_t index = 0;
    for (int y = fb->height() - 1; y >= 0; --y) {
        const uint8_t *p = rgba + y * fb->width() * 4;
        for (int x = 0; x < fb->width(); ++x, p += 4)
            fb->set_pixel_at(index++, 0.0f, {p[0], p[1], p[2]});
    }
    return 0;
}

int blocks_present(Framebuffer *fb, uint8_t *out, int capacity) noexcept {
    if (!fb || capacity < 0) return -1;
    dst = out;
    room = static_cast<size_t>(capacity);
    overflow = false;
    try {
        fb->present();
        const size_t n = fb->last_present().bytes;
        if (overflow || (out && n != static_cast<size_t>(capacity) - room)) return -1;
        return static_cast<int>(n);
    } catch (...) { return -1; }
}
}
