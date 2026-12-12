// Optional libchafa adapter for the existing RGBA -> fitted cells quality test.
// Only CHAFA_PIXEL_MODE_SYMBOLS is used. No image protocols or terminal IO.
#include <chafa.h>

ChafaCanvas *symbols_new(int cols, int rows, const gunichar *codes, int count, int threads) {
  chafa_set_n_threads(threads);
  ChafaCanvasConfig *cfg = chafa_canvas_config_new();
  ChafaSymbolMap *map = chafa_symbol_map_new();
  for (int i = 0; i < count; i++) chafa_symbol_map_add_by_range(map, codes[i], codes[i]);
  chafa_canvas_config_set_symbol_map(cfg, map);
  chafa_canvas_config_set_pixel_mode(cfg, CHAFA_PIXEL_MODE_SYMBOLS);
  chafa_canvas_config_set_canvas_mode(cfg, CHAFA_CANVAS_MODE_TRUECOLOR);
  chafa_canvas_config_set_geometry(cfg, cols, rows);
  int actual_cols, actual_rows;
  chafa_canvas_config_get_geometry(cfg, &actual_cols, &actual_rows);
  ChafaCanvas *canvas = actual_cols == cols && actual_rows == rows ? chafa_canvas_new(cfg) : NULL;
  chafa_canvas_config_unref(cfg);
  chafa_symbol_map_unref(map);
  return canvas;
}

void symbols_free(ChafaCanvas *canvas) {
  chafa_canvas_unref(canvas);
}

// Input is top-down, output is bottom-up like the GPU fitter. Only time the fit.
double symbols_fit(ChafaCanvas *canvas, const guint8 *rgba, int width, int height,
                   const gunichar *codes, int count, guint8 *out) {
  gint64 start = g_get_monotonic_time();
  chafa_canvas_draw_all_pixels(canvas, CHAFA_PIXEL_RGBA8_UNASSOCIATED, rgba, width, height, width * 4);
  double ms = (g_get_monotonic_time() - start) / 1000.0;
  int cols, rows;
  chafa_canvas_config_get_geometry(chafa_canvas_peek_config(canvas), &cols, &rows);
  for (int y = rows - 1; y >= 0; --y) for (int x = 0; x < cols; ++x) {
    gunichar code = chafa_canvas_get_char_at(canvas, x, y);
    int i = 0, fg, bg;
    while (i < count && codes[i] != code) i++;
    if (i == count) return -1.0 - code;
    chafa_canvas_get_colors_at(canvas, x, y, &fg, &bg);
    if ((fg < 0 && i != 0) || (bg < 0 && i != 255)) return -1;
    *out++ = fg >> 16; *out++ = fg >> 8; *out++ = fg; *out++ = i;
    *out++ = bg >> 16; *out++ = bg >> 8; *out++ = bg; *out++ = i >> 8;
  }
  return ms;
}
