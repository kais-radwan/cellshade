// Compact mode is byte-identical to the JS octant encoder. The screen record has the wire layout
// (bottom up, eight bytes per cell), with the colours that were actually drawn.
// This makes the diff independent of the previous tolerance and avoids a frame copy.
#include <stdint.h>
#include <string.h>

#if defined(__x86_64__) && (defined(__GNUC__) || defined(__clang__))
#include <immintrin.h>
#define HAVE_AVX2_TARGET 1
#endif

static inline uint32_t rgb(const uint8_t *p) {
  return p[0] | (p[1] << 8) | (p[2] << 16);
}

static inline int glyph(const uint8_t *p) { return p[3] | (p[7] << 8); }

static inline int differs(const uint8_t *a, const uint8_t *b, int tol) {
  for (int k = 0; k < 3; ++k)
    if (a[k] - b[k] > tol || b[k] - a[k] > tol) return 1;
  return 0;
}

// One bit per changed cell. Validate the entire input before modifying the screen
// record or using a glyph as an index. A space has no visible foreground.
static int diff_scalar(const uint8_t *px, const uint8_t *shown, uint8_t *masks,
                       int count, int tol, int valid, int glyphs) {
  for (int i = 0; i < count; i++, px += 8, shown += 8) {
    if (!(i & 7)) masks[i >> 3] = 0;
    int p = glyph(px);
    if (p >= glyphs) return -1;
    if (!valid || p != glyph(shown) || differs(px + 4, shown + 4, tol) || (p && differs(px, shown, tol)))
      masks[i >> 3] |= 1 << (i & 7);
  }
  return 0;
}

#ifdef HAVE_AVX2_TARGET
// Compare four complete cells at a time. Each RGB byte gets the colour
// tolerance, the two glyph bytes always get zero. Most grids have no extras.
__attribute__((target("avx2")))
static int diff_avx2(const uint8_t *px, const uint8_t *shown, uint8_t *masks,
                     int count, int tol, int valid, int glyphs) {
  const __m256i t = _mm256_set1_epi32(tol * 0x010101);
  const __m256i high = _mm256_set1_epi64x(0xff00000000000000ULL);
  const __m256i zero = _mm256_setzero_si256();
  int i = 0;
  for (; i <= count - 8; i += 8) {
    int mask = 0;
    for (int j = 0; j < 8; j += 4) {
      const uint8_t *a = px + (i + j) * 8;
      __m256i x = _mm256_loadu_si256((const __m256i *)a);
      if (!_mm256_testz_si256(x, high)) {
        for (int k = 0; k < 4; k++) if (glyph(a + k * 8) >= glyphs) return -1;
      }
      __m256i y = _mm256_loadu_si256((const __m256i *)(shown + (i + j) * 8));
      __m256i d = _mm256_or_si256(_mm256_subs_epu8(x, y), _mm256_subs_epu8(y, x));
      __m256i equal = _mm256_cmpeq_epi64(_mm256_subs_epu8(d, t), zero);
      mask |= _mm256_movemask_pd(_mm256_castsi256_pd(equal)) << j;
    }
    masks[i >> 3] = valid ? (uint8_t)~mask : 255;
  }
  return diff_scalar(px + i * 8, shown + i * 8, masks + i / 8, count - i, tol, valid, glyphs);
}
#endif

// The next store overwrites the unused bytes. The output allocation includes
// four bytes of padding, as does the flat UTF-8 glyph table.
typedef struct { uint8_t bytes[4], len; } Digits;
static Digits digits[256];
static uint8_t padded[256][4];
__attribute__((constructor)) static void init_digits(void) {
  for (int n = 0; n < 256; n++) {
    padded[n][0] = '0' + n / 100;
    padded[n][1] = '0' + n / 10 % 10;
    padded[n][2] = '0' + n % 10;
    padded[n][3] = ';';
    Digits *d = &digits[n];
    if (n >= 100) d->bytes[d->len++] = '0' + n / 100;
    if (n >= 10) d->bytes[d->len++] = '0' + (n / 10) % 10;
    d->bytes[d->len++] = '0' + n % 10;
    d->bytes[d->len++] = ';';
  }
}

