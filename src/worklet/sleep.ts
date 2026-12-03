/**
 * When a worklet voice may stop simulating. The airway costs the same silent as singing (about a
 * quarter of a core at 48 kHz), so a voice nobody is using still burns the audio thread. Choir 95
 * runs four of them, which left no room in a render quantum: the crackle.
 *
 * The main thread marks a voice idle once it has released everything (`idle(true)`). The voice then
 * keeps rendering until its output has stayed below `QUIET` for `HOLD` seconds (the release and the
 * exhale finish, so stopping makes no click), and only then sleeps: no render, zeros out. Anything
 * that makes sound (a schedule, a gate, a hit) wakes it (`wake()`), and its clock resumes where it
 * stopped, which is fine because gestures are scheduled relative to that clock.
 *
 * Pure (no AudioWorklet globals), so it can be tested in bun.
 */
export const QUIET = 1e-5; // -100 dBFS
export const HOLD = 0.1;

export class SleepGate {
  private idleOn = false;
  private quietFor = 0;
  asleep = false;

  constructor(private readonly sampleRate: number) {}

  /** The main thread has nothing sounding on this voice (true), or wants it awake (false). */
  idle(on: boolean): void {
    this.idleOn = on;
    this.quietFor = 0;
    if (!on) this.asleep = false;
  }

  /** Something that makes sound arrived: render again. */
  wake(): void {
    this.idle(false);
  }

  /** After a rendered block: its peak and length. Returns whether the voice now sleeps. */
  observe(peak: number, frames: number): boolean {
    if (!this.idleOn) return false;
    if (peak >= QUIET) {
      this.quietFor = 0;
      return false;
    }
    this.quietFor += frames / this.sampleRate;
    if (this.quietFor >= HOLD) this.asleep = true;
    return this.asleep;
  }
}
