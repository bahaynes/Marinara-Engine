// Turn head: the drawn head a `.mavatar` may carry in `built/turn/` (lane: 2D, fork only)
// turn-body.ts, turn-head.ts and turn-life.ts are copies of mesh-avatar-studio's homeserver/turnhead/; change them there.
// ponytail: turn heads share one WebGL2 context of their own beside mesh-avatar's, whose runtime caches GL
// state; upgrade path is the runtime drawing turn heads itself.
import type { AvatarFrameInput } from "@marinara-engine/shared";
import type { AvatarRendererMountOptions } from "../../contract";
import { TurnBody } from "./turn-body";
import { TurnHead } from "./turn-head";
import { TurnLife } from "./turn-life";

interface Shared {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  users: Set<() => void>;
}
let shared: Shared | null = null;

function acquire(onLost: () => void): Shared | null {
  if (!shared) {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false });
    if (!gl) return null;
    const made: Shared = { canvas, gl, users: new Set() };
    canvas.addEventListener("webglcontextlost", () => {
      if (shared === made) shared = null;
      const users = [...made.users];
      made.users.clear();
      for (const notify of users) notify();
    });
    shared = made;
  }
  shared.users.add(onLost);
  return shared;
}

function release(context: Shared, onLost: () => void) {
  context.users.delete(onLost);
  if (context.users.size > 0 || shared !== context) return;
  shared = null;
  context.gl.getExtension("WEBGL_lose_context")?.loseContext();
}

export interface TurnAvatar {
  update(frame: AvatarFrameInput, seconds: number): void;
  /** Draws again without moving time on, for a resized canvas. */
  redraw(): void;
  dispose(): void;
}

/** `files` are the archive's `built/turn/` files by bare name. Rejects when they cannot be played. */
export async function mountTurnAvatar(
  files: ReadonlyMap<string, Uint8Array>,
  options: AvatarRendererMountOptions,
  copy: CanvasRenderingContext2D,
  onLost: () => void,
): Promise<TurnAvatar> {
  const context = acquire(onLost);
  if (!context) throw new Error("WebGL2 is not available");
  const read = async (name: string) => {
    const bytes = files.get(name);
    if (!bytes) throw new Error(`${name} is missing`);
    return new Blob([bytes as Uint8Array<ArrayBuffer>]);
  };
  let head: TurnHead;
  let body: TurnBody | null = null;
  try {
    head = await TurnHead.load(context.gl, read, options.signal);
    if (files.has("body.json")) {
      body = await TurnBody.load(read, head.data.size).catch((error) => {
        console.warn("[avatars] The body could not be shown; showing the head alone", error);
        return null;
      });
    }
  } catch (error) {
    release(context, onLost);
    throw error;
  }
  const { features } = options.config;
  const still = options.reducedMotion || !features.idleMotion;
  const life = new TurnLife();

  function redraw() {
    const { width, height } = options.canvas;
    const surface = context!.canvas;
    // Grow only, so avatars of different sizes in turn never reallocate the shared canvas.
    const view = (body ?? head).frame(width, height, life.breath);
    const [w, h] = body ? body.headSize(view, height) : [width, height];
    if (surface.width < w) surface.width = w;
    if (surface.height < h) surface.height = h;
    if (body) {
      head.draw(life.pose, [0, 0, ...head.data.size], w, h);
      body.draw(copy, view, width, height, surface, [0, surface.height - h, w, h]);
      return;
    }
    head.draw(life.pose, view, width, height, true);
    copy.clearRect(0, 0, width, height);
    // WebGL draws from the bottom-left corner of its canvas.
    copy.drawImage(surface, 0, surface.height - height, width, height, 0, 0, width, height);
  }

  return {
    update(frame, seconds) {
      life.update(
        {
          mouthOpen: features.lipSync ? frame.mouthOpen : 0,
          viseme: frame.viseme,
          blink: features.blink ? frame.blink : 0,
          talking: frame.state === "talking",
          lookAt: still ? undefined : frame.lookAt,
          still,
          emotion: frame.emotion,
          emotionWeight: frame.emotionWeight,
        },
        seconds,
      );
      redraw();
    },
    redraw,
    dispose() {
      head.destroy();
      body?.destroy();
      release(context, onLost);
    },
  };
}
