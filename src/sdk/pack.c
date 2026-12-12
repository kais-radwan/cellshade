// Rebuild the 285-byte WebAssembly module from the repository root with
// clang --target=wasm32 -Oz -nostdlib -fno-builtin -msimd128 -Wl,--no-entry,--strip-all,--export=pack,-z,stack-size=0 -o - src/sdk/pack.c | base64 > src/sdk/pack.wasm.txt
// The browser reads GPU data directly into alternating buffers in this module.
#include <wasm_simd128.h>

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
