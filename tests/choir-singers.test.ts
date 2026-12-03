/**
 * Choir 95's singers: what each head shows, from its own voice's telemetry (src/ui/choir95/singers.ts).
 * The thresholds are checked against the real engine's units too: a sung note through the wasm
 * voice at the choir's rate must light its singer and lift its breath, and silence must not.
 */
import { describe, expect, mock, test } from "bun:test";
import { initEngine, WasmVoice } from "./harness.ts";
import { REST_ALPHA, SETTLE_S, singerTarget, SingerMotion, stageLayout, STALE_MS, type TeleSample } from "../src/ui/choir95/singers.ts";
import type { TelemetryMessage } from "../src/worklet/protocol.ts";

await initEngine();
mock.module("../src/worklet/processor.ts?worker&url", () => ({ default: "processor.js" }));
const { lyricsToSyllables, planNoteOn } = await import("../src/wasm/engine.ts");
const { CHOIR_SAMPLE_RATE } = await import("../src/ui/choir95/choirEngine.ts");

function sample(t: Partial<TelemetryMessage["t"]>, at = 1000): TeleSample {
  const msg = {
    type: "telemetry",
    t: { artic: new Float32Array([0.1, 0.2, 0.3]), outRms: 0, gate: 0, pLung: 0, f0: 0, voicing: 0, ...t },
    load: 0,
    body: { female: 0, child: 0 },
    nPh: 0,
    nOr: 0,
    beatStep: -1,
  } as unknown as TelemetryMessage;
  return { msg, at };
}

describe("singerTarget", () => {
  test("before a voice has sent anything, its singer rests in the neutral pose", () => {
    expect(singerTarget(null, 5000)).toEqual({ tele: null, artic: null, voice: 0, breath: 0 });
  });

  test("a fresh, sounding sample lights the singer and passes its tract and telemetry through", () => {
    const s = sample({ outRms: 0.16, gate: 1.02, pLung: 8.16 });
    const t = singerTarget(s, 1000 + STALE_MS / 2);
    expect(t.tele).toBe(s.msg);
    expect(t.artic).toBe(s.msg.t.artic);
    expect(t.voice).toBeCloseTo(1, 5);
    expect(t.breath).toBeCloseTo(0.816, 3);
  });

  test("a voice that stopped posting (asleep) keeps its last shape, without the airway or the light", () => {
    const s = sample({ outRms: 0.16, gate: 1, pLung: 8 });
    const t = singerTarget(s, 1000 + STALE_MS + 1);
    expect(t.tele).toBeNull();
    expect(t.artic).toBe(s.msg.t.artic);
    expect(t.voice).toBe(0);
    expect(t.breath).toBe(0);
  });

  test("a fresh sample of silence is not singing, and a closed gate mutes the light", () => {
    expect(singerTarget(sample({ outRms: 0, gate: 1, pLung: 0 }), 1000).voice).toBe(0);
    expect(singerTarget(sample({ outRms: 0.2, gate: 0, pLung: 8 }), 1000).voice).toBe(0);
  });

  test("the light grows with the level, and odd numbers stay in range", () => {
    const at = (outRms: number) => singerTarget(sample({ outRms, gate: 1 }), 1000).voice;
    expect(at(0.005)).toBeGreaterThan(0);
    expect(at(0.005)).toBeLessThan(at(0.015));
    expect(at(0.015)).toBeLessThan(at(0.05));
    const odd = singerTarget(sample({ outRms: NaN, gate: Infinity, pLung: -3 }), 1000);
    expect(odd.voice).toBe(0);
    expect(odd.breath).toBe(0);
    expect(singerTarget(sample({ pLung: 40 }), 1000).breath).toBe(1);
  });
});

describe("SingerMotion", () => {
  const loud = singerTarget(sample({ outRms: 0.2, gate: 1, pLung: 8 }), 1000);
  const gone = singerTarget(sample({ outRms: 0.2, gate: 1, pLung: 8 }), 9999);

  test("lights fast on a note, fades slowly after it, and stops asking for frames once settled", () => {
    const m = new SingerMotion();
    expect(m.busy).toBe(false);
    expect(m.alpha).toBe(REST_ALPHA);
    for (let i = 0; i < 6; i++) m.step(loud, 1 / 60, false); // 0.1 s
    expect(m.light).toBeGreaterThan(0.8);
    expect(m.breath).toBeGreaterThan(0.2);
    expect(m.busy).toBe(true);
    m.step(gone, 0.1, false);
    expect(m.light).toBeGreaterThan(0.5); // still fading
    let t = 0.1;
    while (t < SETTLE_S - 0.05) {
      m.step(gone, 0.05, false);
      t += 0.05;
    }
    expect(m.busy).toBe(true);
    for (let i = 0; i < 400 && m.busy; i++) m.step(gone, 0.05, false);
    expect(m.busy).toBe(false);
    expect(m.alpha).toBe(REST_ALPHA);
  });

  test("under reduced motion the light follows at once and the shoulders stay still", () => {
    const m = new SingerMotion();
    m.step(loud, 1 / 60, true);
    expect(m.light).toBeCloseTo(1, 5);
    expect(m.alpha).toBeCloseTo(1, 5);
    expect(m.breath).toBe(0);
    m.step(gone, 1 / 60, true);
    expect(m.light).toBe(0);
  });
});

describe("stageLayout", () => {
  test("each singer stands over its strip, and the low voices face the high ones", () => {
    const L = stageLayout(808, 230, 4, 8); // four 196 px columns, 8 px apart
    expect(L.map((l) => l.rect.x)).toEqual([0, 204, 408, 612]);
    expect(L.every((l) => l.rect.w === 196 && l.rect.h === 230)).toBe(true);
    expect(L.map((l) => l.facing)).toEqual([1, 1, -1, -1]);
    const last = L[3].rect;
    expect(last.x + last.w).toBeLessThanOrEqual(808);
  });

  test("a zero-sized stage still gives drawable viewports", () => {
    for (const { rect } of stageLayout(0, 0, 4, 8)) {
      expect(rect.w).toBeGreaterThanOrEqual(1);
      expect(rect.h).toBeGreaterThanOrEqual(1);
    }
  });
});

describe("the real engine's units", () => {
  const read = (v: WasmVoice, at: number): TeleSample => sample(v.teleScalars(), at);

  test("a sung note at the choir's rate lights its singer and lifts its breath; silence does not", () => {
    const v = new WasmVoice(CHOIR_SAMPLE_RATE);
    // before anything: no sound, no breath
    v.render(CHOIR_SAMPLE_RATE * 0.2);
    const quiet = singerTarget(read(v, 0), 0);
    expect(quiet.voice).toBe(0);
    expect(quiet.breath).toBeLessThan(0.1);
    // the choir's bass on "ah", as ChoirVoice.attack plans it
    const syl = lyricsToSyllables("ah")[0];
    v.schedule(planNoteOn(syl, 48, { body: { female: 0, child: 0 }, vibrato: 22, tag: 2 }), 0.006);
    v.render(CHOIR_SAMPLE_RATE * 0.6);
    const singing = singerTarget(read(v, 0), 0);
    expect(singing.voice).toBeGreaterThan(0.9);
    expect(singing.breath).toBeGreaterThan(0.4);
    expect(singing.breath).toBeLessThanOrEqual(1);
    // released: the voice falls quiet
    v.release(2);
    v.release(3);
    v.render(CHOIR_SAMPLE_RATE * 1.5);
    expect(singerTarget(read(v, 0), 0).voice).toBeLessThan(0.05);
  });
});
