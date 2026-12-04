/**
 * Choir 95's audio start, against stand-ins for Web Audio (bun has none). The engine builds four
 * AudioContexts (one per voice: each gets its own audio thread in Chrome) and loads two worklet
 * modules into each, so the start takes a while; keys pressed meanwhile must wait for it. A
 * prewarm builds it all before the first key (suspended), and the key's start joins that build.
 */
import { beforeAll, describe, expect, mock, test } from "bun:test";
import { initEngine } from "./harness.ts";
import { packedBytes, packHuman } from "../src/worklet/telePack.ts";

await initEngine();
mock.module("../src/worklet/processor.ts?worker&url", () => ({ default: "processor.js" }));

const posted: unknown[][] = [];
/** each worklet message's transfer list, as posted (a transferred buffer is detached, as in a browser) */
const transfers: unknown[][][] = [];
const nodes: FakeWorkletNode[] = [];
class FakeParam {
  value = 0;
}
class FakeNode {
  gain = new FakeParam();
  threshold = new FakeParam();
  knee = new FakeParam();
  ratio = new FakeParam();
  attack = new FakeParam();
  release = new FakeParam();
  fftSize = 2048;
  connect<T>(n: T): T {
    return n;
  }
  disconnect() {}
  getFloatTimeDomainData(b: Float32Array) {
    b.fill(0);
  }
}
let contexts = 0;
let compressors = 0;
/** every context made, newest last */
const made: FakeContext[] = [];
/** the next addModule calls to fail (a blocked worklet) */
let failModules = 0;
class FakeContext {
  sampleRate: number;
  latencyHint: unknown;
  state = "running";
  currentTime = 0;
  destination = new FakeNode();
  /** "suspend" / "resume" / "close", in call order */
  calls: string[] = [];
  audioWorklet = {
    addModule: () => new Promise<void>((resolve, reject) => setTimeout(() => (failModules > 0 ? (failModules--, reject(new Error("worklet blocked"))) : resolve()), 30)),
  };
  constructor(o: { sampleRate: number; latencyHint?: unknown }) {
    this.sampleRate = o.sampleRate;
    this.latencyHint = o.latencyHint;
    contexts++;
    made.push(this);
  }
  suspend() {
    this.calls.push("suspend");
    this.state = "suspended";
    return Promise.resolve();
  }
  resume() {
    this.calls.push("resume");
    this.state = "running";
    return Promise.resolve();
  }
  close() {
    this.calls.push("close");
    this.state = "closed";
    return Promise.resolve();
  }
  createGain() {
    return new FakeNode();
  }
  createDynamicsCompressor() {
    compressors++;
    return new FakeNode();
  }
  createAnalyser() {
    return new FakeNode();
  }
}
class FakeWorkletNode extends FakeNode {
  readonly index: number;
  port: { onmessage: unknown; postMessage: (m: unknown, transfer?: Transferable[]) => void };
  constructor() {
    super();
    const index = (this.index = posted.length);
    posted.push([]);
    transfers.push([]);
    this.port = {
      onmessage: null,
      postMessage: (m, transfer = []) => {
        // as a real port: what is transferred is detached here
        posted[index].push(transfer.length ? structuredClone(m, { transfer }) : m);
        transfers[index].push(transfer);
      },
    };
    nodes.push(this);
  }
}

/** warm-up renders asked for (each stops at its module load: these tests have no worklet to run it) */
let offline = 0;
class FakeOfflineContext {
  audioWorklet = { addModule: () => Promise.reject(new Error("no offline worklet here")) };
  constructor() {
    offline++;
  }
}

beforeAll(() => {
  Object.assign(globalThis, { OfflineAudioContext: FakeOfflineContext, AudioContext: FakeContext, AudioWorkletNode: FakeWorkletNode, URL: Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }) });
});

