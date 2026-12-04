/**
 * The worklet's telemetry as one pooled, transferred buffer (src/worklet/telePack.ts): it unpacks
 * to the arrays the UI reads, at the cadence asked for, compact without glottalFlow and the labels
 * (but with glottalArea: the singers' larynx reads it), and a steady stream reuses the buffers the
 * main thread hands back instead of making new ones (the audio thread's GC pauses were the crackle).
 */
import { describe, expect, test } from "bun:test";
import { initEngine, wasmModule } from "./harness.ts";
import { packedBytes, packHuman, TeleBufferPool, TELE_HEAD, unpackTelemetry } from "../src/worklet/telePack.ts";
import type { PackedTelemetryMessage } from "../src/worklet/protocol.ts";

await initEngine();

describe("packHuman / unpackTelemetry", () => {
  const [nArtic, nPh, nOr, nScope] = [17, 5, 7, 9];
  const block = new Float64Array(3 + 16 + nArtic + 3 * (nPh + nOr) + 2 * nScope);
  // three slots of something else first: the block starts at an index, as in wasm memory
  const at = 3;
  block.set([0.17, 0.12, 0.3, 220, 0.9, 8, 0.05, 0.01, 4, 1, 12.345678901, nArtic, nPh, nOr, nScope, 2], at);
  for (let k = at + 16; k < block.length; k++) block[k] = (k - at - 16) / 64;

  test("full: every array and scalar comes back, in the engine block's order", () => {
    const buf = new ArrayBuffer(packedBytes(nArtic, nPh, nOr, nScope, false));
    packHuman(block, at, buf, 0.42, 1, 0.25, 3, false);
    const m = unpackTelemetry(buf, ["a", "b"]);
    const t = m.t;
    expect([t.phLen, t.orLen, t.velumPort, t.f0, t.voicing, t.pLung, t.outRms, t.noiseLevel, t.noiseNode, t.gate]).toEqual([0.17, 0.12, 0.3, 220, 0.9, 8, 0.05, 0.01, 4, 1]);
    // the clock stays a double (a float32 clock would lose ms after a few hours)
    expect(t.clock).toBe(12.345678901);
    expect([m.load, m.body.female, m.body.child, m.beatStep, m.nPh, m.nOr]).toEqual([0.42, 1, 0.25, 3, nPh, nOr]);
    const order = [t.artic, t.phAreas, t.orAreas, t.pressureRms, t.flow, t.glottalArea, t.glottalFlow];
    expect(order.map((a) => a.length)).toEqual([nArtic, nPh, nOr, nPh + nOr, nPh + nOr, nScope, nScope]);
    let k = 0;
    for (const a of order) for (const v of a) expect(v).toBe(Math.fround(k++ / 64));
    expect(t.active).toEqual(["a", "b"]);
    // views, not copies
    for (const a of order) expect(a.buffer).toBe(buf);
    expect(t.artic.byteOffset).toBe(TELE_HEAD * 8);
  });

  test("compact: glottalArea kept, glottalFlow and the labels left out, and a smaller buffer", () => {
    const bytes = packedBytes(nArtic, nPh, nOr, nScope, true);
    expect(bytes).toBe(packedBytes(nArtic, nPh, nOr, nScope, false) - 4 * nScope);
    // a pooled buffer may be bigger than this sample needs
    const buf = new ArrayBuffer(bytes + 64);
    packHuman(block, at, buf, 0.1, 0, 0, -1, true);
    const t = unpackTelemetry(buf, null).t;
    expect(t.glottalArea.length).toBe(nScope);
    expect(t.glottalArea[0]).toBe(Math.fround((nArtic + 3 * (nPh + nOr)) / 64));
    expect(t.glottalFlow.length).toBe(0);
    expect(t.active).toEqual([]);
  });

  test("the pool hands back what it was given, holds at most its cap and drops buffers too small", () => {
    const pool = new TeleBufferPool(2);
    const a = pool.take(100), b = pool.take(100), c = pool.take(100);
    expect(pool.made).toBe(3);
    pool.give(a);
    pool.give(b);
    pool.give(c);
    expect(pool.size).toBe(2);
    expect([b, a]).toContain(pool.take(100));
    // another body's bigger sample: the small one is dropped, a new one made
    const big = pool.take(1000);
    expect(big.byteLength).toBe(1000);
    expect(pool.size).toBe(0);
    expect(pool.made).toBe(4);
    // a detached buffer (already transferred) is not pooled
    pool.give(new ArrayBuffer(0));
    expect(pool.size).toBe(0);
  });
});

