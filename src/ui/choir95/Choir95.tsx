/**
 * Choir 95: one key sings a chord on up to four CHIMERA voices (bass, tenor, alto, soprano).
 * Lyrics advance one syllable per press, as in Sing mode. Record stores the notes and the mixed
 * audio; Play sings the notes again; Export WAV saves the mix.
 *
 * The page is one instrument panel in CHIMERA's vector-display look (glowing lines on black,
 * Hershey capitals; amber is sound, the four voices take the four slot colours): the display and
 * transport, the chord dial, the keyboard, then the voices and the words. On a phone it stacks in
 * that order.
 */
import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { g2p } from "../speech.ts";
import { lyricsToSyllables } from "../../wasm/engine.ts";
import type { Syllable } from "../../wasm/types.ts";
import { connectMidi, disconnectMidi, midiSupported } from "../midi.ts";
import { ChoirEngine, CHOIR_SAMPLE_RATE, type RecordedAudio } from "./choirEngine.ts";
import {
  AH, assignVoices, CHORD_LABEL, CHORDS, chordNotes, isBlackKey, KEY_LETTERS, KEYMAP, midiName, octaveBase, parentSyllable, VOICE_NAMES,
  type ChordKind,
} from "./chords.ts";
import { encodeWav } from "./wav.ts";
import { Glow } from "../render/vector.ts";
import { SLOTS, V } from "../colors.ts";
import { frameLoop } from "../frameLoop.ts";
import { ORIGINAL, REMIX } from "../../credits.ts";
import "./choir.css";

/** the singers on stage bring three.js (and the 3D head): loaded after the page, never blocking it */
const ChoirStage = lazy(() => import("./ChoirStage.tsx"));

/** The stage is a view of the voices, not the instrument: if its code fails to load (offline, a
 *  deploy replaced the chunk), the page plays on without it. */
class StageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

const DEFAULT_LYRICS = "hallelujah";
/** the four voices' colours: the vector display's four slots, low to high */
const VOICE_COLORS = SLOTS;

interface TakeEvent {
  t: number;
  kind: "on" | "off";
  /** the key that was pressed; null on note-off */
  root: number | null;
  notes: (number | null)[];
  syl: Syllable;
  parent: Syllable;
  velocity: number;
  skipCoda?: boolean;
}

interface Take extends RecordedAudio {
  events: TakeEvent[];
}

interface Model {
  chord: ChordKind;
  syllables: Syllable[];
  cursor: number;
  octave: number;
}

interface Live {
  notes: (number | null)[];
  syl: Syllable;
  parent: Syllable;
  velocity: number;
  skipCoda: boolean;
}

type MidiState = "off" | "connecting" | "on" | "denied";

