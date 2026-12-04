/**
 * The choir on stage: CHIMERA's 3D head (src/ui/render/anatomy3d.ts, the face screen's "3D" view)
 * once per voice, bass to soprano, each standing over its voice strip and driven by its own
 * airway's telemetry: the tongue, jaw, lips and soft palate as the voice shapes them, the brows
 * and the chin with its pitch, the cheeks with the air held behind the lips, the folds, pressure
 * and airflow in the airway, and the shoulders with the lungs. A quiet voice dims and holds its
 * last shape; the singers in the chord light up.
 *
 * Light on purpose: one WebGL renderer draws the four heads into four viewports of the visible
 * canvas, all on the GPU: a quiet head dims through its line materials' colour and the phosphor
 * glow is a GPU pass (glow3d.ts). Nothing is copied out of WebGL: a `drawImage(glCanvas)` into a
 * 2D canvas made the page wait for the GPU and read the pixels back (~370 ms a frame on a
 * software 2D canvas, seconds under load, keys and timers held up behind it). The heads share
 * their line materials, the pixel ratio is capped, and nothing is drawn while no
 * voice sounds (or the stage is scrolled away, or the tab is hidden: the voices then stop sending
 * telemetry too). This module brings three.js with it, so the page loads it lazily.
 */
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { Anatomy3D } from "../render/anatomy3d.ts";
import { Beams, beamMaterials } from "../render/beams3d.ts";
import { GlowPass } from "../render/glow3d.ts";
import { VoiceModel } from "../analysis.ts";
import { NEUTRAL } from "../../wasm/engine.ts";
import { bodyKey, type BodyMix } from "../body.ts";
import { frameLoop } from "../frameLoop.ts";
import type { ViewFlags } from "../render/anatomy.ts";
import { ChoirEngine, CHOIR_SAMPLE_RATE } from "./choirEngine.ts";
import { singerTarget, SingerMotion, stageLayout, type Rect } from "./singers.ts";

/** the face screen's default view, less the measurement labels (as the duet page shows its heads) */
const VIEW: ViewFlags = { pressure: true, particles: true, grid: false, calipers: false };
/** four heads at a phone's 3x would be 9x the pixels for little gain (the duet's two heads cap at 1.5 too) */
const MAX_DPR = 1.5;
/**
 * The stage draws at most this often: telemetry arrives about 40 times a second, and four heads
 * cost about 7 ms of main thread a frame on a desktop (Anatomy3D.update about 1.1 ms each, the
 * tract's frame about 0.7 ms each when its shape moved). A phone draws less often.
 */
const FRAME_MS = 1000 / 30;
const PHONE_FRAME_MS = 1000 / 20;
/**
 * And the stage takes at most about this share of the main thread: a frame that cost c ms waits
 * c / SHARE before the next. On a slow machine (software WebGL, an old phone) the heads step
 * slower rather than slow the keys, the dial and the meters down.
 */
const SHARE = 0.25;
/** the longest the stage waits for the GPU to finish a frame before it draws the next anyway */
const FENCE_MS = 1000;

interface Singer {
  head: Anatomy3D;
  shoulders: Beams;
  motion: SingerMotion;
  body: BodyMix;
  color: string;
  model: VoiceModel | null;
  rect: Rect;
  /** the head's lines are up to date with its voice (a quiet, settled singer is drawn again as it was) */
  fresh: boolean;
}

/**
 * The singer's shoulders and robe, in the voice's colour: each shoulder's line out from the neck,
 * falling to the arm, and the robe's V neckline in front. They rise with the lungs' pressure.
 */