describe("telemetry through the worklet", () => {
  type Posted = { m: PackedTelemetryMessage & { type: string }; transfer: unknown[] };
  type Proc = { port: { onmessage: ((e: { data: unknown }) => void) | null }; process: (i: unknown, o: Float32Array[][]) => boolean };
  let Ctor: (new (o: unknown) => Proc) | null = null;
  /** where the processor being made posts */
  let sink: Posted[] = [];
  async function processor() {
    const posted: Posted[] = (sink = []);
    if (!Ctor) {
      const g = globalThis as Record<string, unknown>;
      g.sampleRate = 32000;
      g.AudioWorkletProcessor = class {
        private readonly to = sink;
        port = { onmessage: null as unknown, postMessage: (m: Posted["m"], transfer: unknown[] = []) => this.to.push({ m, transfer }) };
      };
      g.registerProcessor = (_name: string, ctor: typeof Ctor) => (Ctor = ctor);
      // @ts-expect-error the query makes bun evaluate the module again, so this file registers its own processor
      await import("../src/worklet/processor.ts?tele-pack");
    }
    const p = new Ctor!({ processorOptions: { module: wasmModule } });
    const send = (data: unknown) => p.port.onmessage!({ data });
    const run = (quanta: number) => {
      for (let i = 0; i < quanta; i++) p.process([], [[new Float32Array(128), new Float32Array(128)]]);
    };
    const tele = () => posted.filter((x) => x.m.type === "tpack");
    return { send, run, posted, tele };
  }

  test("default: every 6 quanta, full (glottalFlow and the labels), the buffer transferred", async () => {
    const w = await processor();
    w.send({ type: "gate", level: 1 });
    w.run(12);
    const out = w.tele();
    expect(out.length).toBe(2);
    for (const { m, transfer } of out) {
      expect(transfer).toEqual([m.buf]);
      expect(Array.isArray(m.active)).toBe(true);
      const t = unpackTelemetry(m.buf, m.active).t;
      expect(t.artic.length).toBe(17);
      expect(t.glottalArea.length).toBeGreaterThan(0);
      expect(t.glottalFlow.length).toBe(t.glottalArea.length);
      expect(Number.isFinite(t.clock)).toBe(true);
    }
  });

  test("compact every 10: 25 a second at 32 kHz, glottalArea kept, and the returned buffers reused", async () => {
    const w = await processor();
    w.send({ type: "telemetry", enabled: true, every: 10, compact: true });
    w.send({ type: "gate", level: 1 });
    w.run(250);
    let out = w.tele();
    // 250 quanta of 128 at 32 kHz is one second
    expect(out.length).toBe(25);
    const t = unpackTelemetry(out[0].m.buf, out[0].m.active).t;
    expect(out[0].m.active).toBeNull();
    expect(t.glottalArea.length).toBeGreaterThan(0);
    expect(t.glottalFlow.length).toBe(0);
    expect(t.active).toEqual([]);

    // the main thread hands each buffer back once the next sample replaces it: from then on the
    // worklet sends the same few buffers round, and makes no new ones
    const seen = new Set(out.map((x) => x.m.buf));
    expect(seen.size).toBe(25);
    w.posted.length = 0;
    let prev: ArrayBuffer | null = null;
    for (let i = 0; i < 40; i++) {
      w.run(10);
      out = w.tele();
      const cur = out.at(-1)!.m.buf;
      if (prev) w.send({ type: "teleBuf", buffer: prev });
      prev = cur;
    }
    const bufs = new Set(w.tele().map((x) => x.m.buf));
    expect(w.tele().length).toBe(40);
    // one held by the main thread, one in the pool (the first round made one more)
    expect(bufs.size).toBeLessThanOrEqual(3);

    // off: nothing more
    w.send({ type: "telemetry", enabled: false });
    w.posted.length = 0;
    w.run(30);
    expect(w.tele().length).toBe(0);
    // on again without a cadence keeps the one asked for before
    w.send({ type: "telemetry", enabled: true });
    w.run(30);
    expect(w.tele().length).toBe(3);
    expect(w.tele()[0].m.active).toBeNull();
  });
});
