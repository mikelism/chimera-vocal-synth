/**
 * The choir's singers: what each head on the stage shows, from its own voice's telemetry. No
 * drawing here (ChoirStage.tsx draws), so the mapping is testable without a browser.
 *
 * A voice posts its airway's state about 40 times a second while it is awake (every 6 render
 * quanta at 32 kHz) and nothing while it sleeps (src/worklet/sleep.ts), so a sample that stops
 * arriving means the voice has gone quiet. The head then keeps the tract's last real shape (the
 * mouth as the release left it) and drops the airway overlays (pressure, airflow, the folds).
 */
import type { TelemetryMessage } from "../../worklet/protocol.ts";

/** A sample older than this is a voice that has stopped posting (asleep, or telemetry off). */
export const STALE_MS = 200;
/** After the last sound, how long the stage keeps drawing while the faces settle and the light fades (s). */
export const SETTLE_S = 1.6;
/** A quiet singer's brightness, of a singing one's: the chord's voices stand out, the rest stay visible. */
export const REST_ALPHA = 0.42;
/** Lung pressure (cmH₂O, as the telemetry reports it) that reads as a full breath of support: a key at
 *  velocity 96 sings at about 8, the hardest press near 10. */
const FULL_BREATH = 10;

const clamp01 = (x: number) => (x > 0 ? (x < 1 ? x : 1) : 0);
const smooth = (a: number, b: number, x: number): number => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
/** one step of x towards target with time constant tau (s) */
const follow = (x: number, target: number, tau: number, dt: number) => (tau <= 0 ? target : x + (target - x) * (1 - Math.exp(-dt / tau)));

export interface TeleSample {
  msg: TelemetryMessage;
  /** performance.now() when it arrived (ms) */
  at: number;
}

/** What one head should show this frame, before smoothing. */
export interface SingerTarget {
  /** fresh telemetry for the airway overlays and the face's expression; null when the voice is quiet */
  tele: TelemetryMessage | null;
  /** the articulators to draw (the engine's order, ARTIC_KEYS): the latest sample's, held after the
   *  voice falls quiet; null before the voice has ever sent one (the head rests in the neutral pose) */
  artic: ArrayLike<number> | null;
  /** how much this voice is sounding, 0..1 (from its output level and gate) */
  voice: number;
  /** lung pressure as a fraction of a full breath of support, 0..1 */
  breath: number;
}

/** The voice's output level that counts as sounding (raw engine RMS, before the choir's gain). */
const RMS_ON = [0.002, 0.03] as const;

/** One head's target from its voice's latest sample at time `now` (ms, the sample's clock). */
export function singerTarget(sample: TeleSample | null, now: number): SingerTarget {
  if (!sample) return { tele: null, artic: null, voice: 0, breath: 0 };
  const t = sample.msg.t;
  const fresh = now - sample.at <= STALE_MS;
  if (!fresh) return { tele: null, artic: t.artic, voice: 0, breath: 0 };
  const level = Number.isFinite(t.outRms) ? t.outRms : 0;
  const voice = smooth(RMS_ON[0], RMS_ON[1], level) * clamp01(Number.isFinite(t.gate) ? t.gate : 0);
  const breath = Number.isFinite(t.pLung) ? clamp01(t.pLung / FULL_BREATH) : 0;
  return { tele: sample.msg, artic: t.artic, voice, breath };
}

/**
 * One head's smoothed light and breath, and whether it still needs frames. The light comes up
 * fast with the voice and fades slowly; under reduced motion it follows at once and the shoulders
 * stay still.
 */
export class SingerMotion {
  /** 0 quiet .. 1 singing: the head's brightness between REST_ALPHA and full */
  light = 0;
  /** 0..1: how far the shoulders have risen with the lungs' pressure */
  breath = 0;
  /** seconds since the voice last sent a fresh sample */
  quiet = Infinity;

  step(target: SingerTarget, dt: number, reduced: boolean): void {
    this.quiet = target.tele ? 0 : this.quiet + dt;
    const up = target.voice > this.light;
    this.light = follow(this.light, target.voice, reduced ? 0 : up ? 0.05 : 0.45, dt);
    this.breath = reduced ? 0 : follow(this.breath, target.breath, 0.3, dt);
    // the tail of a fade is invisible: end it, so the stage can stop drawing
    if (this.light < 0.01) this.light = 0;
    if (this.breath < 0.01) this.breath = 0;
  }

  /** the head's brightness, REST_ALPHA quiet to 1 singing */
  get alpha(): number {
    return REST_ALPHA + (1 - REST_ALPHA) * this.light;
  }

  /** still moving: the voice is sounding, or went quiet less than SETTLE_S ago */
  get busy(): boolean {
    return this.quiet < SETTLE_S || this.light > 0 || this.breath > 0;
  }
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * The stage: `n` singers in a row over their voice strips (the same columns and gap, so each
 * head stands over its own strip), low voices on the left. Each turns towards the middle, as a
 * choir stands round its conductor: the left half shows its faces to the right (facing 1).
 */
export function stageLayout(w: number, h: number, n: number, gap: number): { rect: Rect; facing: 1 | -1 }[] {
  const col = Math.max(1, (w - gap * (n - 1)) / n);
  return Array.from({ length: n }, (_, i) => ({
    // floored: a viewport never reaches past the canvas (its height is the stage's, rounded down)
    rect: { x: Math.round(i * (col + gap)), y: 0, w: Math.max(1, Math.floor(col)), h: Math.max(1, Math.floor(h)) },
    facing: i < n / 2 ? 1 : -1,
  }));
}
