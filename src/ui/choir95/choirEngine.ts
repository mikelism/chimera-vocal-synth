/**
 * Four Chimera airways, one AudioWorklet each, mixed in the page. The engine is one voice;
 * a chord is several copies (bass, tenor, alto, soprano) planned with the same calls Sing mode
 * uses (`planNoteOn` / `planMelisma` / `planNoteOff`). Audio starts only when `start()` runs, from
 * a gesture.
 *
 * Real-time budget (the crackle): one airway costs about a quarter of a core at 48 kHz, silent or
 * not, and all four share one audio thread. Disconnecting a voice did not stop it (Chrome keeps
 * pulling an AudioWorkletNode with no connected outputs), so after the first key four simulations
 * ran for good: ~96% of a render quantum on a fast desktop, underruns 20-30% of the time in
 * headless Chrome. Now (1) a voice the chord does not use sleeps once its release is quiet
 * (`idle`, src/worklet/sleep.ts) and (2) the choir runs at 32 kHz, where the airway simulates at
 * 64 kHz instead of 96 kHz (14% of a core per voice instead of 24%). The engine is tested to sound
 * the same at 32 kHz (`the_voice_holds`); the browser resamples to the device.
 *
 * Headroom: each context asks for a 20 ms output buffer (CHOIR_LATENCY_HINT), not "interactive"
 * (~10 ms): the 32 kHz → device resampling makes the render thread's deadlines bursty, and with
 * four contexts under load "interactive" underran 66-86 times a minute-long run where 20 ms did 4
 * ("balanced" was worse than both: 489). Most of the extra 10 ms is paid back by dropping the
 * per-lane DynamicsCompressor, whose lookahead (~6 ms) delayed every voice and which never acted
 * (a lane peaks at -17.6 dBFS: the engine limits a voice to 0.75, times VOICE_GAIN).
 *
 * The first key: the four contexts, their worklet modules and the voices are built by `prewarm()`
 * on the page's first pointer or key gesture (suspended until a key sings), so the first chord
 * does not wait for eight module loads; `start()` joins a build in flight.
 */
import workletUrl from "../../worklet/processor.ts?worker&url";
import { chimeraModule } from "../../wasm/chimera.ts";
import { preferPlaybackSession } from "../../audio/session.ts";
import { EXHALE_LABEL, planMelisma, planNoteOff, planNoteOn } from "../../wasm/engine.ts";
import type { BodyMix, Gesture, Syllable } from "../../wasm/types.ts";
import type { PackedTelemetryMessage, ToWorklet } from "../../worklet/protocol.ts";
import { unpackTelemetry } from "../../worklet/telePack.ts";
import type { TeleSample } from "./singers.ts";
import { AH } from "./chords.ts";

const BODIES: BodyMix[] = [
  { female: 0, child: 0 },
  { female: 0.28, child: 0 },
  { female: 1, child: 0 },
  { female: 0.15, child: 0.9 },
];

const VIBRATO = 22;
/** The choir's context rate: see the header. Below ~30 kHz the airway's oversampling steps up to 3x and costs more again. */
export const CHOIR_SAMPLE_RATE = 32000;
/** Each context's output buffer (s): see the header. Not "balanced" (it underran most). */
export const CHOIR_LATENCY_HINT = 0.02;
/**
 * The voices' telemetry cadence: every 10 render quanta (25 a second at 32 kHz; the stage draws at
 * most 30), compact (the singers read neither glottalFlow nor the gestures' labels).
 */
export const CHOIR_TELE_EVERY = 10;
/** After a release, how long before the voice is told it may sleep (it still waits to be quiet). */
const IDLE_AFTER_MS = 400;
const LEAD = 0.006;
/** the unheard note prewarm() sings to compile the airway (s of audio, rendered faster than real time) */
const WARM_SECONDS = 1.5;
/** how long the warm-up waits for its processor to take the note's plan */
const WARM_WAIT_MS = 3000;

const breathFor = (velocity: number) => 0.62 + 0.4 * Math.min(1, Math.max(0, velocity / 96)) + 0.12 * Math.max(0, (velocity - 96) / 31);