static inline uint8_t *put_rgb(uint8_t *out, uint32_t c) {
  for (int k = 0; k < 3; k++, c >>= 8) {
    const Digits *d = &digits[c & 255];
    memcpy(out, d->bytes, 4);
    out += d->len;
  }
  return out - 1; // last ';' becomes either 'm' or the separator
}

static inline uint8_t *put_num(uint8_t *out, int v) {
  if (v >= 10000) *out++ = '0' + v / 10000;
  if (v >= 1000) *out++ = '0' + (v / 1000) % 10;
  if (v >= 100) *out++ = '0' + (v / 100) % 10;
  if (v >= 10) *out++ = '0' + (v / 10) % 10;
  *out++ = '0' + v % 10;
  return out;
}

// Local terminal only. Fixed-width decimal SGR fields trade a few extra
// ASCII digits for independent stores and a predictable parser. Only
// ordinary cursor moves, SGR and UTF-8 reach the terminal.
static inline void padded_rgb(uint8_t *out, const uint8_t *c) {
  memcpy(out, padded[c[0]], 4);
  memcpy(out + 4, padded[c[1]], 4);
  memcpy(out + 8, padded[c[2]], 4);
}

// The row can start or end in the middle of a mask byte.
static inline unsigned row_mask(const uint8_t *masks, int base, int start, int end) {
  unsigned mask = masks[base >> 3];
  if (base < start) mask &= 255u << (start - base);
  if (base + 8 > end) mask &= (1u << (end - base)) - 1;
  return mask;
}

static inline uint8_t *move_cursor(uint8_t *out, int row, int col, int skip) {
  *out++ = 27; *out++ = '[';
  if (skip < 0) {
    out = put_num(out, row); *out++ = ';'; out = put_num(out, col); *out++ = 'H';
  } else {
    if (skip > 1) out = put_num(out, skip);
    *out++ = 'C';
  }
  return out;
}

// Keep this loop independent of the compact encoder's pen and run state.
static int encode_local(const uint8_t *px, uint8_t *shown, const uint8_t *masks, int valid,
                        int rows, int cols, int top, int left, uint8_t *out,
                        const uint32_t *offsets, const uint8_t *lengths, const uint8_t *bytes) {
  uint8_t *o = out;
  for (int r = 0; r < rows; r++) {
    int start = (rows - r - 1) * cols, end = start + cols, next = -1;
    for (int base = start & ~7; base < end; base += 8) {
      unsigned mask = row_mask(masks, base, start, end);
      for (; mask; mask &= mask - 1) {
        int i = base + __builtin_ctz(mask);
        const uint8_t *src = px + i * 8;
        uint8_t *dst = shown + i * 8;
        int p = glyph(src);
        if (!p && valid && !glyph(dst) && rgb(src + 4) == rgb(dst + 4)) continue;
        if (next != i) o = move_cursor(o, top + r, left + i - start, next < 0 ? -1 : i - next);
        if (p) {
          memcpy(o, "\033[38;2;", 7); padded_rgb(o + 7, src);
          memcpy(o + 19, "48;2;", 5); padded_rgb(o + 24, src + 4);
          o[35] = 'm';
          memcpy(o + 36, bytes + offsets[p], 4);
          o += 36 + lengths[p];
        } else {
          memcpy(o, "\033[48;2;", 7); padded_rgb(o + 7, src + 4);
          o[18] = 'm'; o[19] = ' ';
          o += 20;
        }
        memcpy(dst, src, 8);
        next = i + 1;
      }
    }
  }
  return (int)(o - out);
}

typedef struct {
  uint8_t *out;
  const uint32_t *offsets;
  const uint8_t *lengths, *bytes;
  int top, left, row, col;
  int fg, bg;
} Pen;

static inline void emit(Pen *pen, int r, int c, int ch, int fg, int bg) {
  uint8_t *out = pen->out;
  if (pen->row != r || pen->col != c)
    out = move_cursor(out, pen->top + r, pen->left + c, pen->row != r ? -1 : c - pen->col);
  int f = fg >= 0 && fg != pen->fg, b = bg >= 0 && bg != pen->bg;
  if (f || b) {
    *out++ = 27; *out++ = '[';
    if (f) {
      memcpy(out, "38;2;", 5); out = put_rgb(out + 5, fg); pen->fg = fg;
      if (b) *out++ = ';';
    }
    if (b) {
      memcpy(out, "48;2;", 5); out = put_rgb(out + 5, bg); pen->bg = bg;
    }
    *out++ = 'm';
  }
  memcpy(out, pen->bytes + pen->offsets[ch], 4);
  pen->out = out + pen->lengths[ch];
  pen->row = r; pen->col = c + 1;
}

