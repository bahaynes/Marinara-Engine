// Live player for a "turn" avatar: a drawn head that really turns, blinks and talks.
// The drawings of one slow turn are joined by measured movement (flow), so any angle in between can be shown. Lips and
// jaw are a small mesh carried to the wanted mouth shape before colours are mixed; eyelids are patches.
// Data: homeserver/turnhead/bake.py. WebGL2, no dependencies; the caller owns the frame loop.

export interface TurnHeadData {
  format: "mesh-avatar-turn";
  version: number;
  size: [number, number];
  keys: number;
  pos: number[];
  front: number;
  shapes: string[];
  flow: [number, number];
  mouth: { size: [number, number]; at: [number, number][] };
  eyes: { size: [number, number]; at: [number, number][] };
  mesh: { tri: number[]; inner: number; points: number[][]; open: number[] }[];
  face: [number, number][];
  /** Optional: where brows, lids and mouth corners sit on each drawing (feel.py). Without it the face keeps one feeling. */
  feel?: { at: number[][]; across: number[][]; unit: number[]; narrow: number[] };
}
/** How far parts of the face move, as shares of the distance from eyes to mouth. Up and outwards are positive. */
export interface TurnHeadFeeling {
  browIn: number;
  browMid: number;
  browOut: number;
  browWide: number;
  lidTop: number;
  lidBottom: number;
  corner: number;
  cornerWide: number;
}
/** What to show: turn -1..1 (0 = to the viewer), eyelids 0..1, mouth 0..1 per sound. */
export interface TurnHeadPose {
  turn: number;
  lids: number;
  ah: number;
  oh: number;
  ee: number;
  feel?: TurnHeadFeeling;
}
/** Reads one file of the avatar by name. */
export type TurnHeadFiles = (name: string) => Promise<Blob>;

const QUAD = `#version 300 es
out vec2 uv; void main(){ vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2); uv=p; gl_Position=vec4(p*2.-1.,0.,1.); }`;
const FACE = `#version 300 es
precision highp float; precision highp sampler2DArray;
in vec2 uv; out vec4 o; uniform sampler2DArray keys,eyes; uniform int j; uniform vec2 size,eyeAt,eyeSize; uniform vec3 lid;
void main(){ o=texture(keys,vec3(uv,j)); vec2 p=(uv*size-eyeAt)/eyeSize;
 if(lid.x+lid.y+lid.z>0.&&all(greaterThan(p,vec2(0)))&&all(lessThan(p,vec2(1)))){ vec4 a=texture(eyes,vec3(p,j*3)),b=texture(eyes,vec3(p,j*3+1)),c=texture(eyes,vec3(p,j*3+2));
  o.rgb+=a.a*(lid.x*(a.rgb-o.rgb)+lid.y*(b.rgb-o.rgb)+lid.z*(c.rgb-o.rgb)); } }`;
const LIPS_V = `#version 300 es
precision highp float; precision highp sampler2D;
uniform sampler2D points; uniform int base,inner; uniform float share[9]; uniform vec2 size;
layout(location=0) in float index; out vec2 at[9]; out vec2 here; flat out float inside;
void main(){ vec2 t=vec2(0); for(int s=0;s<9;s++){ at[s]=texelFetch(points,ivec2(int(index),base+s),0).xy; t+=share[s]*at[s]; }
 here=t; inside=gl_VertexID<inner*3?1.:0.; gl_Position=vec4((t+.5)/size*2.-1.,0.,1.); }`;
const LIPS_F = `#version 300 es
precision highp float; precision highp sampler2DArray;
in vec2 at[9]; in vec2 here; flat in float inside; out vec4 o; uniform sampler2DArray keys,mouths; uniform int j; uniform float share[9],open[9]; uniform vec2 size,mouthAt,mouthSize;
void main(){ vec2 m=(here+.5-mouthAt)/mouthSize; if(any(lessThan(m,vec2(0)))||any(greaterThan(m,vec2(1)))) discard;
 float k=texture(mouths,vec3(m,j*9+8)).r; if(k<.002) discard; vec4 c=vec4(0); float n=0.;
 for(int s=0;s<9;s++){ if(share[s]<.001) continue; float h=share[s]*(inside>.5?(open[s]+.01)*4.:1.); vec2 p=at[s]+.5;
  c+=h*(s==0?texture(keys,vec3(p/size,j)):texture(mouths,vec3((p-mouthAt)/mouthSize,j*9+s-1))); n+=h; }
 o=mix(texture(keys,vec3((here+.5)/size,j)),c/n,k); }`;