function drawShoulders(B: Beams, head: Anatomy3D, model: VoiceModel, color: string, breath: number): void {
  const k = model.tract.scale;
  const n = head.neckBase(model);
  const lift = 0.5 * k * breath;
  const top = n.y + 1.6 * k + lift;
  const P: number[] = [];
  const flush = (w: number, alpha: number, hot = false) => {
    B.line(P, P.length / 3, color, w, { alpha, hot });
    P.length = 0;
  };
  B.begin();
  for (const s of [1, -1]) {
    // the shoulder: from the side of the neck out over the joint and down the arm
    for (let i = 0; i <= 20; i++) {
      const u = i / 20;
      const z = s * (0.8 * n.half + 13 * k * u);
      const y = top - 1.3 * k * u - 9 * k * Math.max(0, u - 0.62) ** 2 * 6;
      P.push(n.x - 0.8 * k * u, y, z);
    }
    flush(1.3, 0.85, true);
    // the robe's neckline: from the neck's side round to a V at the breastbone
    for (let i = 0; i <= 10; i++) {
      const u = i / 10;
      P.push(n.x + (n.front - n.x + 0.4 * k + 0.2 * k * breath) * Math.sin((u * Math.PI) / 2), top - 0.2 * k - 3.6 * k * u * u, s * 0.8 * n.half * (1 - u));
    }
    flush(1.05, 0.7);
  }
  B.end();
}

