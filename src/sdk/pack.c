// Rebuild the WebAssembly module from the repository root with
// clang --target=wasm32 -O3 -nostdlib -fno-builtin -msimd128 -Wl,--no-entry,--strip-all,--export=pack,--export=residuals,--export=expand,-z,stack-size=0 -o - src/sdk/pack.c | base64 > src/sdk/pack.wasm.txt
// The browser reads GPU data directly into alternating buffers in this module.
#include <wasm_simd128.h>
#include <stdint.h>

// Each group of 32 cells starts with a 16-bit mask of changed pairs, followed
// by exactly those pairs. The partial group at the end is always literal.
// In the worst case each 256 input bytes produce 258 output bytes.
unsigned pack(const unsigned char *current, const unsigned char *previous,
              unsigned char *out, unsigned bytes) {
  unsigned char *start = out;
  while (bytes >= 256) {
    unsigned char *header = out;
    out += 2;
    unsigned mask = 0;
    for (unsigned j = 0; j < 16; j++) {
      v128_t a = wasm_v128_load(current + j * 16);
      v128_t b = wasm_v128_load(previous + j * 16);
      unsigned changed = wasm_v128_any_true(wasm_v128_xor(a, b));
      // Keep the loop branchless. Overwrite unchanged pairs on the next store.
      wasm_v128_store(out, a);
      out += changed * 16;
      mask |= changed << j;
    }
    header[0] = (unsigned char)mask;
    header[1] = (unsigned char)(mask >> 8);
    current += 256;
    previous += 256;
    bytes -= 256;
  }
  for (unsigned i = 0; i < bytes; i++) out[i] = current[i];
  return (unsigned)(out - start) + bytes;
}

// RGB channels often move together. Treat a cell as a little-endian
// unsigned integer, including any carries across channels. In each 32-bit
// half, bias the red change by 8, then subtract that nibble from green and
// blue. Their bias of 16 leaves the two differences centered at 8.
//
// The short forms are used only when the entire transformed value fits the
// mask, including the glyph bytes. In particular an accepted subtraction
// cannot have borrowed across halves (that would set the high byte of the
// lower half). The decoder therefore recovers both predictors exactly.
#define PRED UINT64_C(0x0000000f0000000f)
#define BIAS UINT64_C(0x0010100800101008)
#define MASK UINT64_C(0x000f0f0f000f0f0f)
#define SHIFT UINT64_C(0x0006060000060600)
#define TINY UINT64_C(0x0003030f0003030f)

static inline uint64_t load(const uint8_t *p) {
  uint64_t x;
  __builtin_memcpy(&x, p, 8);
  return x;
}

// Four two-bit tags per byte, least significant first. Each nibble
// of the constant is a payload length (0, 2, 3, then 7 or 8 bytes).
static inline unsigned length(unsigned lengths, unsigned tag) { return (lengths >> (4 * tag)) & 15; }

// The high glyph byte is normally zero for every cell. A single pass over
// the complete blocks selects the literal width, including extended glyphs.
static int wide(const uint8_t *p, unsigned count) {
  v128_t any = wasm_i64x2_splat(0);
  for (unsigned n = count & ~255u; n; n -= 64, p += 64) {
    v128_t a = wasm_v128_or(wasm_v128_load(p), wasm_v128_load(p + 16));
    v128_t b = wasm_v128_or(wasm_v128_load(p + 32), wasm_v128_load(p + 48));
    any = wasm_v128_or(any, wasm_v128_or(a, b));
  }
  return wasm_v128_any_true(wasm_u64x2_shr(any, 56));
}

