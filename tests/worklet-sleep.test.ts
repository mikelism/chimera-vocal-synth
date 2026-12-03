/**
 * Choir 95 crackled: four airways shared one audio thread and never stopped (a silent airway costs
 * as much as a singing one). An idle voice now sleeps once quiet (src/worklet/sleep.ts). These
 * check the gate alone, then on the real engine the way the worklet drives it: a released voice
 * goes to sleep without a click, and a new note wakes it and sings.
 */
import { describe, expect, test } from "bun:test";
import { HOLD, QUIET, SleepGate } from "../src/worklet/sleep.ts";
import { initEngine, WasmVoice } from "./harness.ts";

await initEngine();
const { planNoteOn, planNoteOff, lyricsToSyllables, EXHALE_LABEL } = await import("../src/wasm/engine.ts");

describe("SleepGate", () => {
  test("never sleeps unless the main thread said the voice is idle", () => {
    const g = new SleepGate(32000);
    for (let i = 0; i < 1000; i++) expect(g.observe(0, 128)).toBe(false);
  });

  test("sleeps after HOLD seconds of quiet, and loud blocks restart the count", () => {
    const g = new SleepGate(32000);
    g.idle(true);
    const blocks = Math.ceil((HOLD * 32000) / 128);
    for (let i = 0; i < blocks - 2; i++) expect(g.observe(QUIET / 2, 128)).toBe(false);
    expect(g.observe(0.1, 128)).toBe(false); // the tail is still sounding
    for (let i = 0; i < blocks - 1; i++) expect(g.observe(0, 128)).toBe(false);
    expect(g.observe(0, 128)).toBe(true);
    expect(g.asleep).toBe(true);
  });

  test("wake() renders again and needs a new idle before it sleeps", () => {
    const g = new SleepGate(32000);
    g.idle(true);
    for (let i = 0; i < 100; i++) g.observe(0, 128);
    expect(g.asleep).toBe(true);
    g.wake();
    expect(g.asleep).toBe(false);
    for (let i = 0; i < 100; i++) expect(g.observe(0, 128)).toBe(false);
  });
});

describe("a choir voice on the engine", () => {
  const FS = 32000;
  const body = { female: 1, child: 0 };
  const syl = lyricsToSyllables("hal")[0];

  /** render block by block as process() does; returns the peak of each block */
  function blocks(v: WasmVoice, gate: SleepGate, seconds: number): number[] {
    const peaks: number[] = [];
    for (let i = 0; i < (seconds * FS) / 128; i++) {
      if (gate.asleep) {
        peaks.push(0);
        continue;
      }
      let peak = 0;
      for (const s of v.render(128)) peak = Math.max(peak, Math.abs(s));
      gate.observe(peak, 128);
      peaks.push(peak);
    }
    return peaks;
  }

  test("a released note sleeps within a second, only after its last audible block", () => {
    const v = new WasmVoice(FS);
    const gate = new SleepGate(FS);
    v.schedule(planNoteOn(syl, 64, { body, vibrato: 22, tag: 2 }), 0.006);
    const on = blocks(v, gate, 0.6);
    expect(Math.max(...on)).toBeGreaterThan(0.1);
    v.release(2);
    v.release(3);
    v.schedule(planNoteOff(syl, 64, body).map((g) => ({ ...g, tag: g.label === EXHALE_LABEL ? 5 : 4 })), 0.006);
    gate.idle(true); // the main thread sends this 400 ms later; straight away is the harder case
    const tail = blocks(v, gate, 1.5);
    const slept = tail.findIndex((_, i) => i > 0 && tail[i] === 0 && gate.asleep && tail.slice(i).every((p) => p === 0));
    expect(gate.asleep).toBe(true);
    expect(slept).toBeGreaterThan(0);
    expect((slept * 128) / FS).toBeLessThan(1);
    // nothing audible was cut: every block in the HOLD before sleeping was below QUIET
    const hold = Math.ceil((HOLD * FS) / 128);
    for (const p of tail.slice(slept - hold, slept)) expect(p).toBeLessThan(QUIET);
  });

  test("a new note wakes a sleeping voice and it sings", () => {
    const v = new WasmVoice(FS);
    const gate = new SleepGate(FS);
    gate.idle(true);
    blocks(v, gate, 0.3);
    expect(gate.asleep).toBe(true);
    gate.wake(); // the worklet wakes on any schedule message
    v.schedule(planNoteOn(syl, 60, { body, vibrato: 22, tag: 2 }), 0.006);
    expect(Math.max(...blocks(v, gate, 0.5))).toBeGreaterThan(0.1);
  });
});
