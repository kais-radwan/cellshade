// SDL window and glyph renderer for the local ANSI terminal. One context
// per CLI process. The only per-frame data here is the parsed text screen.
#define GL_GLEXT_PROTOTYPES
#include <SDL.h>
#include <SDL_opengl.h>
#include <ft2build.h>
#include FT_FREETYPE_H
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static SDL_Window *window;
static SDL_GLContext context;
static GLuint program, texture;
static GLint size_location, grid_location;
static int cols, rows;
static char error[1024];
const char *window_error(void) { return error; }

static const char *vertex =
  "#version 330 core\n"
  "void main() {\n"
  "  vec2 v = vec2(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1);\n"
  "  gl_Position = vec4(v, 0, 1);\n"
  "}\n";

static const char *fragment =
  "#version 330 core\n"
  "uniform usampler2D screen;\n"
  "uniform sampler2D glyphs;\n"
  "uniform ivec2 size;\n"
  "uniform ivec3 grid; // columns, rows, cell width\n"
  "out vec4 color;\n"
  "vec3 rgb(uint c) { return vec3(uvec3(c >> 16, c >> 8, c) & 255u); }\n"
  "void main() {\n"
  "  ivec2 p = ivec2(gl_FragCoord.xy); p.y = size.y - 1 - p.y;\n"
  "  int body = (grid.y - 1) * 2 * grid.z;\n"
  "  bool hud = p.y >= body;\n"
  "  int width = hud ? max(8, grid.z) : grid.z;\n"
  "  if (hud) p.y -= body;\n"
  "  ivec2 cell = ivec2(width, 2 * width);\n"
  "  ivec2 pos = width == 2 ? p >> ivec2(1,2) : width == 4 ? p >> ivec2(2,3) : p / cell;\n"
  "  ivec2 local = p - pos * cell;\n"
  "  if (hud) pos.y += grid.y - 1;\n"
  "  if (any(greaterThanEqual(pos, grid.xy))) { color = vec4(0,0,0,1); return; }\n"
  "  uvec2 words = texelFetch(screen, pos, 0).rg;\n"
  "  int code = int((words.r >> 24) | ((words.g >> 24) << 8));\n"
  // At 2x4 and 4x8 each octant covers exactly one or four screen pixels.
  // The first 256 glyphs are indexed by that mask. Keep the atlas for
  // all other sizes, text and non-octant block characters.
  "  if (code < 256 && (width == 2 || width == 4)) {\n"
  "    ivec2 dotPos = width == 2 ? local : local >> 1;\n"
  "    int bit = dotPos.y * 2 + dotPos.x;\n"
  "    color = vec4(rgb((code & (1 << bit)) != 0 ? words.r : words.g) / 255.0, 1);\n"
  "    return;\n"
  "  }\n"
  "  ivec2 uv = (local * 2 + 1) * ivec2(4,8) / cell;\n"
  "  float a = texelFetch(glyphs, ivec2(uv.y * 8 + uv.x, code), 0).r;\n"
  "  vec3 bg = rgb(words.g), fg = rgb(words.r);\n"
  "  color = vec4(floor(bg + (fg - bg) * a + 0.5) / 255.0, 1);\n"
  "}\n";

static int shader(GLenum type, const char *source) {
  GLuint s = glCreateShader(type);
  glShaderSource(s, 1, &source, NULL);
  glCompileShader(s);
  GLint ok;
  glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
  if (!ok) glGetShaderInfoLog(s, sizeof(error), NULL, error);
  else glAttachShader(program, s);
  glDeleteShader(s);
  return ok;
}