// At zero tolerance each run's colour is known immediately. Emit directly,
// choosing exactly the same orientation (including tie-break) as decidePass.
static inline void exact(Pen *pen, int r, int c, int p, const uint8_t *src) {
  int f = rgb(src), b = rgb(src + 4);
  if (!p) {
    if (b != pen->bg && b == pen->fg) emit(pen, r, c, 255, b, -1);
    else emit(pen, r, c, 0, -1, b);
  } else if (p < 256 && (b == pen->fg) + (f == pen->bg) > (f == pen->fg) + (b == pen->bg)) {
    emit(pen, r, c, p ^ 255, b, f);
  } else emit(pen, r, c, p, f, b);
}

// Nonzero tolerance needs two passes: finish the colour boxes before
// emitting. Each RGB channel occupies its own byte, so the min/max values
// and the floor of their average can be computed without unpacking them.
typedef struct { uint32_t lo, hi; int id; } Run;

static inline uint32_t min_rgb(uint32_t x, uint32_t y) {
#ifdef HAVE_AVX2_TARGET
  return _mm_cvtsi128_si32(_mm_min_epu8(_mm_cvtsi32_si128(x), _mm_cvtsi32_si128(y)));
#else
  uint32_t m = 0;
  for (int k = 0; k < 24; k += 8) {
    unsigned a = (x >> k) & 255, b = (y >> k) & 255;
    m |= (a < b ? a : b) << k;
  }
  return m;
#endif
}

static inline int fits(Run run, uint32_t col, uint32_t span) {
  if (run.id < 0) return 0;
  uint32_t hi = run.hi + col - min_rgb(run.hi, col);
  uint32_t range = hi - min_rgb(run.lo, col);
  return min_rgb(range, span) == range;
}

static inline int extend(Run *run, uint32_t c, int fits, int *runs, int *colors) {
  if (fits) {
    run->lo = min_rgb(run->lo, c);
    run->hi += c - min_rgb(run->hi, c);
  } else {
    run->id = (*runs)++;
    run->lo = run->hi = c;
  }
  colors[run->id] = (run->lo & run->hi) + (((run->lo ^ run->hi) & 0xfefefe) >> 1);
  return run->id;
}

typedef struct { int cell, row, fg, bg; } Update;

static inline void plan(Update *u, int p, const uint8_t *src, Run *fg, Run *bg,
                        uint32_t span, int *runs, int *colors) {
  uint32_t f = rgb(src), b = rgb(src + 4);
  int fe = !p || fits(*fg, f, span), be = fits(*bg, b, span);
  int flip = 0;
  if (p < 256 && !(fe && be)) {
    int xf = fits(*fg, b, span), xb = !p || fits(*bg, f, span);
    if (xf + xb > fe + be) { flip = 1; fe = xf; be = xb; }
  }
  u->fg = (p || flip) ? extend(fg, flip ? b : f, fe, runs, colors) : -1;
  u->bg = (p || !flip) ? extend(bg, flip ? f : b, be, runs, colors) : -1;
  if (flip) u->cell = ~u->cell;
}

