// The body a turn head may stand on: a still figure under the live head, joined where the turn does not move.
// Data: homeserver/turnhead/body.py. Draws on a 2D canvas; the head is drawn by turn-head.ts.
import type { TurnHeadFiles } from "./turn-head";

/** at: where the figure lies (x, y, width, height), in the pixels of the head's drawing. */
export interface TurnBodyData {
  format: "mesh-avatar-turn-body";
  version: number;
  at: [number, number, number, number];
}

/** Room above the hair, as a share of the figure. */
const ROOM = 0.02;

export class TurnBody {
  private constructor(
    readonly data: TurnBodyData,
    private size: readonly [number, number],
    private figure: ImageBitmap,
    private join: ImageBitmap,
  ) {}

  /** size: the head drawing's own size. */
  static async load(files: TurnHeadFiles, size: readonly [number, number]): Promise<TurnBody> {
    const data = JSON.parse(await (await files("body.json")).text()) as TurnBodyData;
    if (
      data.format !== "mesh-avatar-turn-body" ||
      data.version !== 1 ||
      data.at?.length !== 4 ||
      !data.at.every(Number.isFinite) ||
      data.at[2] <= 0 ||
      data.at[3] <= 0
    )
      throw new Error("not a turn head body this player knows");
    const [figure, join] = await Promise.all(
      ["body.webp", "join.webp"].map(async (name) => createImageBitmap(await files(name))),
    );
    return new TurnBody(data, size, figure, join);
  }

  /** The part of the drawing that shows the whole figure, standing on the bottom edge. */
  frame(width: number, height: number, breath = 0): [number, number, number, number] {
    const [x, y, w, h] = this.data.at,
      tall = Math.max(h * (1 + ROOM), (w * height) / width) / (1 + breath),
      wide = (tall * width) / height;
    return [x + (w - wide) / 2, y + h - tall, wide, tall];
  }

  /** How large to draw the head's whole drawing before `draw` sets it in: finer than shown, so small figures do not shimmer. */
  headSize(view: readonly [number, number, number, number], height: number): [number, number] {
    const scale = height / view[3],
      k = scale < 1 ? Math.min(1, scale * 2) : scale;
    return [Math.max(1, Math.round(this.size[0] * k)), Math.max(1, Math.round(this.size[1] * k))];
  }

  /** Clears the canvas and draws the figure with its head. head: a canvas with the head's whole drawing in the given part of it. */
  draw(
    to: CanvasRenderingContext2D,
    view: readonly [number, number, number, number],
    width: number,
    height: number,
    head: CanvasImageSource,
    part: readonly [number, number, number, number],
  ) {
    const s = height / view[3],
      place = (x: number, y: number, w: number, h: number) =>
        [(x - view[0]) * s, (y - view[1]) * s, w * s, h * s] as const,
      at = place(0, 0, ...this.size);
    to.save();
    to.clearRect(0, 0, width, height);
    to.imageSmoothingEnabled = true;
    to.imageSmoothingQuality = "high";
    to.drawImage(head, ...part, ...at);
    to.globalCompositeOperation = "destination-in";
    to.drawImage(this.join, ...at);
    // The figure already has the head's share taken out, so the two add up.
    to.globalCompositeOperation = "lighter";
    to.drawImage(this.figure, ...place(...this.data.at));
    to.restore();
  }

  destroy() {
    this.figure.close();
    this.join.close();
  }
}