const TURN = `#version 300 es
precision highp float; precision highp sampler2DArray;
in vec2 uv; out vec4 o; uniform sampler2D a,b; uniform sampler2DArray flow,hard; uniform int i; uniform float t; uniform vec2 size; uniform vec4 view; uniform vec3 fade; uniform bool feel; uniform vec4 spotA[12],spotB[12]; uniform vec2 reachA[12],reachB[12];
vec2 bend(vec2 p,vec4 spot[12],vec2 reach[12]){ if(!feel) return p; vec2 d=vec2(0); float all=0.;
 for(int k=0;k<12;k++){ vec2 q=(p-spot[k].xy)/reach[k]; float w=exp(-dot(q,q)); d+=w*spot[k].zw; all+=w; } return p-d/max(1.,all); }
vec4 cubic(sampler2D s,vec2 p){ vec2 q=p-.5,f=fract(q); q-=f; vec2 w0=f*(-.5+f*(1.-.5*f)),w1=1.+f*f*(-2.5+1.5*f),w2=f*(.5+f*(2.-1.5*f)),w3=f*f*(-.5+.5*f),w=w1+w2;
 vec2 p0=(q-.5)/size,p3=(q+2.5)/size,p1=(q+.5+w2/w)/size;
 vec4 c=texture(s,vec2(p1.x,p0.y))*w.x*w0.y+texture(s,vec2(p0.x,p1.y))*w0.x*w.y+texture(s,p1)*w.x*w.y+texture(s,vec2(p3.x,p1.y))*w3.x*w.y+texture(s,vec2(p1.x,p3.y))*w.x*w3.y;
 float n=w.x*w0.y+w0.x*w.y+w.x*w.y+w3.x*w.y+w.x*w3.y; return clamp(c/n,0.,1.); }
void main(){ vec2 p=view.xy+vec2(uv.x,1.-uv.y)*view.zw; if(any(lessThan(p,vec2(0)))||any(greaterThan(p,size))){ o=vec4(0); return; }
 vec4 f=texture(flow,vec3(p/size,i)); float h=texture(hard,vec3(p/size,i)).r,q=1.-t;
 vec4 A=cubic(a,bend(p-q*t*f.xy+t*t*f.zw,spotA,reachA)),B=cubic(b,bend(p+q*q*f.xy-t*q*f.zw,spotB,reachB)); o=mix(A,B,mix(t,clamp((t-.35)/.3,0.,1.),h)); o.rgb=min(o.rgb,vec3(o.a));
 if(fade.z>0.){ float k=smoothstep(0.,fade.x,min(p.x-max(view.x,0.),min(view.x+view.z,size.x)-p.x))*smoothstep(0.,fade.y,fade.z-p.y); o*=k; } }`;