int encode_octants(const uint8_t *px, uint8_t *shown, uint8_t *masks, int valid, int rows, int cols,
                    int top, int left, int tol, uint8_t *out, const uint32_t *offsets, const uint8_t *lengths,
                    const uint8_t *bytes, int glyphs, Update *updates, int *colors, int local) {
  int count = rows * cols;
  int error;
#ifdef HAVE_AVX2_TARGET
  if (__builtin_cpu_supports("avx2") && glyphs >= 256)
    error = diff_avx2(px, shown, masks, count, tol, valid, glyphs);
  else
#endif
    error = diff_scalar(px, shown, masks, count, tol, valid, glyphs);
  if (error) return -1;
  if (local && !tol)
    return encode_local(px, shown, masks, valid, rows, cols, top, left, out, offsets, lengths, bytes);

  Pen pen = {out, offsets, lengths, bytes, top, left, -1, -1, -1, -1};
  int n = 0, runs = 0;
  Run fg = {0, 0, -1}, bg = {0, 0, -1};
  uint32_t span = (tol >= 128 ? 255 : 2 * tol) * 0x010101;
  for (int r = 0; r < rows; r++) {
    int start = (rows - r - 1) * cols, end = start + cols;
    for (int base = start & ~7; base < end; base += 8) {
      unsigned mask = row_mask(masks, base, start, end);
      for (; mask; mask &= mask - 1) {
        int i = base + __builtin_ctz(mask);
        const uint8_t *src = px + i * 8;
        uint8_t *dst = shown + i * 8;
        int p = glyph(src);
        // SIMD compared both colours. Ignore the hidden colour of spaces.
        if (!p && valid && !glyph(dst) && !differs(src + 4, dst + 4, tol)) continue;
        if (!tol) {
          exact(&pen, r, i - start, p, src);
          memcpy(dst, src, 8);
        } else {
          Update *u = &updates[n++];
          u->cell = i; u->row = r;
          plan(u, p, src, &fg, &bg, span, &runs, colors);
        }
      }
    }
  }
  for (int k = 0; k < n; k++) {
    Update u = updates[k];
    int flip = u.cell < 0, i = flip ? ~u.cell : u.cell;
    int f = u.fg >= 0 ? colors[u.fg] : -1, b = u.bg >= 0 ? colors[u.bg] : -1;
    int p = glyph(px + i * 8);
    emit(&pen, u.row, i - (rows - 1 - u.row) * cols, flip ? p ^ 255 : p, f, b);
    uint8_t *dst = shown + i * 8;
    int on = p ? (flip ? b : f) : (flip ? f : b), off = flip ? f : b;
    for (int j = 0; j < 3; ++j) { dst[j] = on >> (8 * j); dst[j + 4] = off >> (8 * j); }
    dst[3] = p; dst[7] = p >> 8;
  }
  return (int)(pen.out - out);
}

// The half-block backend uses the same six-byte RGB record and the same sequence
// of CUP, foreground, background and UTF-8 bytes as its JavaScript fallback.
static inline uint32_t average(const uint8_t *p, int stride, int ss, double inv) {
  if (ss == 1) return rgb(p);
  int r = 0, g = 0, b = 0;
  for (int y = 0; y < ss; y++) {
    const uint8_t *row = p + y * stride;
    for (int x = 0; x < ss; x++, row += 4) {
      r += row[0]; g += row[1]; b += row[2];
    }
  }
  return (uint32_t)(r * inv + 0.5) | ((uint32_t)(g * inv + 0.5) << 8) | ((uint32_t)(b * inv + 0.5) << 16);
}

int encode_halves(const uint8_t *px, uint8_t *shown, int valid, int rows, int cols,
                  int top, int left, int ss, int tol, uint8_t *out) {
  uint8_t *start = out;
  int stride = cols * ss * 4, half = ss * stride;
  double inv = 1.0 / (ss * ss);
  int fg = -1, bg = -1;
  for (int r = 0; r < rows; r++) {
    const uint8_t *bottom = px + (rows - 1 - r) * 2 * half;
    int next = -1;
    for (int c = 0; c < cols; c++, shown += 6, bottom += ss * 4) {
      int a = average(bottom + half, stride, ss, inv), b = average(bottom, stride, ss, inv);
      if (valid && a == (int)rgb(shown) && b == (int)rgb(shown + 3)) continue;
      uint8_t cur[6] = {a, a >> 8, a >> 16, b, b >> 8, b >> 16};
      if (valid && tol && !differs(cur, shown, tol) && !differs(cur + 3, shown + 3, tol)) continue;
      memcpy(shown, cur, 6);
      if (next != c) {
        *out++ = 27; *out++ = '['; out = put_num(out, top + r);
        *out++ = ';'; out = put_num(out, left + c); *out++ = 'H';
      }
      if (a != b && a != fg) {
        memcpy(out, "\033[38;2;", 7); out = put_rgb(out + 7, a); *out++ = 'm'; fg = a;
      }
      if (b != bg) {
        memcpy(out, "\033[48;2;", 7); out = put_rgb(out + 7, b); *out++ = 'm'; bg = b;
      }
      if (a == b) *out++ = ' ';
      else { *out++ = 0xe2; *out++ = 0x96; *out++ = 0x80; }
      next = c + 1;
    }
  }
  return (int)(out - start);
}