describe("ChoirEngine.start", () => {
  test("a second key during the start waits for the voices, and both sing", async () => {
    const { ChoirEngine, CHOIR_SAMPLE_RATE } = await import("../src/ui/choir95/choirEngine.ts");
    const { lyricsToSyllables } = await import("../src/wasm/engine.ts");
    const eng = new ChoirEngine();
    const syl = lyricsToSyllables("ah")[0];
    // two keys in one tick, as a MIDI chord or a fast roll as the very first input
    const first = eng.start();
    const second = eng.start();
    await second;
    // the bug: the second call returned at once (ctx was set before the voices existed)
    expect(eng.ready).toBe(true);
    eng.sing([48, 55, 64, 72], syl, syl, 96);
    await first;
    expect(contexts).toBe(4);
    expect(eng.ctx?.sampleRate).toBe(CHOIR_SAMPLE_RATE);
    // the buffer that holds up under load (not "interactive", never "balanced"), and no limiter
    // (it never acted at the lanes' level and its lookahead delayed every voice)
    const { CHOIR_LATENCY_HINT } = await import("../src/ui/choir95/choirEngine.ts");
    expect(CHOIR_LATENCY_HINT).toBe(0.02);
    for (const c of made.slice(-4)) expect(c.latencyHint).toBe(CHOIR_LATENCY_HINT);
    expect(compressors).toBe(0);
    // the four chimera voices (the recorders are nodes too): each got a plan to sing
    const voices = posted.filter((msgs) => msgs.some((m) => (m as { type?: string }).type === "body"));
    expect(voices.length).toBe(4);
    for (const msgs of voices) expect(msgs.some((m) => (m as { type?: string }).type === "schedule")).toBe(true);
    eng.dispose();
  });
});

/** a voice's packed telemetry message, as the worklet posts it (src/worklet/telePack.ts) */
function packed(outRms: number): { type: "tpack"; buf: ArrayBuffer; active: null } {
  const [nArtic, nPh, nOr, nScope] = [17, 4, 6, 8];
  const block = new Float64Array(16 + nArtic + 3 * (nPh + nOr) + 2 * nScope);
  block.set([0, 0, 0, 0, 0, 0, outRms, 0, 0, 1, 0, nArtic, nPh, nOr, nScope, 0]);
  for (let k = 16; k < block.length; k++) block[k] = k / 100;
  const buf = new ArrayBuffer(packedBytes(nArtic, nPh, nOr, nScope, true));
  packHuman(block, 0, buf, 0.1, 0, 0, -1, true);
  return { type: "tpack", buf, active: null };
}

describe("ChoirEngine telemetry (the singers on stage)", () => {
  type Msg = { type?: string; enabled?: boolean; every?: number; compact?: boolean; buffer?: ArrayBuffer };
  const teleSwitches = (msgs: unknown[]) => (msgs as Msg[]).filter((m) => m.type === "telemetry").map((m) => m.enabled);

  test("off unless asked; asked before the start, the voices are built sending it; each voice's latest is kept apart", async () => {
    const { ChoirEngine } = await import("../src/ui/choir95/choirEngine.ts");
    const quiet = new ChoirEngine();
    const before = posted.length;
    await quiet.start();
    // nobody watching: no voice is asked for telemetry (it costs the audio thread)
    const quietVoices = posted.slice(before).filter((msgs) => (msgs as Msg[]).some((m) => m.type === "body"));
    expect(quietVoices.length).toBe(4);
    for (const msgs of quietVoices) expect(teleSwitches(msgs)).toEqual([false]);
    quiet.dispose();

    const eng = new ChoirEngine();
    eng.setTelemetry(true); // the stage mounts before the first key
    const from = posted.length;
    await eng.start();
    const idx = posted.map((_, i) => i).filter((i) => i >= from && (posted[i] as Msg[]).some((m) => m.type === "body"));
    expect(idx.length).toBe(4);
    for (const i of idx) expect(teleSwitches(posted[i])).toEqual([true]);
    expect(eng.voiceTelemetry(0)).toBeNull();

    // the alto's worklet posts its airway's state (its node is the one the alto's messages went to)
    const nodeOf = (i: number) => nodes.find((n) => n.index === i)!;
    const post = (i: number, data: unknown) => (nodeOf(i).port.onmessage as (e: { data: unknown }) => void)({ data });
    post(idx[2], packed(0.2));
    expect(eng.voiceTelemetry(2)?.msg.t.outRms).toBe(0.2);
    expect(eng.voiceTelemetry(1)).toBeNull();
    const held = eng.voiceTelemetry(2)!.msg;

    // scrolled away: every voice is told to stop; the last sample stays (the singer keeps its shape),
    // and one still in flight is dropped (its buffer straight back to the worklet)
    eng.setTelemetry(false);
    for (const i of idx) expect(teleSwitches(posted[i])).toEqual([true, false]);
    post(idx[2], packed(0.01));
    post(idx[1], packed(0.01));
    expect(eng.voiceTelemetry(2)?.msg).toBe(held);
    expect(eng.voiceTelemetry(2)?.msg.t.artic.length).toBe(17);
    expect(eng.voiceTelemetry(1)).toBeNull();

    // back on screen: the voices that exist are asked again
    eng.setTelemetry(true);
    for (const i of idx) expect(teleSwitches(posted[i])).toEqual([true, false, true]);
    eng.dispose();
    expect(eng.voiceTelemetry(2)).toBeNull();
  });

  test("asked after the start, the running voices start sending", async () => {
    const { ChoirEngine } = await import("../src/ui/choir95/choirEngine.ts");
    const eng = new ChoirEngine();
    const from = posted.length;
    await eng.start();
    const idx = posted.map((_, i) => i).filter((i) => i >= from && (posted[i] as Msg[]).some((m) => m.type === "body"));
    expect(idx.length).toBe(4);
    eng.setTelemetry(true);
    for (const i of idx) expect(teleSwitches(posted[i])).toEqual([false, true]);
    eng.dispose();
  });
});

