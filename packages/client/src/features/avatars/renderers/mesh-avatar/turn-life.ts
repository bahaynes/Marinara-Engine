// What a turn head does by itself: glances, blinks, breath, and a mouth that follows the voice. No drawing in here.
import type { TurnHeadFeeling, TurnHeadPose } from "./turn-head";

export interface TurnLifeInput {
  mouthOpen: number;
  viseme: "aa" | "ih" | "ou" | "ee" | "oh" | null;
  blink?: number;
  talking: boolean;
  /** -1..1, +x to the viewer's right. */ lookAt?: { x: number; y: number };
  still: boolean;
  /** One of TURN_FEELINGS and how strongly, 0..1; anything else is neutral. */ emotion?: string;
  emotionWeight?: number;
}
/** Numbers to tune by taste; an avatar's own settings may replace any of them. */
export const TURN_LIFE = {
  glance: 0.16,
  look: 0.5,
  lookChance: 0.22,
  talkGlance: 0.12,
  hold: [1.6, 5] as [number, number],
  secondsPerTurn: 1.5,
  blinkEvery: [2.4, 6] as [number, number],
  breath: 0.004,
  breathSeconds: 4.2,
  attack: 0.035,
  release: 0.075,
  shape: 0.06,
  feeling: 0.28,
};
export type TurnLifeSettings = typeof TURN_LIFE;
const feeling = (
  browIn: number,
  browMid: number,
  browOut: number,
  browWide: number,
  lidTop: number,
  lidBottom: number,
  corner: number,
  cornerWide: number,
): TurnHeadFeeling => ({ browIn, browMid, browOut, browWide, lidTop, lidBottom, corner, cornerWide });
export const TURN_FEELINGS: Record<string, TurnHeadFeeling> = {
  //              brow: in   mid    out   wide   lids: top bottom  mouth corner: up wide
  neutral: feeling(0, 0, 0, 0, 0, 0, 0, 0),
  happy: feeling(0.02, 0.04, 0.02, 0, -0.015, 0.035, 0.075, 0.055),
  angry: feeling(-0.075, -0.04, 0.02, -0.035, -0.02, 0.015, -0.04, -0.01),
  sad: feeling(0.08, 0.02, -0.04, -0.02, -0.035, 0, -0.07, -0.01),
  relaxed: feeling(0.01, 0.01, 0, 0, -0.035, 0.01, 0.045, 0.03),
  surprised: feeling(0.09, 0.1, 0.07, 0, -0.015, 0, 0.01, -0.02),
};
const SHAPES: Record<string, [number, number, number]> = {
  aa: [1, 0, 0],
  oh: [0.25, 0.75, 0],
  ou: [0, 1, 0],
  ih: [0.25, 0, 0.75],
  ee: [0, 0, 1],
  none: [0.62, 0.16, 0.22],
};
const ease = (t: number) => t * t * t * (t * (6 * t - 15) + 10);

export class TurnLife {
  readonly pose: TurnHeadPose & { feel: TurnHeadFeeling } = {
    turn: 0,
    lids: 0,
    ah: 0,
    oh: 0,
    ee: 0,
    feel: { ...TURN_FEELINGS.neutral },
  };
  /** Height of the breath, as a share of the picture. */
  breath = 0;
  private time = 0;
  private from = 0;
  private to = 0;
  private start = 0;
  private length = 1;
  private next = 1.5;
  private blinkAt = 1.2;
  private open = 0;
  private shape: [number, number, number] = [1, 0, 0];
  constructor(
    private set: TurnLifeSettings = TURN_LIFE,
    private random: () => number = Math.random,
  ) {}
  private between([a, b]: [number, number]) {
    return a + (b - a) * this.random();
  }
  private go(to: number) {
    this.from = this.pose.turn;
    this.to = Math.max(-1, Math.min(1, to));
    this.start = this.time;
    const way = Math.abs(this.to - this.from);
    this.length = this.set.secondsPerTurn * (0.35 + 0.65 * Math.sqrt(way));
    if (way > 0.3 && this.blinkAt - this.time > 0.5) this.blinkAt = this.time + this.length * 0.25; // people blink into a big turn
  }
  update(input: TurnLifeInput, dt: number) {
    const s = this.set,
      p = this.pose;
    dt = Math.min(dt, 0.1);
    this.time += dt;
    if (input.lookAt) {
      const x = Math.max(-1, Math.min(1, input.lookAt.x));
      if (Math.abs(x - this.to) > 0.08 && this.time - this.start > 0.25) this.go(x);
      this.next = this.time + 1;
    } else if (input.still) {
      if (this.to !== 0) this.go(0);
    } else if (this.time > this.next) {
      const wide = !input.talking && this.random() < s.lookChance,
        span = wide ? s.look : input.talking ? s.talkGlance : s.glance;
      this.go((this.random() * 2 - 1) * span);
      this.next = this.time + this.length + this.between(s.hold) * (input.talking ? 0.5 : 1);
    }
    p.turn = this.from + (this.to - this.from) * ease(Math.min(1, (this.time - this.start) / this.length));
    if (input.blink !== undefined) p.lids = input.blink;
    else {
      const t = this.time - this.blinkAt;
      p.lids = t < 0 ? 0 : t < 0.07 ? t / 0.07 : t < 0.1 ? 1 : t < 0.24 ? 1 - (t - 0.1) / 0.14 : 0;
      if (t >= 0.24) this.blinkAt = this.time + (this.random() < 0.12 ? 0.18 : this.between(s.blinkEvery));
    }
    const want = Math.max(0, Math.min(1, input.mouthOpen));
    this.open += (want - this.open) * (1 - Math.exp(-dt / (want > this.open ? s.attack : s.release)));
    if (this.open < 0.004) this.open = 0;
    const goal = SHAPES[input.viseme ?? "none"] ?? SHAPES.none,
      k = 1 - Math.exp(-dt / s.shape);
    this.shape = this.shape.map((v, i) => v + (goal[i] - v) * k) as [number, number, number];
    [p.ah, p.oh, p.ee] = this.shape.map((v) => v * this.open) as [number, number, number];
    const mood = Object.hasOwn(TURN_FEELINGS, input.emotion ?? "")
        ? TURN_FEELINGS[input.emotion!]
        : TURN_FEELINGS.neutral,
      much = Math.max(0, Math.min(1, input.emotionWeight ?? 1)),
      m = 1 - Math.exp(-dt / s.feeling);
    for (const name of Object.keys(p.feel) as (keyof TurnHeadFeeling)[])
      p.feel[name] += (mood[name] * much - p.feel[name]) * m;
    this.breath = input.still ? 0 : s.breath * (0.5 - 0.5 * Math.cos((this.time * 2 * Math.PI) / s.breathSeconds));
    return p;
  }
}