const REC_SOURCE = `
class ChoirRec extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(2048);
    this.n = 0;
    this.on = false;
    this.port.onmessage = (e) => {
      if (e.data === "flush") {
        // stop in the same message: a quantum between "flush" and "off" was left in the buffer
        // and opened the next take
        this.on = false;
        if (this.n) {
          const out = this.buf.slice(0, this.n);
          this.n = 0;
          this.port.postMessage(out, [out.buffer]);
        }
        this.port.postMessage("flushed");
        return;
      }
      this.on = e.data === "on";
      if (this.on) this.n = 0;
    };
  }
  process(inputs, outputs) {
    const ch = inputs[0] && inputs[0][0];
    const out = outputs[0] && outputs[0][0];
    if (out) out.fill(0);
    if (!ch || !this.on) return true;
    let i = 0;
    while (i < ch.length) {
      const take = Math.min(ch.length - i, this.buf.length - this.n);
      this.buf.set(ch.subarray(i, i + take), this.n);
      this.n += take;
      i += take;
      if (this.n === this.buf.length) {
        const ready = this.buf;
        this.buf = new Float32Array(2048);
        this.n = 0;
        this.port.postMessage(ready, [ready.buffer]);
      }
    }
    return true;
  }
}
registerProcessor("choir-rec", ChoirRec);
`;

interface Sounding {
  tag: number;
  midi: number;
  syl: Syllable;
}

class ChoirVoice {
  private nextTag = 2;
  private active: Sounding | null = null;
  private exhaleTag: number | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly node: AudioWorkletNode,
    readonly body: BodyMix,
    telemetry: boolean,
  ) {
    this.telemetry(telemetry);
    this.send({ type: "body", body });
    // nothing sounds yet: sleep from the start (a voice the first chord leaves out costs nothing)
    this.send({ type: "idle", on: true });
  }

  private send(message: ToWorklet): void {
    this.node.port.postMessage(message);
  }

  /** the airway's state for the singers on screen (25 a second while awake; none while asleep) */
  telemetry(on: boolean): void {
    this.send({ type: "telemetry", enabled: on, every: CHOIR_TELE_EVERY, compact: true });
  }

  private clearIdle(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /**
   * Let the simulation sleep once the release has finished. The node stays connected: plugging
   * and unplugging it was what was meant to save CPU, and could click if the tail still sounded.
   */
  private armIdle(): void {
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.active) this.send({ type: "idle", on: true });
    }, IDLE_AFTER_MS);
  }

  private dropExhale(): void {
    if (this.exhaleTag === null) return;
    this.send({ type: "release", tag: this.exhaleTag + 1 });
    this.exhaleTag = null;
  }

  private schedule(gestures: Gesture[], id: number): void {
    this.send({ type: "schedule", gestures, segments: [], end: 0, id, replace: false, lead: LEAD });
  }

  attack(syl: Syllable, parent: Syllable, midi: number, velocity: number): void {
    this.clearIdle();
    // awake before the plan arrives (a schedule wakes it too; this says so explicitly)
    this.send({ type: "idle", on: false });
    if (syl.melisma && this.active) {
      this.glide(midi);
      return;
    }
    const sung = syl.melisma ? { ...parent, onset: [] } : syl;
    this.dropExhale();
    const from = this.active;
    if (from) {
      this.send({ type: "release", tag: from.tag });
      this.send({ type: "release", tag: from.tag + 1 });
    }
    const tag = this.nextTag;
    this.nextTag += 2;
    const breath = breathFor(velocity);
    const gestures = planNoteOn(sung, midi, {
      body: this.body,
      vibrato: VIBRATO,
      tag,
      legatoFrom: from ? { syl: from.syl, midi: from.midi } : undefined,
    }).map((g) => (g.targets.breath !== undefined ? { ...g, targets: { ...g.targets, breath: (g.targets.breath ?? 0) * breath } } : g));
    this.schedule(gestures, tag);
    this.active = { tag, midi, syl: sung };
  }

  private glide(midi: number): void {
    const s = this.active;
    if (!s) return;
    this.send({ type: "release", tag: s.tag + 1 });
    this.schedule(planMelisma(midi, { vibrato: VIBRATO, tag: s.tag }), s.tag + 1);
    s.midi = midi;
  }

  /** `skipCoda`: the next syllable is a melisma, so the vowel ends without a release consonant. */
  release(skipCoda: boolean): void {
    const s = this.active;
    if (!s) {
      this.armIdle();
      return;
    }
    this.send({ type: "release", tag: s.tag });
    this.send({ type: "release", tag: s.tag + 1 });
    this.active = null;
    if (!skipCoda) {
      const gestures = planNoteOff(s.syl, s.midi, this.body);
      if (gestures.length) {
        const tag = this.nextTag;
        this.nextTag += 2;
        this.schedule(
          gestures.map((g) => ({ ...g, tag: g.label === EXHALE_LABEL ? tag + 1 : tag })),
          tag,
        );
        this.exhaleTag = tag;
      }
    }
    this.armIdle();
  }

  /** This voice is not in the chord. Finish anything it was singing. */
  omit(): void {
    if (this.active) this.release(false);
    else this.armIdle();
  }

  dispose(): void {
    this.clearIdle();
    this.node.port.onmessage = null;
    this.node.disconnect();
  }
}