describe("ChoirEngine telemetry buffers", () => {
  type Msg = { type?: string; enabled?: boolean; every?: number; compact?: boolean; buffer?: ArrayBuffer };

  test("compact, every 10 quanta; a replaced sample's buffer goes back, the held one is never detached", async () => {
    const { ChoirEngine, CHOIR_TELE_EVERY } = await import("../src/ui/choir95/choirEngine.ts");
    expect(CHOIR_TELE_EVERY).toBe(10);
    const eng = new ChoirEngine();
    eng.setTelemetry(true);
    const from = posted.length;
    await eng.start();
    const i = posted.findIndex((msgs, k) => k >= from && (msgs as Msg[]).some((m) => m.type === "body"));
    const ask = (posted[i] as Msg[]).find((m) => m.type === "telemetry")!;
    expect(ask).toEqual({ type: "telemetry", enabled: true, every: 10, compact: true });
    const node = nodes.find((n) => n.index === i)!;
    const post = (data: unknown) => (node.port.onmessage as (e: { data: unknown }) => void)({ data });
    const backs = () => (posted[i] as Msg[]).filter((m) => m.type === "teleBuf");

    const a = packed(0.2), b = packed(0.3), c = packed(0.4);
    post(a);
    // the first sample replaces nothing: nothing goes back, and it is readable
    expect(backs().length).toBe(0);
    expect(a.buf.byteLength).toBeGreaterThan(0);
    expect(eng.voiceTelemetry(0)?.msg.t.outRms).toBe(0.2);
    post(b);
    // b replaced a: a's buffer goes back (transferred: detached here), b's stays whole
    expect(backs().length).toBe(1);
    expect(a.buf.byteLength).toBe(0);
    expect(transfers[i].at(-1)?.length).toBe(1);
    expect(backs()[0].buffer!.byteLength).toBeGreaterThan(0);
    expect(b.buf.byteLength).toBeGreaterThan(0);
    const msg = eng.voiceTelemetry(0)!.msg;
    expect(msg.t.outRms).toBe(0.3);
    expect(msg.t.artic.length).toBe(17);
    expect(msg.t.glottalArea.length).toBe(8);
    expect(msg.t.glottalFlow.length).toBe(0);
    // telemetry off: the latest sample is held (the singer keeps its last shape) and stays whole;
    // the sample that came after goes straight back
    eng.setTelemetry(false);
    post(c);
    expect(backs().length).toBe(2);
    expect(c.buf.byteLength).toBe(0);
    expect(b.buf.byteLength).toBeGreaterThan(0);
    expect(eng.voiceTelemetry(0)?.msg.t.artic[0]).toBeCloseTo(0.16, 6);
    eng.dispose();
  });
});

