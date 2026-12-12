// One RGBA8 texel per 8x8 tile of octant cells. Compare both halves of
// each cell *after* quantization, including the high glyph byte. A value
// other than opaque green must never be interpreted as "unchanged".
const W = 16, H = 8; // pixels in the interleaved target
export const CHANGES_FRAG = /* glsl */ `
precision highp float;
precision highp int;
uniform highp sampler2D currentFrame, lastFrame;
layout(location = 0) out vec4 result;
void main() {
  ivec2 origin = ivec2(gl_FragCoord.xy) * ivec2(${W}, ${H});
  ivec2 size = textureSize(currentFrame, 0);
  result = vec4(0., 1., 0., 1.);
  for (int y = 0; y < ${H}; y++) for (int x = 0; x < ${W}; x++) {
    ivec2 p = origin + ivec2(x, y);
    if (all(lessThan(p, size)) && texelFetch(currentFrame, p, 0) != texelFetch(lastFrame, p, 0)) {
      result = vec4(1., 0., 0., 1.);
      return;
    }
  }
}`;

export interface Region { x: number; y: number; w: number; h: number }

export type ReadPlan = readonly Region[];

interface Bounds { left: number; top: number; right: number; bottom: number }
function bounds(): Bounds { return { left: Infinity, top: Infinity, right: 0, bottom: 0 }; }
function include(b: Bounds, x: number, y: number) {
  b.left = Math.min(b.left, x);
  b.top = Math.min(b.top, y);
  b.right = Math.max(b.right, x + 1);
  b.bottom = Math.max(b.bottom, y + 1);
}

// A split needs two tiles for padding and enough empty space to justify
// another readPixels call. Ignore gaps outside the outermost changed tiles.
function largestGap(used: Uint8Array, start: number, end: number) {
  let gap = 0, cut = 0, last = start;
  for (let i = start + 1; i < end; i++) {
    if (!used[i]) continue;
    if (i - last > gap + 1) { gap = i - last - 1; cut = i; }
    last = i;
  }
  return { gap, cut };
}

const area = (r: Region) => r.w * r.h;

/** Each slot retains the plan issued with its mask until its fence signals.
 *  An empty plan reads only the mask. Null bypasses the comparison pass. */
export class ChangedTiles {
  readonly cols: number;
  readonly rows: number;
  readonly mask: Uint8Array<ArrayBuffer>;
  readonly full: Region;
  private next: ReadPlan;
  private base?: Uint8Array<ArrayBuffer>;
  private previous?: ReadPlan;
  private scratch: Uint8Array<ArrayBuffer>;
  private usedX: Uint8Array;
  private usedY: Uint8Array;
  private cooldown = 0;
  private misses = 0;

  constructor(width: number, height: number, private auto = false) {
    this.cols = Math.ceil(width / W);
    this.rows = Math.ceil(height / H);
    this.usedX = new Uint8Array(this.cols);
    this.usedY = new Uint8Array(this.rows);
    const maskBytes = this.cols * this.rows * 4;
    this.scratch = new Uint8Array(maskBytes + width * height * 4);
    this.mask = this.scratch.subarray(0, maskBytes);
    this.full = { x: 0, y: 0, w: width, h: height };
    this.next = [this.full];
    if (auto) this.cooldown = 1; // No previous target to compare on the first capture.
  }

  invalidate() {
    this.base = this.previous = undefined;
    this.next = [this.full];
    this.cooldown = this.misses = 0;
  }

  plan(): ReadPlan | null {
    if (!this.cooldown) return this.next;
    this.cooldown--;
    return null;
  }

  private padded(b: Bounds): Region {
    const x = Math.max(0, (b.left - 1) * W), y = Math.max(0, (b.top - 1) * H);
    return { x, y, w: Math.min(this.full.w, (b.right + 1) * W) - x, h: Math.min(this.full.h, (b.bottom + 1) * H) - y };
  }

  private changed(i: number) {
    return this.mask[i] !== 0 || this.mask[i + 1] !== 255 || this.mask[i + 2] !== 0 || this.mask[i + 3] !== 255;
  }

