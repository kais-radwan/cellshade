// Text terminal for the frame-oriented subset emitted by three-terminal.
// Input is UTF-8 + CSI only. Each write ends on a character/escape boundary.
// The screen stores two 0x--RRGGBB words per cell, with the glyph index in
// the high bytes. No per-character allocations, style interning or shaping.
#include <stdint.h>
#include <string.h>
#ifdef __SSE2__
#include <emmintrin.h>
#endif

typedef struct { uint32_t x, y, fg, bg, reverse, last; } Cursor;

static inline int digit(unsigned c) { return c - '0' < 10; }

#ifdef __SSE2__
// RRR;GGG;BBB. Three decimal fields fit in three lanes. A negative
// result asks the regular SGR parser to handle variable-width fields.
// The caller checks the terminator and provides 16 bytes of lookahead.
static inline int padded_rgb(const uint8_t *s) {
  const __m128i d = _mm_sub_epi8(_mm_loadu_si128((const __m128i *)s), _mm_set1_epi8('0'));
  const __m128i zero = _mm_setzero_si128();
  const __m128i high = _mm_subs_epu8(d, _mm_set1_epi8(9));
  const __m128i hundreds = _mm_and_si128(d, _mm_set1_epi32(255));
  const __m128i tens = _mm_and_si128(_mm_srli_epi32(d, 8), _mm_set1_epi32(255));
  const __m128i ones = _mm_and_si128(_mm_srli_epi32(d, 16), _mm_set1_epi32(255));
  const __m128i values = _mm_add_epi16(ones, _mm_add_epi16(_mm_mullo_epi16(hundreds, _mm_set1_epi16(100)),
                                                         _mm_mullo_epi16(tens, _mm_set1_epi16(10))));
  const __m128i bad = _mm_or_si128(high, _mm_srli_epi32(values, 8));
  if ((_mm_movemask_epi8(_mm_cmpeq_epi8(bad, zero)) & 0x777) != 0x777 || s[3] != ';' || s[7] != ';') return -1;
  const __m128i bgr = _mm_shuffle_epi32(values, _MM_SHUFFLE(3, 0, 1, 2));
  return _mm_cvtsi128_si32(_mm_packus_epi16(_mm_packs_epi32(bgr, zero), zero)) & 0xffffff;
}
#endif

// The overwhelmingly common case is a 24-bit pen change. Consume it directly
// without constructing an array of SGR arguments. Caller guarantees 12 bytes
// of lookahead (three components, each up to three digits and a separator).
static inline const uint8_t *rgb(const uint8_t *s, uint32_t *result) {
  uint32_t value = 0;
  for (int k = 0; k < 3; k++) {
    unsigned n = *s++ - '0';
    if (n > 9) return NULL;
    if (digit(*s)) {
      n = n * 10 + *s++ - '0';
      if (digit(*s)) n = n * 10 + *s++ - '0';
    }
    if (n > 255 || (k < 2 && *s++ != ';')) return NULL;
    value = (value << 8) | n;
  }
  *result = value;
  return s;
}

static inline void put(uint32_t *cells, Cursor *c, uint32_t cols, uint32_t glyph) {
  uint32_t *dst = cells + 2 * (c->y * cols + c->x);
  dst[0] = (c->reverse ? c->bg : c->fg) | (glyph << 24);
  dst[1] = (c->reverse ? c->fg : c->bg) | ((glyph >> 8) << 24);
  c->last = glyph;
  if (c->x + 1 < cols) c->x++;
}

static int sgr(Cursor *c, const uint32_t *v, int n, const uint32_t *palette) {
  for (int i = 0; i < n; i++) {
    unsigned a = v[i];
    if (a == 0) { c->fg = palette[7]; c->bg = palette[0]; c->reverse = 0; }
    else if (a == 7 || a == 27) c->reverse = a == 7;
    else if (a == 38 || a == 48) {
      uint32_t *pen = a == 38 ? &c->fg : &c->bg;
      if (i + 2 < n && v[i+1] == 5 && v[i+2] < 256) {
        *pen = palette[v[i+2]]; i += 2;
      } else if (i + 4 < n && v[i+1] == 2 && (v[i+2] | v[i+3] | v[i+4]) < 256) {
        *pen = (v[i+2] << 16) | (v[i+3] << 8) | v[i+4]; i += 4;
      } else return -1;
    } else if (a >= 30 && a <= 37) c->fg = palette[a - 30];
    else if (a >= 40 && a <= 47) c->bg = palette[a - 40];
    else if (a >= 90 && a <= 97) c->fg = palette[a - 90 + 8];
    else if (a >= 100 && a <= 107) c->bg = palette[a - 100 + 8];
    else if (a == 39) c->fg = palette[7];
    else if (a == 49) c->bg = palette[0];
    else return -1;
  }
  return 0;
}