describe("ChoirEngine.prewarm", () => {
  test("builds the contexts suspended before any key; the key's start joins the build and resumes them inside its gesture", async () => {
    const { ChoirEngine } = await import("../src/ui/choir95/choirEngine.ts");
    const eng = new ChoirEngine();
    const before = made.length;
    eng.prewarm();
    const ctxs = made.slice(before);
    expect(ctxs.length).toBe(4);
    for (const c of ctxs) expect(c.calls).toEqual(["suspend"]);
    expect(eng.ready).toBe(false);
    // a second prewarm, and the key, while the modules load: no second build
    eng.prewarm();
    const warmups = offline;
    const started = eng.start();
    // resumed synchronously, from the key's own gesture (iOS refuses a resume after an await)
    for (const c of ctxs) expect(c.calls).toEqual(["suspend", "resume"]);
    await started;
    expect(made.length).toBe(before + 4);
    expect(eng.ready).toBe(true);
    for (const c of ctxs) expect(c.state).toBe("running");
    // the key sings now: no warm-up render competes with its first notes
    await new Promise((r) => setTimeout(r, 20));
    expect(offline).toBe(warmups);
    eng.dispose();
  });

  test("a finished prewarm leaves the voices built and quiet until the key", async () => {
    const { ChoirEngine } = await import("../src/ui/choir95/choirEngine.ts");
    const eng = new ChoirEngine();
    const before = made.length;
    const warmups = offline;
    eng.prewarm();
    await new Promise((r) => setTimeout(r, 120));
    expect(eng.ready).toBe(true);
    // built but not sounding: the scope does not show the voices as live yet
    expect(eng.live).toBe(false);
    // and the airway is compiled by one unheard render, off the audio threads
    expect(offline).toBe(warmups + 1);
    const ctxs = made.slice(before);
    for (const c of ctxs) expect(c.state).toBe("suspended");
    await eng.start();
    expect(eng.live).toBe(true);
    expect(made.length).toBe(before + 4);
    for (const c of ctxs) expect(c.state).toBe("running");
    eng.dispose();
  });

  test("disposed while the prewarm loads its modules: every context is closed and no voice is built", async () => {
    const { ChoirEngine } = await import("../src/ui/choir95/choirEngine.ts");
    const eng = new ChoirEngine();
    const before = made.length, nodesBefore = nodes.length;
    eng.prewarm();
    eng.dispose();
    const ctxs = made.slice(before);
    // closed at once, not when the modules arrive
    for (const c of ctxs) expect(c.state).toBe("closed");
    await new Promise((r) => setTimeout(r, 120));
    expect(nodes.length).toBe(nodesBefore);
    expect(eng.ready).toBe(false);
    expect(eng.ctx).toBeNull();
    await eng.start();
    expect(made.length).toBe(before + 4);
  });

  test("a prewarm whose worklet failed leaves nothing behind: the key builds again, and its own failure is reported", async () => {
    const { ChoirEngine } = await import("../src/ui/choir95/choirEngine.ts");
    const eng = new ChoirEngine();
    const before = made.length;
    failModules = 1;
    eng.prewarm();
    await new Promise((r) => setTimeout(r, 120));
    expect(eng.ready).toBe(false);
    expect(eng.ctx).toBeNull();
    for (const c of made.slice(before)) expect(c.state).toBe("closed");
    // a key: a fresh build, not a resume of the empty contexts
    await eng.start();
    expect(made.length).toBe(before + 8);
    expect(eng.ready).toBe(true);
    expect(eng.error).toBeNull();
    eng.dispose();

    // the key's own build failing: the key sees the error, and the next key retries
    const again = new ChoirEngine();
    failModules = 1;
    await expect(again.start()).rejects.toThrow("worklet blocked");
    expect(again.error).toBe("worklet blocked");
    await again.start();
    expect(again.ready).toBe(true);
    expect(again.error).toBeNull();
    again.dispose();
  });
});