function fmt(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** true under `px` wide (the phone layout's shorter keyboard) */
function useNarrow(px = 640): boolean {
  const query = `(max-width: ${px - 0.02}px)`;
  const [narrow, setNarrow] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const m = matchMedia(query);
    const on = () => setNarrow(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return narrow;
}

/** true while the system asks for less motion */
function useReducedMotion(): boolean {
  const query = "(prefers-reduced-motion: reduce)";
  const [reduced, setReduced] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const m = matchMedia(query);
    const on = () => setReduced(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return reduced;
}

/* ---------------------------------------------------------------- the chord dial */

const SWEEP = 135; // degrees either side of the top
const angleOf = (i: number) => -SWEEP + (i * 2 * SWEEP) / (CHORDS.length - 1);
const polar = (r: number, deg: number): [number, number] => [150 + r * Math.sin((deg * Math.PI) / 180), 150 - r * Math.cos((deg * Math.PI) / 180)];
function arc(r: number, a0: number, a1: number): string {
  const [x0, y0] = polar(r, a0);
  const [x1, y1] = polar(r, a1);
  return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

/**
 * The hero control: a knob with a value ring. Six detents, one per chord. Drag it round, click a
 * name, or focus it and use the arrow keys (it is a slider to assistive tech).
 */
function ChordDial({ value, onChange, root, sounding }: { value: ChordKind; onChange: (c: ChordKind) => void; root: number | null; sounding: boolean }) {
  const index = CHORDS.indexOf(value);
  const drag = useRef(false);
  const svgRef = useRef<SVGSVGElement>(null);
  const pick = (e: React.PointerEvent) => {
    const r = svgRef.current?.getBoundingClientRect();
    if (!r) return;
    const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    if (Math.hypot(dx, dy) < r.width * 0.08) return; // the very centre has no direction
    const deg = (Math.atan2(dx, -dy) * 180) / Math.PI;
    let best = 0;
    for (let i = 1; i < CHORDS.length; i++) if (Math.abs(angleOf(i) - deg) < Math.abs(angleOf(best) - deg)) best = i;
    if (CHORDS[best] !== value) onChange(CHORDS[best]);
  };
  const onKey = (e: React.KeyboardEvent) => {
    let next = index;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") next = Math.min(CHORDS.length - 1, index + 1);
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = Math.max(0, index - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = CHORDS.length - 1;
    else return;
    e.preventDefault();
    e.stopPropagation();
    if (next !== index) onChange(CHORDS[next]);
  };
  const a = angleOf(index);
  const ticks = [];
  for (let d = -SWEEP; d <= SWEEP + 0.01; d += 9) {
    const major = CHORDS.some((_, i) => Math.abs(angleOf(i) - d) < 0.5);
    const [x0, y0] = polar(major ? 118 : 121, d);
    const [x1, y1] = polar(128, d);
    ticks.push(<line key={d} x1={x0} y1={y0} x2={x1} y2={y1} className={major ? "tick major" : "tick"} />);
  }
  const [px, py] = polar(64, a);
  const [hx, hy] = polar(136, a);
  return (
    <div className="dial-wrap">
      <svg
        ref={svgRef}
        className={`dial${sounding ? " sounding" : ""}`}
        viewBox="-44 -14 388 324"
        role="slider"
        tabIndex={0}
        aria-label="Chord"
        aria-valuemin={0}
        aria-valuemax={CHORDS.length - 1}
        aria-valuenow={index}
        aria-valuetext={CHORD_LABEL[value]}
        onKeyDown={onKey}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          drag.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          pick(e);
        }}
        onPointerMove={(e) => drag.current && pick(e)}
        onPointerUp={() => (drag.current = false)}
        onPointerCancel={() => (drag.current = false)}
      >
        <circle className="ring-track" cx="150" cy="150" r="136" />
        <path className="ring-track-arc" d={arc(136, -SWEEP, SWEEP)} />
        {index > 0 && <path className="ring-value" d={arc(136, -SWEEP, a)} />}
        {ticks}
        <circle className="knob-outer" cx="150" cy="150" r="98" />
        <circle className="knob-inner" cx="150" cy="150" r="84" />
        <circle className="knob-core" cx="150" cy="150" r="56" />
        <line className="pointer" x1={px} y1={py} x2={polar(94, a)[0]} y2={polar(94, a)[1]} />
        <circle className="ring-handle" cx={hx} cy={hy} r="6" />
        {CHORDS.map((c, i) => {
          const [lx, ly] = polar(163, angleOf(i));
          return (
            <text
              key={c}
              x={lx}
              y={ly}
              className={i === index ? "detent on" : "detent"}
              textAnchor="middle"
              dominantBaseline="middle"
              aria-hidden="true"
              onPointerDown={(e) => {
                e.stopPropagation();
                onChange(c);
              }}
            >
              {CHORD_LABEL[c].toUpperCase()}
            </text>
          );
        })}
        <text x="150" y="143" className="dial-value" textAnchor="middle" aria-hidden="true">
          {CHORD_LABEL[value].toUpperCase()}
        </text>
        <text x="150" y="171" className="dial-root" textAnchor="middle" aria-hidden="true">
          {root != null ? `ON ${midiName(root)}` : "CHORD"}
        </text>
      </svg>
    </div>
  );
}

/* ---------------------------------------------------------------- the keyboard */

/** Keys are pointer targets, not tab stops (25 of them): the computer keyboard plays them, as the group's label says. */
function Piano({ base, notes, down, onDown }: { base: number; notes: number; down: Set<number>; onDown: (midi: number, event: React.PointerEvent<HTMLButtonElement>) => void }) {
  const all = Array.from({ length: notes }, (_, i) => base + i);
  const whites = all.filter((m) => !isBlackKey(m));
  return (
    <div className="keys" data-layout="layered" role="group" aria-label={`Keyboard, ${midiName(base)} to ${midiName(base + notes - 1)}. Computer keys A to semicolon play, Z and X change octave.`}>
      {whites.map((midi, i) => {
        const index = midi - base;
        const letter = index < KEY_LETTERS.length ? KEY_LETTERS[index] : "";
        const black = midi + 1;
        const hasBlack = isBlackKey(black) && i < whites.length - 1;
        const bIndex = black - base;
        return (
          <div className="key-slot" key={midi}>
            <button type="button" tabIndex={-1} className={down.has(midi) ? "key white down" : "key white"} aria-label={midiName(midi)} aria-pressed={down.has(midi)} onPointerDown={(e) => onDown(midi, e)}>
              {midi % 12 === 0 && <span className="key-name">{midiName(midi)}</span>}
              {letter && <span className="cap">{letter}</span>}
            </button>
            {hasBlack && (
              <button type="button" tabIndex={-1} className={down.has(black) ? "key black down" : "key black"} aria-label={midiName(black)} aria-pressed={down.has(black)} onPointerDown={(e) => onDown(black, e)}>
                {bIndex < KEY_LETTERS.length && <span className="cap">{KEY_LETTERS[bIndex]}</span>}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ---------------------------------------------------------------- the display */

const waveBuf = new Float32Array(1024);

/**
 * The display's canvas: the four voices live (one trace each, in its colour), the take as it
 * records (amber peaks), or the take with its playhead. Draws only while something moves.
 */
function Scope({ engine, take, recording, playing, playhead }: {
  engine: React.RefObject<ChoirEngine | null>;
  take: React.RefObject<Take | null>;
  recording: React.RefObject<boolean>;
  playing: React.RefObject<boolean>;
  playhead: () => number | null;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const playheadRef = useRef(playhead);
  playheadRef.current = playhead;
  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d")!;
    const glow = new Glow(2, 0.8);
    let w = 0, h = 0, dpr = 1, dirty = true, lastKey = "";
    const ro = new ResizeObserver(() => {
      const r = canvas.getBoundingClientRect();
      dpr = Math.min(2, window.devicePixelRatio || 1);
      w = r.width;
      h = r.height;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      dirty = true;
    });
    ro.observe(canvas);
    const levels = [0, 0, 0, 0];
    const stop = frameLoop(canvas, () => {
      const eng = engine.current;
      let loud = false;
      for (let i = 0; i < 4; i++) {
        levels[i] = eng ? eng.voiceLevel(i) : 0;
        if (levels[i] > 1e-4) loud = true;
      }
      const t = take.current;
      const mode = recording.current ? "rec" : t && t.pcm.length && (playing.current || !loud) ? "take" : eng?.live ? "live" : "idle";
      const key = `${mode}:${t?.pcm.length ?? 0}`;
      // a still picture needs no redraw: idle, a take at rest, or live voices all asleep
      const moving = mode === "rec" || (mode === "take" && playing.current) || (mode === "live" && loud);
      if (!moving && !dirty && key === lastKey) return;
      lastKey = key;
      dirty = moving; // draw one more frame after motion stops, so the rest state is shown
      if (w <= 0 || h <= 0) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalCompositeOperation = "lighter";
      // graticule
      ctx.strokeStyle = V.frame;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let k = 1; k < 8; k++) {
        const x = Math.round((k * w) / 8) + 0.5;
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
      }
      ctx.moveTo(0, Math.round(h / 2) + 0.5);
      ctx.lineTo(w, Math.round(h / 2) + 0.5);
      ctx.stroke();
      const mid = h / 2;
      if (mode === "rec" && eng) {
        const peaks = eng.peaks;
        const cap = (eng.maxSeconds * CHOIR_SAMPLE_RATE) / 2048;
        const span = Math.max(peaks.length, cap / 6);
        ctx.strokeStyle = V.amber;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        for (let i = 0; i < peaks.length; i++) {
          const x = (i / span) * w + 0.5;
          const p = Math.min(1, peaks[i] * 1.6) * (mid - 4);
          ctx.moveTo(x, mid - p);
          ctx.lineTo(x, mid + p);
        }
        ctx.stroke();
      } else if (mode === "take" && t) {
        const pcm = t.pcm;
        ctx.strokeStyle = V.amber;
        ctx.lineWidth = 1;
        ctx.beginPath();
        const step = Math.max(1, Math.floor(pcm.length / w));
        for (let x = 0; x < w; x++) {
          let lo = 0, hi = 0;
          const i0 = Math.floor((x / w) * pcm.length);
          for (let i = i0; i < Math.min(pcm.length, i0 + step); i++) {
            if (pcm[i] < lo) lo = pcm[i];
            if (pcm[i] > hi) hi = pcm[i];
          }
          ctx.moveTo(x + 0.5, mid - Math.min(1, hi * 1.6) * (mid - 4));
          ctx.lineTo(x + 0.5, mid - Math.min(1, lo * 1.6) * (mid - 4) + 1);
        }
        ctx.stroke();
        const ph = playheadRef.current();
        if (ph !== null) {
          ctx.strokeStyle = V.white;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(ph * w + 0.5, 0);
          ctx.lineTo(ph * w + 0.5, h);
          ctx.stroke();
        }
      } else if (mode === "live" && eng) {
        // one band per voice, soprano on top (like stems): a chord reads as four lines
        const band = h / 4;
        for (let v = 0; v < 4; v++) {
          if (!eng.voiceWave(v, waveBuf)) continue;
          const y0 = band * (3 - v) + band / 2;
          const live = levels[v] > 1e-4;
          ctx.strokeStyle = VOICE_COLORS[v];
          ctx.globalAlpha = live ? 1 : 0.3;
          ctx.lineWidth = live ? 1.5 : 1;
          ctx.beginPath();
          const n = 512; // ~16 ms at 32 kHz: two or three cycles of most notes
          for (let x = 0; x <= w; x += 2) {
            const s = waveBuf[Math.min(n - 1, Math.floor((x / w) * n))];
            const y = y0 - Math.max(-1, Math.min(1, s * 5)) * (band / 2 - 3);
            if (x === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      } else {
        ctx.strokeStyle = V.blueDim;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(0, mid);
        ctx.lineTo(w, mid);
        ctx.stroke();
      }
      ctx.globalCompositeOperation = "source-over";
      glow.apply(canvas, ctx, dpr);
    });
    return () => {
      stop();
      ro.disconnect();
    };
  }, [engine, take, recording, playing]);
  return <canvas ref={ref} className="scope" role="img" aria-label="Oscilloscope: the four voices live, or the recorded take" />;
}

/* ---------------------------------------------------------------- the page */

export function Choir95() {
  const engineRef = useRef<ChoirEngine | null>(null);
  const model = useRef<Model | null>(null);
  if (!model.current) model.current = { chord: "major", syllables: lyricsToSyllables(DEFAULT_LYRICS), cursor: 0, octave: 0 };
  const m = model.current;

  const [chord, setChord] = useState<ChordKind>(m.chord);
  const [lyrics, setLyrics] = useState(DEFAULT_LYRICS);
  const [syllables, setSyllables] = useState<Syllable[]>(m.syllables);
  const [cursor, setCursor] = useState(0);
  const [octave, setOctave] = useState(0);
  const [slots, setSlots] = useState<(number | null)[]>([null, null, null, null]);
  const [pressed, setPressed] = useState<number | null>(null);
  const [nowIndex, setNowIndex] = useState(-1);
  const [recording, setRecording] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);
  const [take, setTake] = useState<Take | null>(null);
  const [playing, setPlaying] = useState(false);
  const [audioOn, setAudioOn] = useState(false);
  const [midi, setMidi] = useState<MidiState>("off");
  const [midiNames, setMidiNames] = useState<string[]>([]);
  const [about, setAbout] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const lyricsRef = useRef(DEFAULT_LYRICS);
  const order = useRef<number[]>([]);
  const counts = useRef(new Map<number, number>());
  const sounding = useRef<number | null>(null);
  const live = useRef<Live>({ notes: [null, null, null, null], syl: AH, parent: AH, velocity: 96, skipCoda: false });
  const recordingRef = useRef(false);
  const playingRef = useRef(false);
  const stopping = useRef(false);
  const eventsRef = useRef<TakeEvent[]>([]);
  const recT0 = useRef(0);
  const takeRef = useRef<Take | null>(null);
  const timersRef = useRef<number[]>([]);
  const playT0 = useRef(0);
  const playDur = useRef(0);
  const pointers = useRef(new Map<number, number>());
  const midiOn = useRef(false);
  const stopRecordRef = useRef<() => Promise<void>>(async () => {});
  const meterRefs = useRef<(HTMLElement | null)[]>([null, null, null, null]);
  const api = useRef({
    press: (_root: number, _velocity: number) => {},
    lift: (_root: number) => {},
    octave: (_delta: number) => {},
    escape: () => {},
    blocked: (): boolean => false,
  });

  takeRef.current = take;

  function ensure(): ChoirEngine {
    if (!engineRef.current) {
      const eng = new ChoirEngine();
      eng.onLimit = () => void stopRecordRef.current();
      engineRef.current = eng;
    }
    return engineRef.current;
  }

  function stopPlayback() {
    playingRef.current = false;
    setPlaying(false);
    for (const id of timersRef.current) clearTimeout(id);
    timersRef.current = [];
    engineRef.current?.releaseAll(false);
    sounding.current = null;
    setSlots([null, null, null, null]);
    setPressed(null);
    setNowIndex(-1);
  }

  function applyChord(root: number, velocity: number, advance: boolean) {
    const eng = engineRef.current;
    const modelNow = model.current;
    if (!eng || !modelNow) return;
    const syls = modelNow.syllables.length ? modelNow.syllables : [AH];
    const i = ((modelNow.cursor % syls.length) + syls.length) % syls.length;
    const syl = syls[i];
    const parent = parentSyllable(syls, i);
    const notes = assignVoices(chordNotes(root, modelNow.chord));
    eng.sing(notes, syl, parent, velocity);
    sounding.current = root;
    const nextSyl = syls[(i + 1) % syls.length];
    live.current = { notes, syl, parent, velocity, skipCoda: !!nextSyl?.melisma };
    if (advance) {
      modelNow.cursor = (i + 1) % syls.length;
      setCursor(modelNow.cursor);
    }
    setSlots(notes);
    setPressed(root);
    setNowIndex(i);
    if (recordingRef.current) {
      eventsRef.current.push({
        t: Math.max(0, (eng.ctx?.currentTime ?? 0) - recT0.current),
        kind: "on",
        root,
        notes,
        syl,
        parent,
        velocity,
      });
    }
  }

  async function singRoot(root: number, velocity: number, advance: boolean) {
    if (playingRef.current) stopPlayback();
    const eng = ensure();
    try {
      await eng.start();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    if (!order.current.includes(root) || order.current[order.current.length - 1] !== root) return;
    if (eng.error) {
      setError(eng.error);
      return;
    }
    setAudioOn(true);
    setError(null);
    applyChord(root, velocity, advance);
  }

  function press(root: number, velocity: number) {
    const n = (counts.current.get(root) ?? 0) + 1;
    counts.current.set(root, n);
    order.current = order.current.filter((note) => note !== root).concat(root);
    if (n !== 1) return;
    void singRoot(root, velocity, true);
  }

  function lift(root: number) {
    const n = (counts.current.get(root) ?? 1) - 1;
    if (n <= 0) counts.current.delete(root);
    else counts.current.set(root, n);
    if (n > 0) return;
    order.current = order.current.filter((note) => note !== root);
    if (sounding.current !== root) return;
    const back = order.current[order.current.length - 1];
    if (back !== undefined) {
      void singRoot(back, 90, false);
      return;
    }
    const eng = engineRef.current;
    const skip = live.current.skipCoda;
    if (recordingRef.current && eng) {
      eventsRef.current.push({
        t: Math.max(0, (eng.ctx?.currentTime ?? 0) - recT0.current),
        kind: "off",
        root: null,
        notes: live.current.notes,
        syl: live.current.syl,
        parent: live.current.parent,
        velocity: live.current.velocity,
        skipCoda: skip,
      });
    }
    eng?.releaseAll(skip);
    sounding.current = null;
    setSlots([null, null, null, null]);
    setPressed(null);
    setNowIndex(-1);
  }

  async function stopRecord() {
    if (!recordingRef.current || stopping.current) return;
    stopping.current = true;
    recordingRef.current = false;
    setRecording(false);
    const eng = engineRef.current;
    if (eng && sounding.current !== null) {
      eventsRef.current.push({
        t: Math.max(0, (eng.ctx?.currentTime ?? 0) - recT0.current),
        kind: "off",
        root: null,
        notes: live.current.notes,
        syl: live.current.syl,
        parent: live.current.parent,
        velocity: live.current.velocity,
        skipCoda: live.current.skipCoda,
      });
    }
    const audio = eng ? await eng.endRecord() : { pcm: new Float32Array(), sampleRate: CHOIR_SAMPLE_RATE };
    const next = { events: eventsRef.current.slice(), pcm: audio.pcm, sampleRate: audio.sampleRate };
    takeRef.current = next;
    setTake(next);
    setRecSeconds(audio.pcm.length / audio.sampleRate);
    stopping.current = false;
  }
  stopRecordRef.current = stopRecord;

  async function onRecord() {
    if (recordingRef.current) {
      await stopRecord();
      return;
    }
    if (playingRef.current) stopPlayback();
    const eng = ensure();
    try {
      await eng.start();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setAudioOn(true);
    eventsRef.current = [];
    recT0.current = eng.ctx?.currentTime ?? 0;
    if (sounding.current !== null) {
      eventsRef.current.push({ t: 0, kind: "on", root: sounding.current, notes: live.current.notes, syl: live.current.syl, parent: live.current.parent, velocity: live.current.velocity });
    }
    eng.beginRecord();
    recordingRef.current = true;
    setRecording(true);
    setRecSeconds(0);
    setTake(null);
    takeRef.current = null;
  }

  async function onPlay() {
    const current = takeRef.current;
    if (!current || !current.events.length || recordingRef.current) return;
    if (playingRef.current) {
      stopPlayback();
      return;
    }
    const eng = ensure();
    try {
      await eng.start();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setAudioOn(true);
    eng.releaseAll(false);
    sounding.current = null;
    order.current = [];
    counts.current.clear();
    playingRef.current = true;
    setPlaying(true);
    const ctx = eng.ctx;
    if (!ctx) return;
    const t0 = ctx.currentTime + 0.06;
    playT0.current = t0;
    const dur = current.pcm.length ? current.pcm.length / current.sampleRate : (current.events[current.events.length - 1]?.t ?? 0) + 0.4;
    playDur.current = Math.max(0.2, dur);
    const timers: number[] = [];
    for (const event of current.events) {
      const delay = Math.max(0, (t0 + event.t - ctx.currentTime) * 1000);
      timers.push(
        window.setTimeout(() => {
          if (!playingRef.current) return;
          if (event.kind === "on") {
            eng.sing(event.notes, event.syl, event.parent, event.velocity);
            setSlots([...event.notes]);
            setPressed(event.root);
          } else {
            eng.releaseAll(!!event.skipCoda);
            setSlots([null, null, null, null]);
            setPressed(null);
          }
        }, delay),
      );
    }
    timers.push(
      window.setTimeout(() => {
        if (playingRef.current) stopPlayback();
      }, Math.max(0, (t0 + playDur.current - ctx.currentTime) * 1000)),
    );
    timersRef.current = timers;
  }

  function onExport() {
    const current = takeRef.current;
    if (!current?.pcm.length) return;
    const bytes = encodeWav(current.pcm, current.sampleRate);
    const url = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "choir95.wav";
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function chooseChord(next: ChordKind) {
    const modelNow = model.current;
    if (!modelNow) return;
    modelNow.chord = next;
    setChord(next);
    // A note already singing follows the new chord. A note still waiting for the first
    // audio start reads `model.chord` when it begins, so it must not be started twice.
    if (sounding.current != null && !playingRef.current && engineRef.current?.ready) applyChord(sounding.current, live.current.velocity, false);
  }

  function shiftOctave(delta: number) {
    const modelNow = model.current;
    if (!modelNow) return;
    modelNow.octave = Math.max(-2, Math.min(2, modelNow.octave + delta));
    setOctave(modelNow.octave);
  }

  function panic() {
    if (playingRef.current) stopPlayback();
    if (recordingRef.current) void stopRecord();
    engineRef.current?.releaseAll(false);
    sounding.current = null;
    order.current = [];
    counts.current.clear();
    setSlots([null, null, null, null]);
    setPressed(null);
    setNowIndex(-1);
  }

  api.current.press = press;
  api.current.lift = lift;
  api.current.octave = shiftOctave;
  api.current.escape = () => setAbout(false);
  api.current.blocked = () => about;

  useEffect(() => {
    const prev = document.title;
    document.title = "Choir 95 · a CHIMERA remix";
    return () => {
      document.title = prev;
    };
  }, []);

  useEffect(() => {
    let liveLoad = true;
    g2p
      .load()
      .then(() => {
        if (!liveLoad || !model.current) return;
        const syls = lyricsToSyllables(lyricsRef.current);
        model.current.syllables = syls;
        model.current.cursor = Math.min(model.current.cursor, Math.max(0, syls.length - 1));
        setSyllables(syls);
        setCursor(model.current.cursor);
      })
      .catch(() => {});
    return () => {
      liveLoad = false;
    };
  }, []);

  useEffect(() => {
    const down = new Map<string, number>();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      if (key === "Escape") {
        api.current.escape();
        return;
      }
      if (api.current.blocked()) return;
      if (key === "z" || key === "x") {
        api.current.octave(key === "x" ? 1 : -1);
        e.preventDefault();
        return;
      }
      if (!(key in KEYMAP) || down.has(key)) return;
      const midi = octaveBase(model.current?.octave ?? 0) + KEYMAP[key];
      down.set(key, midi);
      api.current.press(midi, 96);
      e.preventDefault();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const midi = down.get(key);
      if (midi === undefined) return;
      down.delete(key);
      api.current.lift(midi);
    };
    const onPointerUp = (e: PointerEvent) => {
      const midi = pointers.current.get(e.pointerId);
      if (midi === undefined) return;
      pointers.current.delete(e.pointerId);
      api.current.lift(midi);
    };
    const onBlur = () => {
      for (const midi of down.values()) api.current.lift(midi);
      down.clear();
      for (const midi of pointers.current.values()) api.current.lift(midi);
      pointers.current.clear();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // The page's first gesture that plays nothing (a click on the dial, the words, Record; a key
  // that is not a note) builds the audio, suspended, so the first chord does not wait for four
  // contexts and eight worklet modules. Only from a real gesture: a context made without one
  // warns. A note's own gesture builds it in start() (a prewarm there would only suspend what
  // start() resumes in the same task).
  useEffect(() => {
    const opts = { capture: true, passive: true } as const;
    const warm = (e: Event) => {
      // sticky activation: a touch's pointerdown grants none (its pointerup does), and a context made
      // after any activation may start without a warning
      if (typeof navigator !== "undefined" && navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
      if (e instanceof KeyboardEvent && (e.repeat || e.metaKey || e.ctrlKey || e.altKey || (e.key.length === 1 && e.key.toLowerCase() in KEYMAP))) return;
      if (e.type !== "keydown" && e.target instanceof Element && e.target.closest(".keys")) return;
      off();
      ensure().prewarm();
    };
    const off = () => {
      window.removeEventListener("pointerdown", warm, opts);
      window.removeEventListener("pointerup", warm, opts);
      window.removeEventListener("keydown", warm, opts);
    };
    window.addEventListener("pointerdown", warm, opts);
    window.addEventListener("pointerup", warm, opts);
    window.addEventListener("keydown", warm, opts);
    return off;
  }, []);

  useEffect(() => {
    if (!recording) return;
    const id = window.setInterval(() => setRecSeconds(engineRef.current?.capturedSeconds() ?? 0), 200);
    return () => window.clearInterval(id);
  }, [recording]);

  // the voice meters: their own loop, on while the strips are on screen (the scope's may not be)
  const stripsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = stripsRef.current;
    if (!el) return;
    const shown = ["", "", "", ""];
    return frameLoop(el, () => {
      const eng = engineRef.current;
      for (let i = 0; i < 4; i++) {
        const v = Math.min(1, Math.sqrt((eng?.voiceLevel(i) ?? 0) / 0.12)).toFixed(2);
        const m = meterRefs.current[i];
        if (m && v !== shown[i]) m.style.setProperty("--level", (shown[i] = v));
      }
    });
  }, []);

  useEffect(() => {
    return () => {
      for (const id of timersRef.current) clearTimeout(id);
      engineRef.current?.dispose();
      engineRef.current = null;
      if (midiOn.current) disconnectMidi();
    };
  }, []);

  async function toggleMidi() {
    if (midi === "on" || midi === "connecting") {
      disconnectMidi();
      midiOn.current = false;
      setMidi("off");
      setMidiNames([]);
      return;
    }
    if (!midiSupported()) {
      setMidi("denied");
      return;
    }
    setMidi("connecting");
    try {
      await connectMidi({
        noteOn: (note, velocity) => api.current.press(note, velocity),
        noteOff: (note) => api.current.lift(note),
        inputs: (names) => setMidiNames(names),
      });
      midiOn.current = true;
      setMidi("on");
    } catch {
      setMidi("denied");
    }
  }

  const narrow = useNarrow();
  const reducedMotion = useReducedMotion();
  const base = octaveBase(octave);
  const keyCount = narrow ? 13 : 25;
  const down = new Set<number>();
  for (const note of slots) if (note != null) down.add(note);
  if (pressed != null) down.add(pressed);
  const sung = nowIndex >= 0 ? syllables[nowIndex]?.text ?? AH.text : "";
  const anySinging = slots.some((n) => n != null);
  let headline = "Press a key";
  let detail = narrow ? "Tap a key: it sings the whole chord" : "Click a key or press A to ;  ·  Z / X change octave";
  if (error) {
    headline = "Audio could not start";
    detail = `${error}. Press a key to retry.`;
  } else if (recording) {
    headline = `Recording ${fmt(recSeconds)}`;
    detail = pressed != null ? `${midiName(pressed)} ${CHORD_LABEL[chord]} · “${sung || AH.text}”` : "Play some chords, then Stop";
  } else if (playing) {
    headline = "Playing the take";
    detail = pressed != null ? `${midiName(pressed)} ${CHORD_LABEL[chord]}` : "";
  } else if (pressed != null) {
    headline = `${midiName(pressed)} ${CHORD_LABEL[chord]}`;
    detail = `“${sung || AH.text}”`;
  } else if (take) {
    headline = `Take ${fmt(take.pcm.length / take.sampleRate)}`;
    detail = "Play it back, or export the WAV";
  }
  const midiLabel = midi === "on" ? (midiNames.length ? midiNames.join(", ") : "No device yet") : midi === "connecting" ? "Connecting…" : midi === "denied" ? "Not available" : "Off";
  const canExport = !!take && take.pcm.length > 0;
  const canPlay = !!take && take.events.length > 0 && !recording;
  const octaveText = `${midiName(base)}–${midiName(base + keyCount - 1)}`;

  return (
    <div className="choir">
      <header className="choir-head">
        <a className="back" href="/">
          <span aria-hidden="true">←</span> {ORIGINAL.name}
        </a>
        <div className="title">
          <h1>Choir 95</h1>
          <p>One key, four simulated airways</p>
        </div>
        <div className="head-links">
          <span className="credit">
            A remix of{" "}
            <a href={ORIGINAL.site} target="_blank" rel="noreferrer">
              {ORIGINAL.name}
            </a>{" "}
            by{" "}
            <a href={ORIGINAL.repo} target="_blank" rel="noreferrer">
              {ORIGINAL.author}
            </a>
          </span>
          <button type="button" className="ghost" onClick={() => setAbout(true)}>
            About
          </button>
        </div>
      </header>

      <main className="panel">
        <section className="display card" aria-label="Display and recorder">
          <div className="lcd" role="status" aria-live="polite">
            <span className="lcd-main">{headline}</span>
            <span className="lcd-sub">{detail}</span>
            <span className="lcd-meta">
              {recording && <span className="rec-led" aria-hidden="true" />}
              OCT {octave > 0 ? `+${octave}` : octave}
            </span>
          </div>
          <Scope
            engine={engineRef}
            take={takeRef}
            recording={recordingRef}
            playing={playingRef}
            playhead={() => {
              const ctx = engineRef.current?.ctx;
              return playingRef.current && playDur.current > 0 && ctx ? Math.min(1, Math.max(0, (ctx.currentTime - playT0.current) / playDur.current)) : null;
            }}
          />
          <div className="transport" role="group" aria-label="Recorder">
            <button type="button" className={recording ? "t-btn rec on" : "t-btn rec"} aria-pressed={recording} onClick={() => void onRecord()}>
              <span className="t-icon rec-dot" aria-hidden="true" />
              {recording ? "Stop recording" : "Record"}
            </button>
            <button type="button" className={playing ? "t-btn on" : "t-btn"} disabled={!canPlay} aria-pressed={playing} onClick={() => void onPlay()}>
              <span className={`t-icon ${playing ? "stop" : "play"}`} aria-hidden="true" />
              {playing ? "Stop" : "Play take"}
            </button>
            <button type="button" className="t-btn" onClick={panic} title="Silence every voice and stop recording or playback">
              <span className="t-icon stop" aria-hidden="true" />
              All off
            </button>
            <button type="button" className="t-btn" disabled={!canExport} onClick={onExport}>
              <span className="t-icon down" aria-hidden="true" />
              WAV
            </button>
          </div>
        </section>

        <section className="dial-card card" aria-label="Chord">
          <ChordDial value={chord} onChange={chooseChord} root={pressed} sounding={anySinging} />
        </section>

        <section className="keys-card card" aria-label="Keyboard">
          <div className="card-head">
            <h2>Keys</h2>
            <span className="hint">{narrow ? octaveText : `${octaveText} · one key sings the whole chord, then the next syllable`}</span>
            <div className="oct" role="group" aria-label="Octave">
              <button type="button" className="ghost sq" aria-label="Octave down (Z)" disabled={octave <= -2} onClick={() => shiftOctave(-1)}>
                −
              </button>
              <span className="oct-val" aria-hidden="true">
                {octave > 0 ? `+${octave}` : octave}
              </span>
              <button type="button" className="ghost sq" aria-label="Octave up (X)" disabled={octave >= 2} onClick={() => shiftOctave(1)}>
                +
              </button>
            </div>
          </div>
          <Piano
            base={base}
            notes={keyCount}
            down={down}
            onDown={(m, event) => {
              if (event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              pointers.current.set(event.pointerId, m);
              press(m, 104);
            }}
          />
        </section>

        <section className="voices card" aria-label="Choir">
          <div className="card-head">
            <h2>Choir</h2>
            <span className="hint">{narrow ? "each head sings its voice" : "each head sings its own voice: mouth, pitch, breath"}</span>
          </div>
          <StageBoundary>
            <Suspense fallback={<div className="stage" aria-hidden="true" />}>
              <ChoirStage engine={engineRef} colors={VOICE_COLORS} reduced={reducedMotion} />
            </Suspense>
          </StageBoundary>
          <div className="strips" ref={stripsRef}>
            {VOICE_NAMES.map((name, i) => (
              <div key={name} className={slots[i] != null ? "strip on" : "strip"} style={{ "--c": VOICE_COLORS[i] } as React.CSSProperties}>
                <div className="meter" ref={(el) => void (meterRefs.current[i] = el)} aria-hidden="true">
                  {Array.from({ length: 10 }, (_, k) => (
                    <i key={k} style={{ "--k": (10 - k) / 10 } as React.CSSProperties} />
                  ))}
                </div>
                <span className="strip-note">{slots[i] != null ? midiName(slots[i]) : "—"}</span>
                <span className="strip-name">{name}</span>
                <span className="led" aria-hidden="true" />
              </div>
            ))}
          </div>
          <p className="sr-only" aria-live="polite">
            {anySinging ? slots.map((n, i) => (n == null ? null : `${VOICE_NAMES[i]} ${midiName(n)}`)).filter(Boolean).join(", ") : ""}
          </p>
        </section>

        <section className="words card" aria-label="Words">
          <div className="card-head">
            <h2>Words</h2>
            <span className="hint">one syllable per key</span>
          </div>
          <div className="row">
            <label className="row-label" htmlFor="choir-lyrics">
              Lyrics
            </label>
            <input
              id="choir-lyrics"
              className="lyric-input"
              spellCheck={false}
              autoComplete="off"
              value={lyrics}
              placeholder="ah, oo, hallelujah"
              onChange={(e) => {
                const text = e.target.value;
                lyricsRef.current = text;
                const syls = lyricsToSyllables(text);
                if (model.current) {
                  model.current.syllables = syls;
                  model.current.cursor = 0;
                }
                setLyrics(text);
                setSyllables(syls);
                setCursor(0);
              }}
            />
          </div>
          <div className="row">
            <span className="row-label" id="choir-next">
              Next
            </span>
            <div className="syllables" role="group" aria-labelledby="choir-next">
              {syllables.map((syl, i) => (
                <button
                  key={`${syl.text}-${i}`}
                  type="button"
                  className={`syl${i === nowIndex ? " now" : ""}${i === cursor && i !== nowIndex ? " next" : ""}`}
                  aria-current={i === cursor ? "step" : undefined}
                  aria-label={`${syl.text || "held"}${i === cursor ? ", sung next" : ""}`}
                  onClick={() => {
                    if (model.current) model.current.cursor = i;
                    setCursor(i);
                  }}
                >
                  {syl.text || "·"}
                </button>
              ))}
              {!syllables.length && <span className="hint">No words: the keys sing “ah”.</span>}
            </div>
          </div>
          <div className="row">
            <span className="row-label">MIDI</span>
            <button type="button" className={midi === "on" ? "chip-btn on" : "chip-btn"} onClick={() => void toggleMidi()} aria-pressed={midi === "on"}>
              {midi === "on" ? "On" : "Connect"}
            </button>
            <span className="hint midi-state">{midiLabel}</span>
          </div>
        </section>
      </main>

      <footer className="choir-foot">
        <p>
          Every sound is simulated: lungs, vocal folds and a vocal tract, four times over. The voice is{" "}
          <a href={ORIGINAL.site} target="_blank" rel="noreferrer">
            {ORIGINAL.name}
          </a>{" "}
          by{" "}
          <a href={ORIGINAL.repo} target="_blank" rel="noreferrer">
            {ORIGINAL.author}
          </a>{" "}
          (MIT). {REMIX.name} is a remix in{" "}
          <a href={REMIX.repo} target="_blank" rel="noreferrer">
            {REMIX.author}’s fork
          </a>
          .
        </p>
      </footer>

      <AboutDialog open={about} onClose={() => setAbout(false)} />
    </div>
  );
}

/** Credits: the original first, this remix second. A native modal dialog (focus trap, Escape). */
function AboutDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", ""); // no <dialog> support: shown in place, Close still works
    }
    if (!open && d.open) {
      if (typeof d.close === "function") d.close();
      else d.removeAttribute("open");
    }
  }, [open]);
  return (
    <dialog ref={ref} className="about" aria-labelledby="choir-about-title" onClose={onClose}
      onClick={(e) => {
        // the backdrop: a click on the dialog element itself, outside its box (its padding is inside)
        const r = ref.current?.getBoundingClientRect();
        if (e.target === ref.current && r && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) onClose();
      }}
    >
      <h2 id="choir-about-title">About Choir 95</h2>
      <p>One key sings a chord on four copies of the CHIMERA voice (bass, tenor, alto and soprano), each its own simulated airway.</p>
      <p>
        <strong>
          {ORIGINAL.name} is by {ORIGINAL.author}
        </strong>
        : the engine, the voice and the full instrument.{" "}
        <a href={ORIGINAL.repo} target="_blank" rel="noreferrer">
          Source on GitHub
        </a>{" "}
        ·{" "}
        <a href={ORIGINAL.site} target="_blank" rel="noreferrer">
          chimera.audio
        </a>
      </p>
      <p>
        {REMIX.name} is a remix in {REMIX.author}’s fork, MIT like the original.{" "}
        <a href={REMIX.repo} target="_blank" rel="noreferrer">
          The fork on GitHub
        </a>
      </p>
      <form method="dialog" className="about-actions" onSubmit={(e) => {
        e.preventDefault();
        onClose();
      }}>
        <button type="submit" className="t-btn">
          Close
        </button>
      </form>
    </dialog>
  );
}