function program(gl: WebGL2RenderingContext, vs: string, fs: string) {
  const p = gl.createProgram()!;
  for (const [kind, text] of [
    [gl.VERTEX_SHADER, vs],
    [gl.FRAGMENT_SHADER, fs],
  ] as const) {
    const s = gl.createShader(kind)!;
    gl.shaderSource(s, text);
    gl.compileShader(s);
    gl.attachShader(p, s);
    gl.deleteShader(s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const why = (gl.getAttachedShaders(p) ?? []).map((s) => gl.getShaderInfoLog(s)).join("\n");
    throw new Error(`turn head shader: ${gl.getProgramInfoLog(p)} ${why}`);
  }
  const cache = new Map<string, WebGLUniformLocation | null>();
  return {
    p,
    u: (name: string) => {
      if (!cache.has(name)) cache.set(name, gl.getUniformLocation(p, name));
      return cache.get(name)!;
    },
  };
}

/** Framing as shares of the drawing: from `top` to `bottom`, never narrower than `narrow`; soft edges `side` and `foot`. */
export const TURN_FRAME = { top: 0.048, bottom: 0.745, narrow: 0.875, side: 0.07, foot: 0.096 };
/** How far around each point the face follows, sideways and up, in the same shares. */
const REACH = { brow: [0.24, 0.2], lid: [0.22, 0.1], corner: [0.27, 0.22] } as const;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
/** Adds the two neighbouring levels of a dial to `out`; returns what is left for rest. */
function levels(value: number, first: number, count: number, share: number, out: Float32Array) {
  const x = clamp(value) * count,
    i = Math.floor(x),
    f = x - i;
  if (i > 0) out[first + i - 1] += share * (i < count ? 1 - f : 1);
  if (i < count) out[first + i] += share * f;
  return i > 0 ? 0 : share * (1 - f);
}

/** Optional data that does not fit is left out; the head still plays. */
function feelFits({ feel, keys }: TurnHeadData) {
  const fits = (list: unknown, width: number) =>
    Array.isArray(list) &&
    list.length === keys &&
    list.every((row) => {
      const v = width ? row : [row];
      return Array.isArray(v) && v.length === (width || 1) && v.every(Number.isFinite);
    });
  return (
    !!feel &&
    fits(feel.at, 24) &&
    fits(feel.across, 2) &&
    fits(feel.unit, 0) &&
    fits(feel.narrow, 0) &&
    [...feel.unit, ...feel.narrow].every((v) => v > 0)
  );
}

/** Picture files are opaque: colour above, transparency below, so no browser touches the colours. */
async function pixels(blob: Blob) {
  const image = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  context.drawImage(image, 0, 0);
  image.close();
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

export class TurnHead {
  readonly data: TurnHeadData;
  private gl: WebGL2RenderingContext;
  private programs: ReturnType<typeof program>[] = [];
  private textures: WebGLTexture[] = [];
  private frames: WebGLFramebuffer[] = [];
  private buffers: WebGLBuffer[] = [];
  private lips: WebGLVertexArrayObject[] = [];
  private empty!: WebGLVertexArrayObject;
  private share = new Float32Array(9);
  private lid = new Float32Array(3);
  private spots = new Float32Array(48);
  private reach = new Float32Array(24);

  private constructor(gl: WebGL2RenderingContext, data: TurnHeadData) {
    this.gl = gl;
    this.data = data;
  }

  static async load(gl: WebGL2RenderingContext, files: TurnHeadFiles, signal?: AbortSignal): Promise<TurnHead> {
    const data = JSON.parse(await (await files("turn.json")).text()) as TurnHeadData;
    if (data.format !== "mesh-avatar-turn" || data.version !== 1)
      throw new Error("not a turn avatar this player knows");
    if (data.feel && !feelFits(data)) delete data.feel;
    const head = new TurnHead(gl, data);
    try {
      await head.fill(files, signal);
    } catch (error) {
      head.destroy();
      throw error;
    }
    return head;
  }

  private texture(target: number, filter: number) {
    const gl = this.gl,
      t = gl.createTexture()!;
    this.textures.push(t);
    gl.bindTexture(target, t);
    for (const [k, v] of [
      [gl.TEXTURE_MIN_FILTER, filter],
      [gl.TEXTURE_MAG_FILTER, filter],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
    ] as const)
      gl.texParameteri(target, k, v);
    return t;
  }

  private async fill(files: TurnHeadFiles, signal?: AbortSignal) {
    const gl = this.gl,
      d = this.data,
      [W, H] = d.size,
      [mw, mh] = d.mouth.size,
      [ew, eh] = d.eyes.size,
      [fw, fh] = d.flow,
      n = d.keys,
      A = gl.TEXTURE_2D_ARRAY;
    this.programs = [program(gl, QUAD, FACE), program(gl, LIPS_V, LIPS_F), program(gl, QUAD, TURN)];
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    const keys = this.texture(A, gl.LINEAR);
    gl.texStorage3D(A, 1, gl.RGBA8, W, H, n);
    const mouths = this.texture(A, gl.LINEAR);
    gl.texStorage3D(A, 1, gl.RGBA8, mw, mh, n * 9);
    const eyes = this.texture(A, gl.LINEAR);
    gl.texStorage3D(A, 1, gl.RGBA8, ew, eh, n * 3);
    /** One cell of a picture sheet with its transparency (below it, or in another cell) as a texture layer. */
    const put = (
      texture: WebGLTexture,
      layer: number,
      image: ImageData,
      x0: number,
      w: number,
      h: number,
      ax: number,
      ay: number,
    ) => {
      const out = new Uint8Array(w * h * 4),
        s = image.data,
        row = image.width * 4;
      for (let y = 0, o = 0; y < h; y++)
        for (let x = 0, p = y * row + x0 * 4, q = (y + ay) * row + ax * 4; x < w; x++, o += 4, p += 4, q += 4) {
          out[o] = s[p];
          out[o + 1] = s[p + 1];
          out[o + 2] = s[p + 2];
          out[o + 3] = s[q + 1];
        }
      gl.bindTexture(A, texture);
      gl.texSubImage3D(A, 0, 0, 0, layer, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
    };
    const name = (kind: string, j: number) => `${kind}${String(j).padStart(2, "0")}.webp`;
    let next = 0;
    const worker = async () => {
      while (next < n) {
        const j = next++;
        const [key, mouth, eye] = await Promise.all(
          (["key", "mouth", "eyes"] as const).map(async (kind) => pixels(await files(name(kind, j)))),
        );
        if (signal?.aborted) throw new DOMException("aborted", "AbortError");
        put(keys, j, key, 0, W, H, 0, H);
        for (let s = 0; s < 9; s++) put(mouths, j * 9 + s, mouth, s * mw, mw, mh, s * mw, mh);
        for (let s = 0; s < 3; s++) put(eyes, j * 3 + s, eye, s * ew, ew, eh, 3 * ew, 0);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    const raw = await (await files("flow.bin")).arrayBuffer(),
      half = fw * fh * 4 * (n - 1);
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    this.texture(A, gl.LINEAR);
    gl.texStorage3D(A, 1, gl.RGBA16F, fw, fh, n - 1);
    gl.texSubImage3D(A, 0, 0, 0, 0, fw, fh, n - 1, gl.RGBA, gl.HALF_FLOAT, new Uint16Array(raw, 0, half));
    this.texture(A, gl.LINEAR);
    gl.texStorage3D(A, 1, gl.R8, fw, fh, n - 1);
    gl.texSubImage3D(A, 0, 0, 0, 0, fw, fh, n - 1, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(raw, half * 2));
    const count = d.mesh[0].points[0].length / 2,
      table = new Float32Array(count * 9 * n * 2);
    d.mesh.forEach((m, j) => m.points.forEach((p, s) => table.set(p, (j * 9 + s) * count * 2)));
    this.texture(gl.TEXTURE_2D, gl.NEAREST);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32F, count, 9 * n);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, count, 9 * n, gl.RG, gl.FLOAT, table);
    for (let k = 0; k < 2; k++) {
      const t = this.texture(gl.TEXTURE_2D, gl.LINEAR);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, W, H);
      const f = gl.createFramebuffer()!;
      this.frames.push(f);
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.empty = gl.createVertexArray()!;
    for (const m of d.mesh) {
      const v = gl.createVertexArray()!,
        b = gl.createBuffer()!;
      this.lips.push(v);
      this.buffers.push(b);
      gl.bindVertexArray(v);
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(m.tri), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 1, gl.FLOAT, false, 0, 0);
    }
    gl.bindVertexArray(null);
  }

  /** Place along the turn, in the data's own units. */
  place(turn: number) {
    const { front, pos } = this.data,
      y = clamp(turn, -1, 1);
    return y > 0 ? front - y * front : front - y * (pos[pos.length - 1] - front);
  }

  private compose(k: number, j: number) {
    const gl = this.gl,
      d = this.data,
      [face, lips] = this.programs,
      [W, H] = d.size;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.frames[k]);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.BLEND);
    gl.useProgram(face.p);
    gl.bindVertexArray(this.empty);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.textures[0]);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.textures[2]);
    gl.uniform1i(face.u("keys"), 0);
    gl.uniform1i(face.u("eyes"), 1);
    gl.uniform1i(face.u("j"), j);
    gl.uniform2f(face.u("size"), W, H);
    gl.uniform2fv(face.u("eyeAt"), d.eyes.at[j]);
    gl.uniform2fv(face.u("eyeSize"), d.eyes.size);
    gl.uniform3fv(face.u("lid"), this.lid);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (this.share[0] > 0.999) return;
    gl.useProgram(lips.p);
    gl.bindVertexArray(this.lips[j]);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.textures[1]);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.textures[5]);
    gl.uniform1i(lips.u("keys"), 0);
    gl.uniform1i(lips.u("mouths"), 1);
    gl.uniform1i(lips.u("points"), 2);
    gl.uniform1i(lips.u("j"), j);
    gl.uniform1i(lips.u("base"), j * 9);
    gl.uniform1i(lips.u("inner"), d.mesh[j].inner);
    gl.uniform1fv(lips.u("share"), this.share);
    gl.uniform1fv(lips.u("open"), d.mesh[j].open);
    gl.uniform2f(lips.u("size"), W, H);
    gl.uniform2fv(lips.u("mouthAt"), d.mouth.at[j]);
    gl.uniform2fv(lips.u("mouthSize"), d.mouth.size);
    gl.drawArrays(gl.TRIANGLES, 0, d.mesh[j].tri.length);
  }

  /** Which way each of the twelve face points moves on drawing `j`. */
  private bend(j: number, feel: TurnHeadFeeling, spots: Float32Array, reach: Float32Array) {
    const { at, across, unit, narrow } = this.data.feel!,
      u = unit[j],
      thin = narrow[j],
      [ax, ay] = across[j];
    const { brow, lid, corner } = REACH,
      moves = [
        [feel.browIn, feel.browWide, brow],
        [feel.browMid, feel.browWide, brow],
        [feel.browOut, 0, brow],
        [feel.lidTop, 0, lid],
        [feel.lidBottom, 0, lid],
        [feel.corner, feel.cornerWide, corner],
      ] as const;
    for (let k = 0; k < 12; k++) {
      const [up, wide, [rx, ry]] = moves[k % 6],
        out = (k < 6 ? -wide : wide) * thin;
      spots.set([at[j][k * 2], at[j][k * 2 + 1], (out * ax + up * ay) * u, (out * ay - up * ax) * u], k * 4);
      reach.set([rx * thin * u, ry * u], k * 2);
    }
  }

  /** The part of the drawing that suits a canvas: head and shoulders, standing on the bottom edge. */
  frame(width: number, height: number, breath = 0): [number, number, number, number] {
    const [W, H] = this.data.size,
      { top, bottom, narrow } = TURN_FRAME,
      tall = Math.max((bottom - top) * H, (narrow * W * height) / width) / (1 + breath),
      wide = (tall * width) / height;
    return [(W - wide) / 2, bottom * H - tall, wide, tall];
  }

  /** Draws into the bound canvas. view: the part of the drawing to show (x, y, width, height in its pixels).
   *  soft: fade out at the sides and the foot of the framing. */
  draw(
    pose: TurnHeadPose,
    view: readonly [number, number, number, number],
    width: number,
    height: number,
    soft = false,
  ) {
    const gl = this.gl,
      d = this.data,
      { pos } = d,
      s = this.place(pose.turn);
    let i = 0;
    while (i < d.keys - 2 && pos[i + 1] <= s) i++;
    const t = clamp((s - pos[i]) / (pos[i + 1] - pos[i]));
    this.lid.fill(0);
    levels(pose.lids, 0, 3, 1, this.lid);
    const ah = Math.max(0, pose.ah),
      oh = Math.max(0, pose.oh),
      ee = Math.max(0, pose.ee),
      sum = ah + oh + ee,
      open = clamp(sum);
    this.share.fill(0);
    this.share[0] =
      sum < 1e-3
        ? 1
        : levels(open, 1, 4, ah / sum, this.share) +
          levels(open, 5, 2, oh / sum, this.share) +
          levels(open, 7, 2, ee / sum, this.share);
    this.compose(0, i);
    this.compose(1, i + 1);
    const [, , turn] = this.programs;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.useProgram(turn.p);
    gl.bindVertexArray(this.empty);
    [
      [gl.TEXTURE_2D, 6, "a"],
      [gl.TEXTURE_2D, 7, "b"],
      [gl.TEXTURE_2D_ARRAY, 3, "flow"],
      [gl.TEXTURE_2D_ARRAY, 4, "hard"],
    ].forEach(([target, index, name], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(target as number, this.textures[index as number]);
      gl.uniform1i(turn.u(name as string), unit);
    });
    gl.uniform3f(
      turn.u("fade"),
      TURN_FRAME.side * d.size[0],
      TURN_FRAME.foot * d.size[1],
      soft ? TURN_FRAME.bottom * d.size[1] : 0,
    );
    gl.uniform1i(turn.u("i"), i);
    gl.uniform1f(turn.u("t"), t);
    gl.uniform2fv(turn.u("size"), d.size);
    gl.uniform4f(turn.u("view"), ...(view as [number, number, number, number]));
    const feel =
      this.data.feel && pose.feel && Object.values(pose.feel).some((v) => Math.abs(v) > 1e-4) ? pose.feel : null;
    gl.uniform1i(turn.u("feel"), feel ? 1 : 0);
    if (feel)
      for (const [side, j] of [
        ["A", i],
        ["B", i + 1],
      ] as const) {
        this.bend(j, feel, this.spots, this.reach);
        gl.uniform4fv(turn.u(`spot${side}`), this.spots);
        gl.uniform2fv(turn.u(`reach${side}`), this.reach);
      }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.activeTexture(gl.TEXTURE0);
  }

  destroy() {
    const gl = this.gl;
    this.textures.forEach((t) => gl.deleteTexture(t));
    this.frames.forEach((f) => gl.deleteFramebuffer(f));
    this.buffers.forEach((b) => gl.deleteBuffer(b));
    this.lips.forEach((v) => gl.deleteVertexArray(v));
    if (this.empty) gl.deleteVertexArray(this.empty);
    this.programs.forEach((p) => gl.deleteProgram(p.p));
    this.textures = [];
    this.frames = [];
    this.buffers = [];
    this.lips = [];
    this.programs = [];
  }
}
