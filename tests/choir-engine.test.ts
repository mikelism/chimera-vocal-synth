/**
 * Choir 95's audio start, against stand-ins for Web Audio (bun has none). The engine builds four
 * AudioContexts (one per voice: each gets its own audio thread in Chrome) and loads two worklet
 * modules into each, so the start takes a while; keys pressed meanwhile must wait for it.
 */
import { beforeAll, describe, expect, mock, test } from "bun:test";
import { initEngine } from "./harness.ts";

await initEngine();
mock.module("../src/worklet/processor.ts?worker&url", () => ({ default: "processor.js" }));

const posted: unknown[][] = [];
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
class FakeContext {
  sampleRate: number;
  state = "running";
  currentTime = 0;
  destination = new FakeNode();
  audioWorklet = { addModule: () => new Promise<void>((r) => setTimeout(r, 30)) };
  constructor(o: { sampleRate: number }) {
    this.sampleRate = o.sampleRate;
    contexts++;
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
  createGain() {
    return new FakeNode();
  }
  createDynamicsCompressor() {
    return new FakeNode();
  }
  createAnalyser() {
    return new FakeNode();
  }
}
class FakeWorkletNode extends FakeNode {
  readonly index: number;
  port: { onmessage: unknown; postMessage: (m: unknown) => void };
  constructor() {
    super();
    const index = (this.index = posted.length);
    posted.push([]);
    this.port = { onmessage: null, postMessage: (m) => posted[index].push(m) };
    nodes.push(this);
  }
}

beforeAll(() => {
  Object.assign(globalThis, { AudioContext: FakeContext, AudioWorkletNode: FakeWorkletNode, URL: Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }) });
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
    // the four chimera voices (the recorders are nodes too): each got a plan to sing
    const voices = posted.filter((msgs) => msgs.some((m) => (m as { type?: string }).type === "body"));
    expect(voices.length).toBe(4);
    for (const msgs of voices) expect(msgs.some((m) => (m as { type?: string }).type === "schedule")).toBe(true);
    eng.dispose();
  });
});

describe("ChoirEngine telemetry (the singers on stage)", () => {
  type Msg = { type?: string; enabled?: boolean };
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
    const msg = { type: "telemetry", t: { outRms: 0.2 } };
    post(idx[2], msg);
    expect(eng.voiceTelemetry(2)?.msg).toBe(msg as never);
    expect(eng.voiceTelemetry(1)).toBeNull();

    // scrolled away: every voice is told to stop; the last sample stays (the singer keeps its shape),
    // and one still in flight is dropped
    eng.setTelemetry(false);
    for (const i of idx) expect(teleSwitches(posted[i])).toEqual([true, false]);
    post(idx[2], { type: "telemetry", t: { outRms: 0.01 } });
    post(idx[1], { type: "telemetry", t: { outRms: 0.01 } });
    expect(eng.voiceTelemetry(2)?.msg).toBe(msg as never);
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
