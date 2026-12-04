/**
 * The human voice's telemetry as one flat buffer: the worklet packs it, transfers the buffer
 * (no copy, no structured clone of seven arrays) and the main thread unpacks it into views.
 *
 * Why: the worklet used to build a fresh object graph per message (seven `Float32Array.from`
 * copies, their views, the labels' strings). Four choir voices posting ~40 times a second made
 * enough garbage that the audio threads' minor GCs doubled and some ran 5-9 ms, longer than a
 * render quantum (a crackle). Now the worklet fills a buffer from a small pool and the main thread
 * hands the buffer back once a newer sample replaces it (`{ type: "teleBuf" }`).
 *
 * Layout: a Float64 head of TELE_HEAD scalars (the engine's telemetry header verbatim, then the
 * worklet's), then Float32 arrays: artic, phAreas, orAreas, pressureRms, flow, glottalArea and,
 * unless compact, glottalFlow.
 */
import type { TelemetryMessage } from "./protocol.ts";

/** Float64 slots before the arrays (192 bytes: the arrays start 4-byte aligned) */
export const TELE_HEAD = 24;
/** the engine's own header (crates/chimera-wasm/src/lib.rs), copied as is into slots 0..15 */
export const ENGINE_HEAD = 16;
const N_ARTIC = 11, N_PH = 12, N_OR = 13, N_SCOPE = 14;
const LOAD = 16, FEMALE = 17, CHILD = 18, BEAT_STEP = 19, FLAGS = 20;
const HAS_GLOTTAL_FLOW = 1;

/** what a compact sample carries instead of glottalFlow and the active gesture labels */
const NO_LABELS: string[] = Object.freeze([]) as unknown as string[];

/** Bytes a packed sample of these sizes takes. */
export function packedBytes(nArtic: number, nPh: number, nOr: number, nScope: number, compact: boolean): number {
  const floats = nArtic + 3 * (nPh + nOr) + (compact ? 1 : 2) * nScope;
  return TELE_HEAD * 8 + floats * 4;
}

/**
 * Pack the engine's telemetry block (in `mem`, a Float64 view of wasm memory, starting at index
 * `at`) into `out`, which must hold packedBytes(...) bytes. Allocates only two views of `out`.
 */
export function packHuman(mem: Float64Array, at: number, out: ArrayBuffer, load: number, female: number, child: number, beatStep: number, compact: boolean): void {
  const head = new Float64Array(out, 0, TELE_HEAD);
  for (let k = 0; k < ENGINE_HEAD; k++) head[k] = mem[at + k];
  head[LOAD] = load;
  head[FEMALE] = female;
  head[CHILD] = child;
  head[BEAT_STEP] = beatStep;
  head[FLAGS] = compact ? 0 : HAS_GLOTTAL_FLOW;
  const nArtic = head[N_ARTIC], nPh = head[N_PH], nOr = head[N_OR], nScope = head[N_SCOPE];
  // the engine block's arrays in order: artic, ph, or, pressureRms, flow, glottalArea, glottalFlow
  const n = nArtic + 3 * (nPh + nOr) + (compact ? 1 : 2) * nScope;
  const body = new Float32Array(out, TELE_HEAD * 8, n);
  const src = at + ENGINE_HEAD;
  for (let k = 0; k < n; k++) body[k] = mem[src + k];
}

/**
 * Views over a packed sample, shaped as the UI reads telemetry. The arrays are views of `buf`
 * (no copy): they are valid while `buf` is, so whoever hands `buf` back must drop this message.
 */
export function unpackTelemetry(buf: ArrayBuffer, active: string[] | null): TelemetryMessage {
  const h = new Float64Array(buf, 0, TELE_HEAD);
  const nArtic = h[N_ARTIC], nPh = h[N_PH], nOr = h[N_OR], nScope = h[N_SCOPE];
  const full = (h[FLAGS] & HAS_GLOTTAL_FLOW) !== 0;
  const all = new Float32Array(buf, TELE_HEAD * 8, nArtic + 3 * (nPh + nOr) + (full ? 2 : 1) * nScope);
  let o = 0;
  const take = (n: number) => all.subarray(o, (o += n));
  const artic = take(nArtic), phAreas = take(nPh), orAreas = take(nOr), pressureRms = take(nPh + nOr), flow = take(nPh + nOr), glottalArea = take(nScope), glottalFlow = take(full ? nScope : 0);
  return {
    type: "telemetry",
    t: {
      artic, phAreas, orAreas, phLen: h[0], orLen: h[1], pressureRms, flow, velumPort: h[2], glottalArea, glottalFlow,
      f0: h[3], voicing: h[4], pLung: h[5], outRms: h[6], noiseLevel: h[7], noiseNode: h[8], gate: h[9], clock: h[10],
      active: active ?? NO_LABELS,
    },
    load: h[LOAD],
    body: { female: h[FEMALE], child: h[CHILD] },
    nPh,
    nOr,
    beatStep: h[BEAT_STEP],
  };
}

/**
 * The worklet's buffers: one is taken per message and transferred away; the main thread gives
 * them back. Holds at most `cap`; a buffer too small for the current sizes (another body) is dropped.
 */
export class TeleBufferPool {
  private free: ArrayBuffer[] = [];
  /** buffers made (not taken from the pool): flat once the main thread hands them back */
  made = 0;
  constructor(readonly cap = 4) {}

  take(bytes: number): ArrayBuffer {
    while (this.free.length) {
      const b = this.free.pop()!;
      if (b.byteLength >= bytes) return b;
    }
    this.made++;
    return new ArrayBuffer(bytes);
  }

  give(b: ArrayBuffer): void {
    if (b.byteLength && this.free.length < this.cap) this.free.push(b);
  }

  get size(): number {
    return this.free.length;
  }
}
