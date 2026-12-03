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