export interface RecordedAudio {
  pcm: Float32Array;
  sampleRate: number;
}

/**
 * One voice's own AudioContext: Chrome renders each context on its own real-time thread, so the
 * four airways run in parallel instead of queueing in one 2.7 ms render quantum. (Firefox runs
 * contexts of one rate on one thread: no worse than a shared context.) Each lane has its own
 * recorder; the main thread sums the takes. Each voice has an analyser for the display. No limiter:
 * a lane peaks near 0.132 (-17.6 dBFS), and the -3 dB one it had never acted, only delayed.
 */
interface Lane {
  ctx: AudioContext;
  rec: AudioWorkletNode;
  chunks: Float32Array[];
  peaks: number[];
  recorded: number;
  flushed: (() => void) | null;
}

/** Per-voice level into the destination. Four voices peak near 4 × 0.75 × 0.176 ≈ 0.53 (-5.5 dBFS). */
const VOICE_GAIN = 0.176;

export class ChoirEngine {
  /** The first voice's context: the clock for recording and playback timing. */
  ctx: AudioContext | null = null;
  error: string | null = null;
  /** Fired on the main thread when a take hits the length cap. */
  onLimit: (() => void) | null = null;
  readonly maxSeconds = 60;

  private lanes: Lane[] = [];
  private voices: ChoirVoice[] = [];
  private starting: Promise<void> | null = null;
  /** every context made, including during a build (start() resumes them from its gesture) */
  private contexts: AudioContext[] = [];
  /** a key has asked for sound (a prewarm's contexts stay suspended until then) */
  private wantRunning = false;
  private disposed = false;
  private accepting = false;
  private limited = false;
  private sampleRate = CHOIR_SAMPLE_RATE;
  private analysers: AnalyserNode[] = [];
  private levelTmp = new Float32Array(512);
  /** does anything show the voices' airways (the singers on screen)? Off by default: it costs the audio thread a copy every 10 quanta */
  private teleWanted = false;
  private tele: (TeleSample | null)[] = BODIES.map(() => null);
  /** the buffer under each voice's latest sample (src/worklet/telePack.ts) */
  private teleBufs: (ArrayBuffer | null)[] = BODIES.map(() => null);

  /** the voices' bodies, bass to soprano (each singer on screen is drawn for its own) */
  static readonly bodies: readonly BodyMix[] = BODIES;

  /** the rate the voices run at (the context may refuse 32 kHz); the airway's node counts follow it */
  get voiceRate(): number {
    return this.sampleRate;
  }

  get ready(): boolean {
    return !!this.ctx && this.voices.length === BODIES.length;
  }

  /** Is any analyser there to read (audio has started: a prewarm's suspended voices are not live)? */
  get live(): boolean {
    return this.wantRunning && this.lanes.length > 0;
  }