// Return zero to choose the original pair codec. Both have a literal tail.
// Allow one width byte and at most 33 bytes for every four cells.
unsigned residuals(const uint8_t *current, const uint8_t *previous, uint8_t *output, unsigned bytes) {
  uint8_t *out = output;
  unsigned literal = wide(current, bytes) ? 8 : 7;
  unsigned lengths = (literal << 12) | 0x320;
  *out++ = (uint8_t)literal;
  unsigned skipped = 0;
  unsigned tail = bytes & 255, pairs = 2 * (bytes / 256);
  for (; bytes > tail; bytes -= 32, current += 32, previous += 32) {
    v128_t lo = wasm_v128_xor(wasm_v128_load(current), wasm_v128_load(previous));
    v128_t hi = wasm_v128_xor(wasm_v128_load(current + 16), wasm_v128_load(previous + 16));
    if (!wasm_v128_any_true(wasm_v128_or(lo, hi))) {
      // Zero tag byte followed by the number of additional unchanged
      // groups. After 256 groups the count wraps and starts a new run.
      if (!skipped) { *out++ = 0; out++; }
      out[-1] = (uint8_t)skipped;
      skipped = (skipped + 1) & 255;
      continue;
    }
    skipped = 0;
    uint8_t *tags = out++;
    unsigned group = 0;
    for (unsigned j = 0; j < 4; j++) {
      uint64_t a = load(current + 8 * j), delta = a - load(previous + 8 * j);
      uint64_t x = delta + BIAS;
      uint64_t m = x - (x & PRED) * 0x10100;
      unsigned small = !((m - SHIFT) & ~TINY), large = !!(m & ~MASK);
      unsigned tag = !delta ? 0 : small ? 1 : 2 + large;
      // Interleave the foreground and background nibbles. If green
      // and blue both fit in two bits after recentering, pack blue
      // into the unused bits of green and omit the third byte.
      uint32_t three = (uint32_t)m | ((uint32_t)(m >> 32) << 4);
      uint32_t t = three - 0x666600;
      uint32_t two = (t & 0x33ff) | ((t >> 6) & 0xcc00);
      uint64_t v = small ? two : large ? a : three;
      // As in pack(), subsequent stores overwrite any excess bytes.
      __builtin_memcpy(out, &v, 8);
      out += length(lengths, tag);
      group |= tag << (j * 2);
    }
    *tags = group;
    pairs += 16 * (!!(group & 15) + !!(group >> 4));
  }
  // Each nonzero pair of tags would cost 16 bytes in the pair codec.
  if ((unsigned)(out - output) >= pairs) return 0;
  for (unsigned i = 0; i < tail; i++) out[i] = current[i];
  return (unsigned)(out - output) + tail;
}

// Expand in place. The caller reserves 32 bytes of lookahead after the
// message for the last group of four loads. Reject truncated and excess
// data before accepting a new base for the next frame.
unsigned expand(uint8_t *base, const uint8_t *wire, unsigned n, unsigned bytes) {
  unsigned tail = bytes & 255;
  if (n <= tail || (*wire != 7 && *wire != 8)) return 0;
  unsigned lengths = (*wire << 12) | 0x320;
  uint64_t mask = *wire == 7 ? UINT64_C(0xffffffffffffff) : UINT64_MAX;
  const uint8_t *p = wire + 1, *end = wire + n - tail;
  for (; bytes > tail; bytes -= 32, base += 32) {
    if (p >= end) return 0;
    unsigned group = *p++;
    if (!group) {
      if (p >= end) return 0;
      unsigned extra = *p++ * 32;
      if (extra >= bytes - tail) return 0;
      bytes -= extra;
      base += extra;
      continue;
    }
    for (unsigned j = 0; j < 4; j++, group >>= 2) {
      unsigned tag = group & 3;
      uint64_t x = load(p);
      p += length(lengths, tag);
      uint64_t two = ((x & 0x33ff) | ((x & 0xcc00) << 6)) + 0x666600;
      uint64_t t = tag == 1 ? two : x & 0xffffff;
      uint64_t m = (t | (t << 28)) & MASK;
      uint64_t delta = (m + (m & PRED) * 0x10100 - BIAS) & -(uint64_t)(tag != 0);
      uint64_t value = tag == 3 ? (x & mask) : load(base + 8 * j) + delta;
      __builtin_memcpy(base + 8 * j, &value, 8);
    }
  }
  if (p != end) return 0;
  for (unsigned i = 0; i < tail; i++) base[i] = p[i];
  return 1;
}
