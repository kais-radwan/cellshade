// Text terminal for the frame-oriented subset emitted by Cellshade.
// Input is UTF-8 + CSI only. Each write ends on a character/escape boundary.
// The screen stores two 0x--RRGGBB words per cell, with the glyph index in
// the high bytes. No per-character allocations, style interning or shaping.
#include <stdint.h>
#include <string.h>
#include "../parallel.h"

typedef struct { uint32_t x, y, fg, bg, reverse, last; } Cursor;

static inline int digit(unsigned c) { return c - '0' < 10; }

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

// Decode consecutive truecolor changes and the common space / block
// glyphs without re-entering the general CSI parser for every character.
// Stop on the first unfamiliar sequence, leaving it intact for feed_ansi.
static inline const uint8_t *truecolor_run(const uint8_t *s, const uint8_t *end, Cursor *c,
                                           uint32_t *cells, uint32_t cols, const uint16_t *glyphs) {
  while (end - s >= 19 && s[0] == 27 && s[1] == '[' && (s[2] == '3' || s[2] == '4') &&
         !memcmp(s + 3, "8;2;", 4)) {
    uint32_t fg = c->fg, bg = c->bg;
    const uint8_t *p = rgb(s + 7, s[2] == '3' ? &fg : &bg);
    if (!p) break;
    if (*p == ';' && end - p >= 18 && !memcmp(p, ";48;2;", 6)) {
      p = rgb(p + 6, &bg);
      if (!p) break;
    }
    if (*p != 'm') break;
    c->fg = fg; c->bg = bg; s = p + 1;
    if (s < end && *s == ' ') {
      put(cells, c, cols, glyphs[' ']);
      s++;
    } else if (end - s >= 3 && s[0] == 0xe2 && (s[1] & 192) == 128 && (s[2] & 192) == 128) {
      uint32_t cp = 0x2000 | ((s[1] & 63) << 6) | (s[2] & 63);
      if (glyphs[cp] == 0xffff) break;
      put(cells, c, cols, glyphs[cp]);
      s += 3;
    } else if (end - s >= 4 && s[0] == 0xf0 && (s[1] & 240) == 144 &&
               (s[2] & 192) == 128 && (s[3] & 192) == 128) {
      // Plane 1 contains the four-byte Unicode octants.
      uint32_t cp = ((s[1] & 63) << 12) | ((s[2] & 63) << 6) | (s[3] & 63);
      if (glyphs[cp] == 0xffff) break;
      put(cells, c, cols, glyphs[cp]);
      s += 4;
    } else break;
  }
  return s;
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

// With a nonzero limit, accept only independent rows. Require CUP before
// the first write, bound every vertical move, and reject global operations
// (clear, reverse, etc.) before they can affect another slice.
static int feed(const uint8_t *s, int len, uint32_t *cells, uint32_t cols, uint32_t rows,
                Cursor *state, const uint16_t *glyphs, const uint32_t *palette,
                uint32_t first, uint32_t limit) {
  const uint8_t *end = s + len;
  Cursor c = *state;
  if (limit) {
    if (len < 3 || s[0] != 27 || s[1] != '[') return -1;
    const uint8_t *p = s + 2;
    while (p < end && (digit(*p) || *p == ';')) p++;
    if (p == end || *p != 'H') return -1;
  }
  while (s < end) {
    uint32_t cp = *s++;
    if (cp == 27) {
      if (s == end || *s++ != '[') return -1;
      if (end - s >= 17 && (s[0] == '3' || s[0] == '4')) {
        const uint8_t *p = truecolor_run(s - 2, end, &c, cells, cols, glyphs);
        if (p != s - 2) { s = p; continue; }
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
      if (limit && fin != 'H' && fin != 'C' && fin != 'm') return -1;
      switch (fin) {
        case 'H':
          c.y = clamp(count - 1, rows);
          if (limit && (c.y < first || c.y >= limit)) return -1;
          c.x = clamp(v[1] ? v[1] - 1 : 0, cols);
          break;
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
        case 'm':
          if (sgr(&c, v, n, palette) || (limit && c.reverse != state->reverse)) return -1;
          break;
        default: return -1;
      }
      continue;
    }
    if (cp == '\r') { c.x = 0; continue; }
    if (cp == '\n') { if (limit) return -1; c.y = clamp(c.y + 1, rows); continue; }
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

// A row starting with CUP, both truecolor pens and a printable glyph
// establishes its cursor, colours and last glyph from the text alone.
static const uint8_t *find_row(const uint8_t *lo, const uint8_t *hi, const uint8_t *end, uint32_t *row) {
  for (const uint8_t *s = lo; s < hi;) {
    const uint8_t *h = memchr(s, 'H', hi - s);
    if (!h) break;
    s = h + 1;
    if (end - s < 37 || memcmp(s, "\033[38;2;", 7)) continue;
    uint32_t color;
    const uint8_t *p = rgb(s + 7, &color);
    if (!p || memcmp(p, ";48;2;", 6)) continue;
    p = rgb(p + 6, &color);
    if (!p || *p != 'm' || p[1] < ' ') continue;
    p = h;
    while (p > lo && digit(p[-1])) p--;
    if (p == h || p == lo || p[-1] != ';') continue;
    const uint8_t *semi = --p;
    while (p > lo && digit(p[-1])) p--;
    if (p == semi || semi - p > 5 || p - lo < 2 || p[-2] != 27 || p[-1] != '[') continue;
    uint32_t r = 0;
    for (const uint8_t *q = p; q < semi; q++) r = r * 10 + *q - '0';
    if (!r) continue;
    *row = r - 1;
    return p - 2;
  }
  return NULL;
}

typedef struct {
  const uint8_t *text;
  int len;
  uint32_t *cells;
  uint32_t cols, rows;
  Cursor cursor;
  const uint16_t *glyphs;
  const uint32_t *palette;
  uint32_t first, limit;
  int error;
} Slice;

static void *parse_slice(void *arg) {
  Slice *b = arg;
  b->error = feed(b->text, b->len, b->cells, b->cols, b->rows, &b->cursor, b->glyphs, b->palette, b->first, b->limit);
  return NULL;
}

int feed_ansi(const uint8_t *s, int len, uint32_t *cells, uint32_t cols, uint32_t rows,
              Cursor *state, const uint16_t *glyphs, const uint32_t *palette) {
  int wanted = slice_count(len, 1000000);
  if (wanted > 1 && s[0] == 27 && s[1] == '[') {
    Slice jobs[MAX_SLICES] = {{s, len, cells, cols, rows, *state, glyphs, palette, 0, rows, 0}};
    int count = 1;
    for (int i = 1; i < wanted; i++) {
      const uint8_t *pos = s + (len / wanted) * i;
      uint32_t y;
      const uint8_t *start = find_row(pos, pos + len / (3 * wanted), s + len, &y);
      if (!start || y <= jobs[count - 1].first || y >= rows) continue;
      jobs[count] = jobs[count - 1];
      jobs[count - 1].len = (int)(start - jobs[count - 1].text);
      jobs[count - 1].limit = y;
      jobs[count].text = start;
      jobs[count].len = (int)(s + len - start);
      jobs[count].first = y;
      count++;
    }
    if (count > 1) {
      run_slices(jobs, sizeof(Slice), count, parse_slice);
      int failed = 0;
      for (int i = 0; i < count; i++) failed |= jobs[i].error;
      if (!failed) { *state = jobs[count - 1].cursor; return 0; }
      // Replaying from the original cursor overwrites every speculative
      // write. No supported command reads previously painted cells.
    }
  }
  return feed(s, len, cells, cols, rows, state, glyphs, palette, 0, 0);
}