  /**
   * Build the audio before the first key: the four contexts (suspended), their worklet modules and
   * the voices. Call it from a gesture that is not a key (a pointer, a key that plays nothing):
   * contexts made outside a gesture warn, and a context made in one starts running. A failure here
   * is quiet: the key's `start()` builds again and reports it.
   */
  prewarm(): void {
    if (this.disposed || this.ctx || this.starting) return;
    // the session before any context exists: iOS may keep the one a context first ran in
    preferPlaybackSession();
    this.starting = this.build();
    void this.starting.then(
      () => {
        this.built();
        // a key that joined the build sings now: a warm-up render then would compete with it
        if (!this.wantRunning) void this.warm().catch(() => {});
      },
      () => this.built(),
    );
  }

  /**
   * Sing one note, unheard, through the voice's real worklet in an OfflineAudioContext (its own
   * thread, faster than real time). The first notes on cold voices underran (9 of 12 fresh
   * starts): V8 compiles wasm lazily and tiers the hot functions up only after they have run a
   * while, so the first second of the airway ran on baseline code. The compiled module is shared
   * with the live voices (one WebAssembly.Module), so what this note compiles and tiers up, they
   * get; it also warms the main thread's planner. It holds nothing up: a key pressed meanwhile
   * sings at once, and a browser without OfflineAudioContext worklets just skips it.
   */
  private async warm(): Promise<void> {
    if (typeof OfflineAudioContext !== "function" || this.disposed) return;
    const off = new OfflineAudioContext({ numberOfChannels: 1, length: Math.round(WARM_SECONDS * CHOIR_SAMPLE_RATE), sampleRate: CHOIR_SAMPLE_RATE });
    await off.audioWorklet.addModule(workletUrl);
    if (this.disposed) return;
    const node = new AudioWorkletNode(off, "chimera", { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2], processorOptions: { module: chimeraModule() } });
    node.connect(off.destination);
    // the processor says "ready" once made and once per body: the third "ready" (after the last
    // body below) means the note's plan has arrived, so the render sings it from the start
    // (a processor that failed to start says nothing: give up after WARM_WAIT_MS rather than wait for good)
    let readies = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const planned = new Promise<boolean>((resolve) => {
      node.port.onmessage = (e: MessageEvent<{ type?: string }>) => {
        if (e.data?.type === "ready" && ++readies === 3) resolve(true);
        else if (e.data?.type === "error") resolve(false);
      };
      node.onprocessorerror = () => resolve(false);
      timer = setTimeout(() => resolve(false), WARM_WAIT_MS);
    });
    const voice = new ChoirVoice(node, BODIES[2], false);
    voice.attack(AH, AH, 64, 96);
    node.port.postMessage({ type: "body", body: BODIES[2] } satisfies ToWorklet);
    const ok = await planned;
    clearTimeout(timer);
    if (ok && !this.disposed && !this.wantRunning) await off.startRendering();
    voice.dispose();
  }

  private built(): void {
    this.starting = null;
  }

  async start(): Promise<void> {
    if (this.disposed) return;
    this.wantRunning = true;
    preferPlaybackSession();
    // a key during the build (a prewarm's, or another key's) waits for it: a chord sung before the
    // voices existed went to no voices (two keys at once as the first input stayed silent)
    if (!this.starting && !this.ctx) {
      this.starting = this.build();
      void this.starting.then(
        () => this.built(),
        () => this.built(),
      );
    }
    // every context, from this gesture: iOS refuses a resume that comes after an await
    const resumed = Promise.all(this.contexts.map((c) => c.resume().catch(() => {})));
    if (this.starting) await this.starting;
    await resumed;
    // a second chance where the first was refused (the result is what callers see)
    await Promise.all(this.lanes.map((l) => l.ctx.resume()));
  }

  /** a context, asking for the choir's buffer; "interactive" where a browser refuses a number */
  private static context(): AudioContext {
    try {
      return new AudioContext({ latencyHint: CHOIR_LATENCY_HINT, sampleRate: CHOIR_SAMPLE_RATE });
    } catch {
      return new AudioContext({ latencyHint: "interactive", sampleRate: CHOIR_SAMPLE_RATE });
    }
  }

  private async build(): Promise<void> {
    this.error = null;
    // All contexts are made synchronously, inside the gesture (iOS refuses a later start). Made by a
    // prewarm they are suspended at once, until a key's start() resumes them in its own gesture.
    // A browser that caps the number of contexts gets the remaining voices in the last one made.
    const ctxs: AudioContext[] = [];
    for (let i = 0; i < BODIES.length; i++) {
      try {
        ctxs.push(ChoirEngine.context());
      } catch (err) {
        if (!ctxs.length) {
          this.error = err instanceof Error ? err.message : String(err);
          throw err;
        }
        break;
      }
    }
    if (!this.wantRunning) for (const c of ctxs) void c.suspend().catch(() => {});
    this.contexts = ctxs;
    this.ctx = ctxs[0];
    this.sampleRate = ctxs[0].sampleRate;
    const forget = () => {
      for (const c of ctxs) void c.close().catch(() => {});
      if (this.contexts === ctxs) this.contexts = [];
      if (this.ctx === ctxs[0]) this.ctx = null;
    };
    const recUrl = URL.createObjectURL(new Blob([REC_SOURCE], { type: "text/javascript" }));
    try {
      await Promise.all(ctxs.map(async (c) => {
        await c.audioWorklet.addModule(workletUrl);
        await c.audioWorklet.addModule(recUrl);
      }));
    } catch (err) {
      // without its worklets a context is empty: forget it, so the next start builds again
      forget();
      if (!this.disposed) this.error = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      URL.revokeObjectURL(recUrl);
    }
    if (this.disposed) {
      forget();
      return;
    }

    const lanes = ctxs.map((ctx) => {
      const rec = new AudioWorkletNode(ctx, "choir-rec", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit" });
      const mute = ctx.createGain();
      mute.gain.value = 0;
      rec.connect(mute).connect(ctx.destination);
      const lane: Lane = { ctx, rec, chunks: [], peaks: [], recorded: 0, flushed: null };
      rec.port.onmessage = (e: MessageEvent<Float32Array | string>) => {
        if (e.data === "flushed") lane.flushed?.();
        else if (e.data instanceof Float32Array) this.push(lane, e.data);
      };
      this.lanes.push(lane);
      return lane;
    });

    const module = chimeraModule();
    this.voices = BODIES.map((body, i) => {
      const { ctx, rec } = lanes[Math.min(i, lanes.length - 1)];
      const node = new AudioWorkletNode(ctx, "chimera", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: { module },
      });
      node.port.onmessage = (e: MessageEvent<{ type?: string; message?: string }>) => {
        if (e.data?.type === "tpack") this.receiveTelemetry(i, node, e.data as PackedTelemetryMessage);
        else if (e.data?.type === "error") this.error = e.data.message ?? "voice stopped";
      };
      const gain = ctx.createGain();
      gain.gain.value = VOICE_GAIN;
      node.connect(gain).connect(ctx.destination);
      gain.connect(rec);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      gain.connect(analyser);
      this.analysers[i] = analyser;
      return new ChoirVoice(node, body, this.teleWanted);
    });
  }

  /**
   * Voice `i`'s packed telemetry: kept as its latest sample, and the buffer of the sample it
   * replaces goes back to the worklet's pool. Only a replaced buffer goes back: the stage keeps
   * reading the latest one (a quiet singer holds its last shape), and a transferred buffer is
   * empty on this side. One still in flight when telemetry was switched off is dropped.
   */
  private receiveTelemetry(i: number, node: AudioWorkletNode, m: PackedTelemetryMessage): void {
    if (this.disposed) return;
    let back: ArrayBuffer | null = m.buf;
    if (this.teleWanted) {
      back = this.teleBufs[i];
      this.tele[i] = { msg: unpackTelemetry(m.buf, m.active), at: performance.now() };
      this.teleBufs[i] = m.buf;
    }
    if (back) {
      const message: ToWorklet = { type: "teleBuf", buffer: back };
      node.port.postMessage(message, [back]);
    }
  }

  /**
   * Ask the voices for their airways' state (the singers are on screen) or stop (scrolled away,
   * the tab hidden). Remembered for voices not built yet. Switching off keeps each voice's last
   * sample (it goes stale): a singer keeps the shape its voice last had.
   */
  setTelemetry(on: boolean): void {
    if (on === this.teleWanted) return;
    this.teleWanted = on;
    for (const voice of this.voices) voice.telemetry(on);
  }

  /** Voice `i`'s latest telemetry (bass 0 … soprano 3) and when it came; null before any. */
  voiceTelemetry(i: number): TeleSample | null {
    return this.tele[i] ?? null;
  }

  sing(notes: readonly (number | null)[], syl: Syllable, parent: Syllable, velocity: number): void {
    this.voices.forEach((voice, i) => {
      const midi = notes[i];
      if (midi == null) voice.omit();
      else voice.attack(syl, parent, midi, velocity);
    });
  }

  releaseAll(skipCoda = false): void {
    for (const voice of this.voices) voice.release(skipCoda);
  }

  /** Voice `i`'s waveform now (bass 0 … soprano 3) into `out`; false before audio starts. */
  voiceWave(i: number, out: Float32Array<ArrayBuffer>): boolean {
    const a = this.analysers[i];
    if (!a) return false;
    a.getFloatTimeDomainData(out);
    return true;
  }

  /** Voice `i`'s RMS level now, about 0..0.15 (its gain is 0.176). */
  voiceLevel(i: number): number {
    const a = this.analysers[i];
    if (!a) return 0;
    const b = this.levelTmp;
    a.getFloatTimeDomainData(b);
    let sum = 0;
    for (let k = 0; k < b.length; k++) sum += b[k] * b[k];
    return Math.sqrt(sum / b.length);
  }

  /** One peak (0..1) per captured block of the mix so far, for the recorder's display. */
  get peaks(): number[] {
    const n = Math.max(0, ...this.lanes.map((l) => l.peaks.length));
    const out = new Array<number>(n).fill(0);
    for (const l of this.lanes) for (let i = 0; i < l.peaks.length; i++) out[i] += l.peaks[i];
    return out;
  }

  beginRecord(): void {
    this.limited = false;
    this.accepting = true;
    for (const l of this.lanes) {
      l.chunks = [];
      l.peaks = [];
      l.recorded = 0;
    }
    // one task: each recorder starts at its next quantum, so the voices line up within ~4 ms
    for (const l of this.lanes) l.rec.port.postMessage("on");
  }

  capturedSeconds(): number {
    const n = Math.max(0, ...this.lanes.map((l) => l.recorded));
    return this.sampleRate ? n / this.sampleRate : 0;
  }

  private push(lane: Lane, chunk: Float32Array): void {
    if (!this.accepting) return;
    const room = this.sampleRate * this.maxSeconds - lane.recorded;
    if (room <= 0) {
      if (!this.limited) {
        this.limited = true;
        for (const l of this.lanes) l.rec.port.postMessage("off");
        this.onLimit?.();
      }
      return;
    }
    const copy = chunk.length > room ? chunk.slice(0, room) : chunk;
    lane.chunks.push(copy);
    lane.recorded += copy.length;
    let peak = 0;
    for (let i = 0; i < copy.length; i++) peak = Math.max(peak, Math.abs(copy[i]));
    lane.peaks.push(peak);
  }

  async endRecord(): Promise<RecordedAudio> {
    await Promise.all(
      this.lanes.map(
        (l) =>
          new Promise<void>((resolve) => {
            l.flushed = () => {
              l.flushed = null;
              resolve();
            };
            l.rec.port.postMessage("flush");
            l.rec.port.postMessage("off");
          }),
      ),
    );
    this.accepting = false;
    const pcm = new Float32Array(Math.max(0, ...this.lanes.map((l) => l.recorded)));
    for (const l of this.lanes) {
      let o = 0;
      for (const chunk of l.chunks) {
        for (let i = 0; i < chunk.length; i++) pcm[o + i] += chunk[i];
        o += chunk.length;
      }
      l.chunks = [];
    }
    return { pcm, sampleRate: this.sampleRate };
  }

  dispose(): void {
    this.disposed = true;
    this.accepting = false;
    for (const l of this.lanes) l.flushed?.();
    for (const voice of this.voices) voice.dispose();
    this.voices = [];
    // a build still loading its modules has contexts but no lanes yet: close those too
    for (const c of new Set([...this.contexts, ...this.lanes.map((l) => l.ctx)])) void c.close().catch(() => {});
    this.contexts = [];
    this.lanes = [];
    this.analysers = [];
    this.tele.fill(null);
    this.teleBufs.fill(null);
    this.ctx = null;
  }
}