// Fill the remaining glyph slots once from the system monospace face.
// Geometric block characters have their own masks, independent of font support.
static int load_font(const char *file, const uint32_t *codes, float *atlas, int count) {
  FT_Library ft;
  FT_Face face;
  if (FT_Init_FreeType(&ft)) return 0;
  if (FT_New_Face(ft, file, 0, &face)) { FT_Done_FreeType(ft); return 0; }
  FT_Set_Pixel_Sizes(face, 0, 13);
  for (int i = 0; i < count; i++) {
    if (!codes[i] || FT_Load_Char(face, codes[i], FT_LOAD_RENDER)) continue;
    FT_GlyphSlot g = face->glyph;
    FT_Bitmap b = g->bitmap;
    if (b.pixel_mode != FT_PIXEL_MODE_GRAY) continue;
    for (int y = 0; y < (int)b.rows; y++) for (int x = 0; x < (int)b.width; x++) {
      int u = x + g->bitmap_left, v = y + 12 - g->bitmap_top;
      if (u >= 0 && u < 8 && v >= 0 && v < 16)
        atlas[i * 128 + v * 8 + u] = b.buffer[y * b.pitch + x] / 255.0f;
    }
  }
  FT_Done_Face(face);
  FT_Done_FreeType(ft);
  return 1;
}

void close_window(void) {
  if (context) SDL_GL_DeleteContext(context);
  if (window) SDL_DestroyWindow(window);
  context = NULL; window = NULL; cols = rows = 0;
  SDL_QuitSubSystem(SDL_INIT_VIDEO);
}

int open_window(int windowed, const char *font, const uint32_t *codes, float *atlas, int count) {
  if (!load_font(font, codes, atlas, count)) {
    snprintf(error, sizeof(error), "cannot load monospace font: %s", font);
    return 0;
  }
  if (SDL_InitSubSystem(SDL_INIT_VIDEO)) goto fail;
  SDL_GL_SetAttribute(SDL_GL_CONTEXT_MAJOR_VERSION, 3);
  SDL_GL_SetAttribute(SDL_GL_CONTEXT_MINOR_VERSION, 3);
  SDL_GL_SetAttribute(SDL_GL_CONTEXT_PROFILE_MASK, SDL_GL_CONTEXT_PROFILE_CORE);
  SDL_GL_SetAttribute(SDL_GL_RED_SIZE, 8);
  SDL_GL_SetAttribute(SDL_GL_GREEN_SIZE, 8);
  SDL_GL_SetAttribute(SDL_GL_BLUE_SIZE, 8);
  window = SDL_CreateWindow("three-terminal | ANSI", SDL_WINDOWPOS_CENTERED, SDL_WINDOWPOS_CENTERED,
                            1200, 680, SDL_WINDOW_OPENGL | SDL_WINDOW_RESIZABLE | SDL_WINDOW_ALLOW_HIGHDPI |
                            (windowed ? 0 : SDL_WINDOW_FULLSCREEN_DESKTOP));
  if (!window) goto fail;
  context = SDL_GL_CreateContext(window);
  if (!context) goto fail;
  SDL_GL_SetSwapInterval(0); // the host already limits frame rate
  glDisable(GL_DITHER);
  program = glCreateProgram();
  if (!shader(GL_VERTEX_SHADER, vertex) || !shader(GL_FRAGMENT_SHADER, fragment)) return 0;
  glLinkProgram(program);
  GLint ok;
  glGetProgramiv(program, GL_LINK_STATUS, &ok);
  if (!ok) { glGetProgramInfoLog(program, sizeof(error), NULL, error); return 0; }
  glUseProgram(program);
  size_location = glGetUniformLocation(program, "size");
  grid_location = glGetUniformLocation(program, "grid");
  glUniform1i(glGetUniformLocation(program, "screen"), 0);
  glUniform1i(glGetUniformLocation(program, "glyphs"), 1);
  GLuint vao, font_tex;
  glGenVertexArrays(1, &vao);
  glBindVertexArray(vao);
  glActiveTexture(GL_TEXTURE1);
  glGenTextures(1, &font_tex);
  // One flattened 8x16 mask per row, independent of GL's array layer limit.
  glBindTexture(GL_TEXTURE_2D, font_tex);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
  glTexImage2D(GL_TEXTURE_2D, 0, GL_R32F, 128, count, 0, GL_RED, GL_FLOAT, atlas);
  glActiveTexture(GL_TEXTURE0);
  glGenTextures(1, &texture);
  glBindTexture(GL_TEXTURE_2D, texture);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
  if (glGetError() != GL_NO_ERROR) {
    snprintf(error, sizeof(error), "OpenGL could not create the glyph atlas");
    return 0;
  }
  return 1;
fail:
  snprintf(error, sizeof(error), "%s", SDL_GetError());
  return 0;
}

