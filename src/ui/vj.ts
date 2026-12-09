// VJ stage: a full-screen WebGL output that blends both games following the
// crossfader, with audio-reactive CRT warp, chroma split and scanlines.
// Put it on a second monitor/projector with the browser's fullscreen.
import { Engine } from "../audio/engine";
import { h } from "../util";

const VERT = `
attribute vec2 p;
varying vec2 uv;
void main() { uv = p * 0.5 + 0.5; uv.y = 1.0 - uv.y; gl_Position = vec4(p, 0.0, 1.0); }`;

const FRAG = `
precision mediump float;
varying vec2 uv;
uniform sampler2D ta, tb;
uniform float xf, bass, high, time, mode, aspect;
vec2 warp(vec2 u, float k) {
  vec2 c = u - 0.5;
  return 0.5 + c * (1.0 + k * dot(c, c));
}
vec3 samp(sampler2D t, vec2 u, float split) {
  if (u.x < 0.0 || u.x > 1.0 || u.y < 0.0 || u.y > 1.0) return vec3(0.0);
  float r = texture2D(t, u + vec2(split, 0.0)).r;
  float g = texture2D(t, u).g;
  float b = texture2D(t, u - vec2(split, 0.0)).b;
  return vec3(r, g, b);
}
void main() {
  // Fit the 256x240 picture into the screen.
  vec2 u = uv;
  float target = 256.0 / 240.0;
  if (aspect > target) u.x = (u.x - 0.5) * aspect / target + 0.5;
  else u.y = (u.y - 0.5) * target / aspect + 0.5;
  float zoom = 1.0 - bass * 0.06;
  u = (u - 0.5) * zoom + 0.5;
  u = warp(u, 0.12 + bass * 0.25);
  float split = 0.002 + bass * 0.012;
  vec3 a = samp(ta, u, split);
  vec3 b = samp(tb, u + vec2(sin(time * 0.7 + u.y * 8.0) * high * 0.01, 0.0), split);
  vec3 col;
  if (mode < 0.5) {
    col = mix(a, b, xf);
  } else if (mode < 1.5) {
    // Wipe: a diagonal seam that follows the crossfader.
    float seam = (u.x + u.y * 0.35) / 1.35;
    float e = smoothstep(xf - 0.01, xf + 0.01, 1.0 - seam);
    col = mix(a, b, e);
    col += vec3(1.0, 0.75, 0.3) * (1.0 - smoothstep(0.0, 0.006, abs(1.0 - seam - xf))) * step(0.01, xf) * step(xf, 0.99);
  } else {
    // Key: the brighter of the two, weighted by the crossfader.
    vec3 wa = a * (1.0 - xf) * 1.4, wb = b * xf * 1.4;
    col = max(wa, wb) + abs(wa - wb) * 0.25;
  }
  float scan = 0.82 + 0.18 * sin(u.y * 240.0 * 3.14159);
  col *= scan;
  float v = smoothstep(0.85, 0.35, length(uv - 0.5));
  col *= mix(0.55, 1.0, v);
  col += vec3(0.08, 0.02, 0.1) * bass;
  gl_FragColor = vec4(col, 1.0);
}`;

export class VjStage {
  readonly el: HTMLElement;
  private canvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext | null;
  private tex: WebGLTexture[] = [];
  private u: Record<string, WebGLUniformLocation | null> = {};
  private freq = new Uint8Array(1024);
  private bass = 0;
  private high = 0;
  mode = 0;
  open = false;
  private label: HTMLElement;

  constructor(private engine: Engine, private sources: [HTMLCanvasElement, HTMLCanvasElement]) {
    this.canvas = h("canvas.vj-canvas");
    this.label = h("div.vj-label");
    this.el = h(
      "div.vj",
      { hidden: true },
      this.canvas,
      this.label,
      h(
        "div.vj-hint",
        {},
        "V close  -  M mode  -  Shift+V or double-click for fullscreen  -  the crossfader blends the games",
      ),
    );
    this.el.addEventListener("dblclick", () => this.fullscreen());
    this.gl = this.canvas.getContext("webgl", { antialias: false, preserveDrawingBuffer: false });
    if (this.gl) this.init(this.gl);
  }

  private init(gl: WebGLRenderingContext) {
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(p);
    gl.useProgram(p);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(p, "p");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    for (const n of ["ta", "tb", "xf", "bass", "high", "time", "mode", "aspect"]) this.u[n] = gl.getUniformLocation(p, n);
    for (let i = 0; i < 2; i++) {
      const t = gl.createTexture()!;
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.tex.push(t);
    }
    gl.uniform1i(this.u.ta, 0);
    gl.uniform1i(this.u.tb, 1);
  }

  toggle(force?: boolean) {
    this.open = force ?? !this.open;
    this.el.hidden = !this.open;
    if (!this.open && document.fullscreenElement === this.el) document.exitFullscreen().catch(() => {});
  }

  fullscreen() {
    if (!this.open) this.toggle(true);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else this.el.requestFullscreen().catch(() => {});
  }

  cycleMode() {
    this.mode = (this.mode + 1) % 3;
  }

  draw(t: number) {
    if (!this.open || !this.gl) return;
    const gl = this.gl;
    const c = this.canvas;
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.round(c.clientWidth * dpr), hh = Math.round(c.clientHeight * dpr);
    if (c.width !== w || c.height !== hh) {
      c.width = w;
      c.height = hh;
    }
    gl.viewport(0, 0, w, hh);
    this.sources.forEach((src, i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.tex[i]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    });
    this.engine.analyser.getByteFrequencyData(this.freq);
    let b = 0, hi = 0;
    for (let i = 1; i < 12; i++) b += this.freq[i];
    for (let i = 200; i < 500; i++) hi += this.freq[i];
    this.bass += ((b / 11 / 255) ** 2 - this.bass) * 0.35;
    this.high += (hi / 300 / 255 - this.high) * 0.2;
    gl.uniform1f(this.u.xf, (this.engine.xfader + 1) / 2);
    gl.uniform1f(this.u.bass, this.bass);
    gl.uniform1f(this.u.high, this.high);
    gl.uniform1f(this.u.time, t / 1000);
    gl.uniform1f(this.u.mode, this.mode);
    gl.uniform1f(this.u.aspect, w / hh);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    this.label.textContent = `CROSSBANK  ${["BLEND", "WIPE", "KEY"][this.mode]}  ${this.engine.masterBpm.toFixed(1)} BPM`;
  }
}