  private predict(b: Bounds): ReadPlan {
    if (!b.right) return [];
    const box = this.padded(b);
    if (this.auto) {
      const xGap = largestGap(this.usedX, b.left, b.right);
      const yGap = largestGap(this.usedY, b.top, b.bottom);
      if (Math.max(xGap.gap, yGap.gap) >= 5) {
        const splitX = yGap.gap < 5 || (xGap.gap >= 5 && xGap.gap * W * box.h > yGap.gap * H * box.w);
        const first = bounds(), second = bounds();
        for (let y = b.top; y < b.bottom; y++) {
          for (let x = b.left; x < b.right; x++) {
            if (!this.changed((y * this.cols + x) * 4)) continue;
            const beforeCut = splitX ? x < xGap.cut : y < yGap.cut;
            include(beforeCut ? first : second, x, y);
          }
        }
        const r1 = this.padded(first), r2 = this.padded(second);
        if (area(r1) + area(r2) < area(box) * 0.75) return [r1, r2];
      }
    }
    return [box];
  }

  private isFull(plan: ReadPlan) {
    return plan.length === 1 && area(plan[0]) === area(this.full);
  }

  // The mask is the PBO prefix. A partial prediction can download the
  // prefix and both tightly packed rectangles with a single driver call.
  private combined(plan: ReadPlan) {
    return this.auto && !this.isFull(plan);
  }

  check(gl: WebGL2RenderingContext, plan: ReadPlan, bytes: number) {
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.scratch, 0, this.combined(plan) ? bytes : this.mask.length);
    return this.covers(plan);
  }

  covers(plan: ReadPlan) {
    const b = bounds();
    const full = this.isFull(plan);
    let covered = full || !!this.base;
    this.usedX.fill(0);
    this.usedY.fill(0);
    for (let y = 0, i = 0; y < this.rows; y++) {
      for (let x = 0; x < this.cols; x++, i += 4) {
        if (!this.changed(i)) continue;
        include(b, x, y);
        this.usedX[x] = this.usedY[y] = 1;
        // All plans are tile aligned except at the clipped outer edges.
        if (!full && covered) {
          covered = false;
          for (const r of plan) {
            if (x * W >= r.x && y * H >= r.y && x * W < r.x + r.w && y * H < r.y + r.h) {
              covered = true;
              break;
            }
          }
        }
      }
    }
    const next = this.predict(b);
    // A second mask may already be in flight when the cooldown begins.
    // Resume only with a full probe so no partial plan spans untracked frames.
    if (!this.cooldown) {
      // Two misses can be explained by a single jump with both PBOs
      // occupied. A third consecutive miss indicates poor prediction.
      this.misses = covered ? 0 : this.misses + 1;
      if (this.auto && (this.misses >= 3 || next.reduce((n, r) => n + area(r), 0) >= area(this.full) * 0.75)) {
        this.cooldown = 32;
        this.misses = 0;
        this.next = [this.full];
      } else this.next = next;
    }
    return covered;
  }

  // Null means a full retry, with the raw frame at offset zero.
  read(gl: WebGL2RenderingContext, plan: ReadPlan | null, pixels: Uint8Array<ArrayBuffer>, alternating = false) {
    const stride = this.full.w * 4;
    const full = !plan || this.isFull(plan);
    // With page-side WASM, pixels still contains frame N-2. Bring it up
    // to N-1 by copying only the rows touched on the last read.
    if (alternating && this.base && !full) {
      if (this.previous) {
        for (const last of this.previous) {
          // One contiguous copy per band, even for a narrow region.
          const start = last.y * stride;
          pixels.set(this.base.subarray(start, start + last.h * stride), start);
        }
      } else pixels.set(this.base);
    }
    // A transferable lease can detach, so keep a separate base on that path.
    if (!alternating && (!this.base || this.previous)) this.base = this.base?.slice() ?? new Uint8Array(pixels.length);
    const dst = alternating ? pixels : this.base!;
    if (full) {
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, plan ? this.mask.length : 0, dst);
    } else {
      let offset = this.mask.length;
      for (const r of plan) {
        const row = r.w * 4;
        if (!this.combined(plan)) {
          if (row === stride) {
            gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, offset, dst, r.y * stride, row * r.h);
            continue;
          }
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, offset, this.scratch, offset, row * r.h);
        }
        for (let i = 0; i < r.h; i++, offset += row)
          dst.set(this.scratch.subarray(offset, offset + row), (r.y + i) * stride + r.x * 4);
      }
    }
    if (alternating) {
      this.previous = this.previous && plan ? plan : [this.full];
      this.base = pixels;
    } else {
      this.previous = undefined;
      pixels.set(dst);
    }
  }
}