void drawable_size(int *size) { SDL_GL_GetDrawableSize(window, &size[0], &size[1]); }

int present_text(const uint32_t *cells, int w, int h, int cell_width) {
  int x, y;
  SDL_GL_GetDrawableSize(window, &x, &y);
  if (w != cols || h != rows) {
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RG32UI, w, h, 0, GL_RG_INTEGER, GL_UNSIGNED_INT, NULL);
    cols = w; rows = h;
  }
  glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, cols, rows, GL_RG_INTEGER, GL_UNSIGNED_INT, cells);
  glViewport(0, 0, x, y);
  glUniform2i(size_location, x, y);
  glUniform3i(grid_location, cols, rows, cell_width);
  glDrawArrays(GL_TRIANGLES, 0, 3);
  SDL_GL_SwapWindow(window);
  return glGetError();
}

void finish_text(void) { glFinish(); }

// Return one event per poll. SDL keycodes for printable keys are ASCII.
// Non-printable keys map to private values shared with window.ts.
int next_event(int *data) {
  SDL_Event e;
  while (SDL_PollEvent(&e)) {
    switch (e.type) {
      case SDL_QUIT: return 1;
      case SDL_WINDOWEVENT:
        switch (e.window.event) {
          case SDL_WINDOWEVENT_CLOSE: return 1;
          case SDL_WINDOWEVENT_SIZE_CHANGED: case SDL_WINDOWEVENT_EXPOSED: return 2;
          case SDL_WINDOWEVENT_FOCUS_LOST: return 3;
        }
        break;
      case SDL_KEYDOWN: case SDL_KEYUP: {
        int key = e.key.keysym.sym;
        if (key == SDLK_ESCAPE || (key == SDLK_c && (e.key.keysym.mod & KMOD_CTRL))) return 1;
        switch (key) {
          case SDLK_UP: key = 128; break;
          case SDLK_DOWN: key = 129; break;
          case SDLK_LEFT: key = 130; break;
          case SDLK_RIGHT: key = 131; break;
          case SDLK_LSHIFT: case SDLK_RSHIFT: key = 132; break;
          case SDLK_LCTRL: case SDLK_RCTRL: key = 133; break;
          case SDLK_LALT: case SDLK_RALT: key = 134; break;
          case SDLK_F11:
            if (e.type == SDL_KEYDOWN && !e.key.repeat)
              SDL_SetWindowFullscreen(window, (SDL_GetWindowFlags(window) & SDL_WINDOW_FULLSCREEN) ? 0 : SDL_WINDOW_FULLSCREEN_DESKTOP);
            continue;
        }
        data[0] = key; data[1] = e.type == SDL_KEYDOWN; data[2] = e.key.repeat;
        return 4;
      }
      case SDL_MOUSEMOTION:
        if (e.motion.state & SDL_BUTTON_LMASK) {
          data[0] = e.motion.xrel; data[1] = e.motion.yrel; return 5;
        }
        break;
      case SDL_MOUSEWHEEL: data[0] = e.wheel.y; return 6;
      case SDL_MOUSEBUTTONDOWN: case SDL_MOUSEBUTTONUP:
        if (e.button.button == SDL_BUTTON_LEFT) {
          data[0] = e.type == SDL_MOUSEBUTTONDOWN; return 7;
        }
        break;
    }
  }
  return 0;
}