export default function ChoirStage({ engine, colors, reduced }: { engine: React.RefObject<ChoirEngine | null>; colors: readonly string[]; reduced: boolean }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const wrap = wrapRef.current!;
    // the visible canvas, one per mount: unmounting forces its context lost (browsers allow few),
    // and a canvas keeps its context for good, so a remount (StrictMode's, a new palette) makes another
    const canvas = document.createElement("canvas");
    wrap.append(canvas);
    let lost = false;
    let gl: THREE.WebGLRenderer;
    try {
      // antialiased in the glow's scene target, not here (the canvas only gets the composite)
      gl = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: "low-power" });
    } catch {
      canvas.remove();
      setFailed(true);
      return;
    }
    // the palette's sRGB values go straight through, as on the face screen
    gl.outputColorSpace = THREE.LinearSRGBColorSpace;
    gl.setClearColor(0x000000, 1);
    gl.autoClear = false;
    // a GPU reset: the stage goes (the strips stay), and the voices stop sending what it drew
    const onLost = () => {
      lost = true;
      engine.current?.setTelemetry(false);
      setFailed(true);
    };
    canvas.addEventListener("webglcontextlost", onLost);
    const materials = beamMaterials();
    const glow = new GlowPass(2, 0.75);
    const models = new Map<string, VoiceModel>();
    const modelFor = (body: BodyMix, rate: number): VoiceModel => {
      const key = `${bodyKey(body)}@${rate}`;
      let m = models.get(key);
      if (!m) models.set(key, (m = new VoiceModel(body, rate)));
      return m;
    };
    const singers: Singer[] = ChoirEngine.bodies.map((body, i) => {
      const head = new Anatomy3D({ materials });
      head.centred = true;
      const shoulders = new Beams(materials);
      head.scene.add(shoulders.group);
      return { head, shoulders, motion: new SingerMotion(), body, color: colors[i], model: null, rect: { x: 0, y: 0, w: 1, h: 1 }, fresh: false };
    });

    const pose = (s: Singer) => {
      if (!s.model) return;
      const p = s.head.poses(s.model);
      const cam = s.head.camera;
      // the face screen's three-quarter view, a little closer and lower: a bust, shoulders in
      const target = p.target.clone();
      target.y -= 1.6 * s.model.tract.scale;
      cam.position.copy(p.home).sub(p.target).multiplyScalar(0.98).add(target);
      cam.lookAt(target);
      cam.updateMatrixWorld();
    };

    let w = 0, h = 0, dpr = 1, dirty = true;
    const maxDpr = () => Math.min(MAX_DPR, window.devicePixelRatio || 1);
    const fit = () => {
      const b = wrap.getBoundingClientRect();
      dpr = maxDpr();
      w = Math.floor(b.width);
      h = Math.floor(b.height);
      gl.setPixelRatio(dpr);
      gl.setSize(Math.max(1, w), Math.max(1, h), false);
      glow.setSize(canvas.width, canvas.height, dpr);
      const gap = parseFloat(getComputedStyle(wrap).getPropertyValue("--strip-gap")) || 8;
      stageLayout(w, h, singers.length, gap).forEach(({ rect, facing }, i) => {
        const s = singers[i];
        s.rect = rect;
        s.head.facing = facing;
        s.head.resize(rect.w, rect.h);
        s.shoulders.setResolution(rect.w, rect.h);
        pose(s);
      });
      dirty = true;
    };
    const ro = new ResizeObserver(fit);
    ro.observe(wrap);

    // the voices send their airways' state only while someone can see it
    let onScreen = true;
    const io = new IntersectionObserver((entries) => {
      onScreen = entries[entries.length - 1]?.isIntersecting ?? true;
      if (!onScreen) engine.current?.setTelemetry(false);
    });
    io.observe(wrap);
    const onVisibility = () => {
      if (document.hidden) engine.current?.setTelemetry(false);
      else dirty = true;
    };
    document.addEventListener("visibilitychange", onVisibility);

    const phone = matchMedia("(max-width: 639.98px), (pointer: coarse)");
    let last = performance.now();
    let lastDraw = 0;
    /** what a frame has cost lately (ms, smoothed) */
    let cost = 0;
    /**
     * The GPU's share of a frame. Nothing waits for the GPU any more, so a fence after each frame
     * is polled at the next animation frame: done by then, the GPU kept up and the frame cost its
     * main-thread time; not yet, no new frame is queued behind it, and what the GPU ran over (to
     * the last frame that still saw it unfinished) is added to the frame's cost. A software or slow GPU (whose work competes with the audio
     * threads for the CPU) so steps the heads slower, as the read-back used to make it.
     */
    const glc = gl.getContext() as WebGL2RenderingContext;
    const fences = typeof glc.fenceSync === "function";
    let fence: WebGLSync | null = null;
    let fenceAt = 0;
    let fenceCpu = 0;
    /** when the fence was last seen unfinished (a frame time), 0 if it never was */
    let fencePendingAt = 0;
    const settle = (ms: number) => {
      cost = cost ? cost + 0.2 * (ms - cost) : ms;
    };
    let elapsedSinceDraw = 0;
    let wasReduced = reducedRef.current;
    const frame = (now: number) => {
      if (lost) return;
      const step = Math.min(0.5, (now - last) / 1000);
      last = now;
      // moved to a screen of another density
      if (maxDpr() !== dpr) fit();
      const eng = engine.current;
      if (eng && onScreen && !document.hidden) eng.setTelemetry(true);
      const reducedNow = reducedRef.current;
      if (reducedNow !== wasReduced) {
        // the setting changed: faces back to rest (not frozen mid-blink or mid-nod), and redraw
        wasReduced = reducedNow;
        for (const s of singers) s.head.resetMotion();
        dirty = true;
      }
      const rate = eng?.ready ? eng.voiceRate : CHOIR_SAMPLE_RATE;
      const targets = singers.map((s, i) => {
        const t = singerTarget(eng?.voiceTelemetry(i) ?? null, now);
        s.motion.step(t, step, reducedNow);
        return t;
      });
      elapsedSinceDraw += step;
      if (fence) {
        // (waited for at most FENCE_MS: a fence that never signals must not freeze the stage)
        if (glc.clientWaitSync(fence, 0, 0) === glc.TIMEOUT_EXPIRED && now - fenceAt < FENCE_MS) {
          fencePendingAt = now;
          return;
        }
        glc.deleteSync(fence);
        fence = null;
        // what the GPU ran over: at least to the last frame that saw it unfinished (not to now: the
        // stage may have been scrolled away or the tab hidden since, with no frames at all)
        settle(fencePendingAt ? fenceCpu + Math.max(0, fencePendingAt - fenceAt) : fenceCpu);
      }
      // nothing sings and nothing settles: the last picture stands
      if (!dirty && !singers.some((s) => s.motion.busy)) return;
      if (!dirty && now - lastDraw < Math.max(phone.matches ? PHONE_FRAME_MS : FRAME_MS, cost / SHARE) - 1) return;
      if (w <= 0 || h <= 0) return;
      lastDraw = now;
      const t0 = performance.now();
      const elapsed = Math.min(0.5, elapsedSinceDraw);
      const dt = Math.min(0.05, elapsed);
      elapsedSinceDraw = 0;

      // the heads into the glow's target, each in its viewport (device px, from the bottom) and
      // scissored to it: three resolves the antialiased target after every render, and the
      // scissor keeps each resolve to its own head (four whole-target copies a frame otherwise)
      const scene = glow.target;
      gl.setScissorTest(false);
      scene.scissorTest = false;
      gl.setRenderTarget(scene);
      gl.clear();
      const H = canvas.height;
      const full = dirty;
      dirty = false;
      singers.forEach((s, i) => {
        const model = modelFor(s.body, rate);
        if (s.model !== model) {
          s.model = model;
          s.fresh = false;
          pose(s);
        }
        const t = targets[i];
        const still = !full && s.fresh && !s.motion.busy;
        // a quiet singer that has settled keeps its lines: drawn again, not rebuilt
        if (!still) {
          const a = t.artic ? VoiceModel.articFromArray(t.artic) : NEUTRAL;
          // reduced motion: the face holds still (no nods, sways, blinks or darting eyes: its clock
          // stops) and the airway's flicker and streams stay off; the tract still takes each sound's shape
          if (!reducedNow) s.head.face.update(t.tele, elapsed);
          s.head.update(model, model.frame(a), a, reducedNow ? null : t.tele, VIEW, reducedNow ? 0 : dt);
          drawShoulders(s.shoulders, s.head, model, s.color, s.motion.breath);
          s.fresh = true;
        }
        const { x, y, w: rw, h: rh } = s.rect;
        const sx = Math.round(x * dpr), sy = Math.round(y * dpr), sw = Math.round(rw * dpr), sh = Math.round(rh * dpr);
        scene.viewport.set(sx, H - sy - sh, sw, sh);
        scene.scissor.set(sx, H - sy - sh, sw, sh);
        scene.scissorTest = true;
        gl.setRenderTarget(scene);
        // a quiet singer dims: its lines' colour scaled (they blend by max over black, so this is
        // the whole head scaled, as a 2D copy at that alpha was)
        const a = s.motion.alpha;
        for (const m of materials) m.color.setScalar(a);
        gl.render(s.head.scene, s.head.camera);
      });
      for (const m of materials) m.color.setScalar(1);
      glow.composite(gl);
      // what the main thread spent submitting the frame (the GPU's share runs on without it)
      const spent = performance.now() - t0;
      if (fences) {
        fence = glc.fenceSync(glc.SYNC_GPU_COMMANDS_COMPLETE, 0);
        glc.flush();
        fenceAt = t0;
        fenceCpu = spent;
        fencePendingAt = 0;
      }
      if (!fence) settle(spent);
    };
    const stop = frameLoop(wrap, frame);

    return () => {
      stop();
      ro.disconnect();
      io.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      canvas.removeEventListener("webglcontextlost", onLost);
      engine.current?.setTelemetry(false);
      for (const s of singers) {
        s.head.dispose();
        s.shoulders.dispose();
      }
      for (const m of materials) m.dispose();
      for (const m of models.values()) m.dispose();
      glow.dispose();
      if (fence && !lost) glc.deleteSync(fence);
      gl.dispose();
      // browsers allow few live WebGL contexts: give this one back now, not at garbage collection
      gl.forceContextLoss();
      canvas.remove();
    };
  }, [engine, colors]);

  if (failed) return null;
  return (
    // the canvas is the effect's own (see there)
    <div ref={wrapRef} className="stage" role="img" aria-label="The choir: four CHIMERA heads, bass, tenor, alto and soprano, each shaping the sound of its own voice" />
  );
}
