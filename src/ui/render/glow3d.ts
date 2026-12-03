/**
 * The phosphor glow (vector.ts's Glow) on the GPU, for a three.js renderer that draws into its own
 * visible canvas: the scene goes into a full-size target, a quarter-size copy is blurred
 * (separable Gaussian, two passes) and screened back over it, `1 - (1 - base)(1 - alpha·glow)`.
 *
 * Why not Glow on a 2D canvas: copying a WebGL canvas into a 2D one (`drawImage(glCanvas)`) makes
 * the browser wait for the GPU and read the pixels back. On a software or hybrid 2D canvas that
 * took ~370 ms a frame on Choir 95's stage (seconds under load), and held up keys and timers.
 */
import * as THREE from "three";

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

/** a 4×4 box: four bilinear taps one source texel either side of the quarter pixel's centre */
const DOWN = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 texel;
varying vec2 vUv;
void main() {
  vec4 c = texture2D(tSrc, vUv + texel * vec2(-1.0, -1.0)) + texture2D(tSrc, vUv + texel * vec2(1.0, -1.0))
         + texture2D(tSrc, vUv + texel * vec2(-1.0, 1.0)) + texture2D(tSrc, vUv + texel * vec2(1.0, 1.0));
  gl_FragColor = vec4(0.25 * c.rgb, 1.0);
}`;

/** one direction of a 9-tap Gaussian */
const BLUR = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 step;
uniform float w[5];
varying vec2 vUv;
void main() {
  vec3 c = w[0] * texture2D(tSrc, vUv).rgb;
  for (int k = 1; k < 5; k++) {
    vec2 o = step * float(k);
    c += w[k] * (texture2D(tSrc, vUv + o).rgb + texture2D(tSrc, vUv - o).rgb);
  }
  gl_FragColor = vec4(c, 1.0);
}`;

/** screen, not add: the halo brightens round a line without bleaching the line itself */
const COMPOSITE = /* glsl */ `
uniform sampler2D tBase;
uniform sampler2D tGlow;
uniform float alpha;
varying vec2 vUv;
void main() {
  vec3 base = texture2D(tBase, vUv).rgb;
  vec3 glow = texture2D(tGlow, vUv).rgb;
  gl_FragColor = vec4(1.0 - (1.0 - base) * (1.0 - alpha * glow), 1.0);
}`;

/** Gaussian weights for taps 0..4 (normalised over the 9 taps); sigma in taps */
export function gaussWeights(sigma: number): number[] {
  const s = Math.max(1e-3, sigma);
  const w = [0, 1, 2, 3, 4].map((k) => Math.exp(-(k * k) / (2 * s * s)));
  const sum = w[0] + 2 * (w[1] + w[2] + w[3] + w[4]);
  return w.map((x) => x / sum);
}

const pass = (fragmentShader: string, uniforms: Record<string, THREE.IUniform>) =>
  new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader, uniforms, depthTest: false, depthWrite: false, blending: THREE.NoBlending, toneMapped: false });

export class GlowPass {
  /** draw the scene here (setRenderTarget), then composite() */
  readonly target: THREE.WebGLRenderTarget;
  private readonly a: THREE.WebGLRenderTarget;
  private readonly b: THREE.WebGLRenderTarget;
  private readonly down: THREE.ShaderMaterial;
  private readonly blur: THREE.ShaderMaterial;
  private readonly comp: THREE.ShaderMaterial;
  private readonly tri: THREE.BufferGeometry;
  private readonly mesh: THREE.Mesh;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.Camera();
  private readonly size = new THREE.Vector2();
  private w = 1;
  private h = 1;
  private sw = 1;
  private sh = 1;

  /** as Glow: `sigma` in CSS px, the halo's `alpha`, blurred at 1/`scale` size */
  constructor(private readonly sigma = 2, alpha = 0.75, private readonly scale = 4) {
    const opts = { depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false } as const;
    // antialiased like the canvas it replaces (the lines are thin)
    this.target = new THREE.WebGLRenderTarget(1, 1, { ...opts, samples: 4 });
    this.a = new THREE.WebGLRenderTarget(1, 1, opts);
    this.b = new THREE.WebGLRenderTarget(1, 1, opts);
    this.down = pass(DOWN, { tSrc: { value: this.target.texture }, texel: { value: new THREE.Vector2() } });
    this.blur = pass(BLUR, { tSrc: { value: null }, step: { value: new THREE.Vector2() }, w: { value: gaussWeights(1) } });
    this.comp = pass(COMPOSITE, { tBase: { value: this.target.texture }, tGlow: { value: this.a.texture }, alpha: { value: alpha } });
    this.tri = new THREE.BufferGeometry();
    this.tri.setAttribute("position", new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.mesh = new THREE.Mesh(this.tri, this.down);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
  }

  /** the drawing buffer's size (device px) and its pixel ratio */
  setSize(w: number, h: number, dpr: number): void {
    this.w = Math.max(1, w);
    this.h = Math.max(1, h);
    this.sw = Math.max(1, Math.round(this.w / this.scale));
    this.sh = Math.max(1, Math.round(this.h / this.scale));
    this.target.setSize(this.w, this.h);
    this.a.setSize(this.sw, this.sh);
    this.b.setSize(this.sw, this.sh);
    (this.down.uniforms.texel.value as THREE.Vector2).set(1 / this.w, 1 / this.h);
    this.blur.uniforms.w.value = gaussWeights((this.sigma * dpr) / this.scale);
  }

  private run(gl: THREE.WebGLRenderer, material: THREE.ShaderMaterial, to: THREE.WebGLRenderTarget | null): void {
    this.mesh.material = material;
    gl.setRenderTarget(to);
    gl.render(this.scene, this.camera);
  }

  /** the target's picture, glowing, onto the canvas */
  composite(gl: THREE.WebGLRenderer): void {
    gl.setScissorTest(false);
    this.run(gl, this.down, this.a);
    const step = this.blur.uniforms.step.value as THREE.Vector2;
    this.blur.uniforms.tSrc.value = this.a.texture;
    step.set(1 / this.sw, 0);
    this.run(gl, this.blur, this.b);
    this.blur.uniforms.tSrc.value = this.b.texture;
    step.set(0, 1 / this.sh);
    this.run(gl, this.blur, this.a);
    const size = gl.getSize(this.size);
    gl.setRenderTarget(null);
    gl.setViewport(0, 0, size.x, size.y);
    this.run(gl, this.comp, null);
  }

  dispose(): void {
    for (const t of [this.target, this.a, this.b]) t.dispose();
    for (const m of [this.down, this.blur, this.comp]) m.dispose();
    this.tri.dispose();
  }
}
