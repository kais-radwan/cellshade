// Loader for the native encoder (native/encode.c): compiled on first use with the system C compiler into
// .cache/ (keyed by the source hash) and bound with bun:ffi. Returns null, and the caller keeps its JS passes, when
// there is no compiler, the build fails, or TT_NATIVE=0.
import { dlopen, FFIType } from "bun:ffi";
import { compileLibrary } from "../native";
import path from "node:path";

const SRC = path.join(import.meta.dir, "native", "encode.c");
const { ptr, i32 } = FFIType;

const SYMBOLS = {
  encode_halves: { args: [ptr, ptr, i32, i32, i32, i32, i32, i32, i32, ptr], returns: i32 },
  // pixels, shown, masks, valid, rows, cols, top, left, tolerance, output, glyph table, update records, run colours, local SGR
  encode_octants: { args: [ptr, ptr, ptr, i32, i32, i32, i32, i32, i32, ptr, ptr, ptr, ptr, i32, ptr, ptr, i32], returns: i32 },
} as const;

export type NativeEncoder = ReturnType<typeof dlopen<typeof SYMBOLS>>["symbols"];
let cached: NativeEncoder | null | undefined;
export let nativeStatus = "not loaded";

export function nativeEncoder(): NativeEncoder | null {
  if (cached !== undefined) return cached;
  cached = null;
  if (process.env.TT_NATIVE === "0") { nativeStatus = "disabled (TT_NATIVE=0)"; return null; }
  try {
    cached = dlopen(compileLibrary(SRC), SYMBOLS).symbols;
    nativeStatus = "native";
  } catch (e) {
    nativeStatus = `unavailable: ${String(e).slice(0, 200)}`;
  }
  return cached;
}