static inline uint32_t clamp(uint32_t at, uint32_t size) { return at < size ? at : size - 1; }

int feed_ansi(const uint8_t *s, int len, uint32_t *cells, uint32_t cols, uint32_t rows,
              Cursor *state, const uint16_t *glyphs, const uint32_t *palette) {
  const uint8_t *end = s + len;
  Cursor c = *state;
  while (s < end) {
    uint32_t cp = *s++;
    if (cp == 27) {
      if (s == end || *s++ != '[') return -1;
#ifdef __SSE2__
      if (end - s >= 21 && !memcmp(s, "48;2;", 5) && s[16] == 'm' && s[17] == ' ') {
        int bg = padded_rgb(s + 5);
        if (bg >= 0) {
          c.bg = bg;
          put(cells, &c, cols, glyphs[' ']);
          s += 18;
          continue;
        }
      } else if (end - s >= 38 && !memcmp(s, "38;2;", 5) && !memcmp(s + 16, ";48;2;", 6) && s[33] == 'm') {
        int fg = padded_rgb(s + 5), bg = padded_rgb(s + 22);
        if ((fg | bg) >= 0) { c.fg = fg; c.bg = bg; s += 34; continue; }
      }
#endif
      if (end - s >= 17 && (s[0] == '3' || s[0] == '4') && !memcmp(s + 1, "8;2;", 4)) {
        const uint8_t *p = rgb(s + 5, *s == '3' ? &c.fg : &c.bg);
        if (!p) return -1;
        if (end - p >= 18 && !memcmp(p, ";48;2;", 6)) {
          p = rgb(p + 6, &c.bg);
          if (!p) return -1;
        }
        if (*p == 'm') { s = p + 1; continue; }
      }
      int mode = s < end && *s == '?';
      s += mode;
      uint32_t v[16] = {0};
      int n = 0;
      do {
        if (n == 16) return -1;
        unsigned x = 0;
        while (s < end && digit(*s)) {
          x = x * 10 + *s++ - '0';
          if (x > 65535) return -1;
        }
        v[n++] = x;
        if (s == end) return -1;
      } while (*s++ == ';');
      int fin = s[-1];
      uint32_t count = v[0] ? v[0] : 1;
      if (mode) {
        if (n != 1 || v[0] != 2026 || (fin != 'h' && fin != 'l')) return -1;
        continue; // all parts of one write are presented together
      }
      switch (fin) {
        case 'H': c.y = clamp(count - 1, rows); c.x = clamp(v[1] ? v[1] - 1 : 0, cols); break;
        case 'G': c.x = clamp(count - 1, cols); break;
        case 'C': c.x = clamp(c.x + count, cols); break;
        case 'B': c.y = clamp(c.y + count, rows); break;
        case 'b':
          if (count > cols) return -1;
          while (count--) put(cells, &c, cols, c.last);
          break;
        case 'J':
          if (v[0] != 2) return -1;
          memset(cells, 0, (size_t)cols * rows * 8);
          break;
        case 'm': if (sgr(&c, v, n, palette)) return -1; break;
        default: return -1;
      }
      continue;
    }
    if (cp == '\r') { c.x = 0; continue; }
    if (cp == '\n') { c.y = clamp(c.y + 1, rows); continue; }
    if (cp >= 128) {
      if (cp < 0xc2 || cp > 0xf4) return -1;
      int n = cp < 0xe0 ? 1 : cp < 0xf0 ? 2 : 3;
      if (end - s < n) return -1;
      cp &= 63u >> n;
      for (int j = 0; j < n; j++) {
        if ((*s & 0xc0) != 0x80) return -1;
        cp = (cp << 6) | (*s++ & 63);
      }
      if ((n == 2 && cp < 0x800) || (n == 3 && cp < 0x10000)) return -1;
    }
    if (cp >= 0x20000 || glyphs[cp] == 0xffff) return -2;
    put(cells, &c, cols, glyphs[cp]);
  }
  *state = c;
  return 0;
}
