// custom-mods: the game clock of a Roleplay chat played by a ruleset. The narrator asks for time to
// pass, the Engine adds it and writes the time it reached into the tag. The chat's messages are the
// store: the clock is what the latest settled tag says, so swipes, regenerations and a hand edit of a
// tag all count without any other record.
import { readGmTagAttributes } from "./skill-check-tag.js";

const MAX_TIME_TAG_BODY = 400;
const DAY = 24 * 60;
/** One tag never passes more than this; a longer skip is several tags, each one written down. */
const MAX_PASS_MINUTES = 30 * DAY;
const MAX_DEADLINES = 8;

export function createTimeCommandTagRegex(): RegExp {
  return new RegExp(`\\[time:([^\\]]{0,${MAX_TIME_TAG_BODY}})\\]`, "gi");
}

export type TimeCommand =
  | { pass: number; for: string }
  | { set: number }
  | { deadline: string; at: number }
  | { deadline: string; clear: true };

export interface GameClockState {
  /** Minutes from the start of day 0; null until the story sets the clock. */
  now: number | null;
  deadlines: Array<{ name: string; at: number }>;
}

const cleanText = (value: string, max: number) =>
  value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}"[\]]/gu, " ")
    .trim()
    .slice(0, max);

/** "16:57" as minutes into a day, or null. */
function readHourMinute(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour < 24 && minute < 60 ? hour * 60 + minute : null;
}

export function formatGameClock(minutes: number): string {
  const day = Math.floor(minutes / DAY);
  const inDay = minutes - day * DAY;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `Day ${day}, ${pad(Math.floor(inDay / 60))}:${pad(inDay % 60)}`;
}

function readGameClock(value: string): number | null {
  const match = /^Day (\d{1,5}), (\d{1,2}:\d{2})$/.exec(value.trim());
  if (!match) return null;
  const inDay = readHourMinute(match[2]!);
  return inDay === null ? null : Number(match[1]) * DAY + inDay;
}

/** "1h33", "45m". */
export function formatGameDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours ? `${hours}h${String(rest).padStart(2, "0")}` : `${rest}m`;
}

/** Each deadline against the clock: "Sunset Bell in 1h33" or "Sunset Bell passed 10m ago". */
export function describeGameDeadlines(state: GameClockState): string[] {
  if (state.now === null) return [];
  const now = state.now;
  return state.deadlines.map(({ name, at }) =>
    at >= now ? `${name} in ${formatGameDuration(at - now)}` : `${name} passed ${formatGameDuration(now - at)} ago`,
  );
}

function attributesOf(body: string): Map<string, string> | null {
  if (body.length > MAX_TIME_TAG_BODY) return null;
  const values = new Map<string, string>();
  for (const attribute of readGmTagAttributes(body)) {
    const key = attribute.key.toLowerCase();
    if (values.has(key)) return null;
    values.set(key, attribute.rawValue.replace(/^['"]|['"]$/g, "").trim());
  }
  return values;
}

/** What the narrator asked for. Engine-written attributes (result, now, left, reason) are ignored. */
export function parseTimeCommandTagBody(body: string): TimeCommand | null {
  const values = attributesOf(body);
  if (!values) return null;
  const asks = ["pass", "set", "deadline"].filter((key) => values.has(key));
  if (asks.length !== 1) return null;
  if (values.has("pass")) {
    const raw = values.get("pass")!;
    if (!/^\d{1,6}$/.test(raw)) return null;
    const minutes = Number(raw);
    if (minutes < 1 || minutes > MAX_PASS_MINUTES) return null;
    return { pass: minutes, for: cleanText(values.get("for") ?? "", 80) };
  }
  if (values.has("set")) {
    const at = readHourMinute(values.get("set")!);
    return at === null ? null : { set: DAY + at };
  }
  const name = cleanText(values.get("deadline")!, 60);
  if (!name) return null;
  if (/(?:^|\s)clear(?:\s|$)/i.test(body.replace(/\w+\s*=\s*("[^"]*"|'[^']*'|\S+)/g, " "))) {
    return { deadline: name, clear: true };
  }
  const at = readHourMinute(values.get("at") ?? "");
  return at === null ? null : { deadline: name, at };
}

const key = (name: string) => name.toLowerCase();

/** The clock as the chat's settled tags leave it, read in message order. */
export function readGameClockState(contents: Iterable<string>): GameClockState {
  const state: GameClockState = { now: null, deadlines: [] };
  for (const content of contents) {
    if (!content.includes("[time:")) continue;
    for (const match of content.matchAll(createTimeCommandTagRegex())) {
      const values = attributesOf(match[1] ?? "");
      if (values?.get("result") !== "ok") continue;
      const command = parseTimeCommandTagBody(match[1] ?? "");
      if (!command) continue;
      if ("deadline" in command) {
        state.deadlines = state.deadlines.filter((deadline) => key(deadline.name) !== key(command.deadline));
        const at = readGameClock(values.get("now") ?? "");
        if ("at" in command && at !== null) state.deadlines.push({ name: command.deadline, at });
        continue;
      }
      const now = readGameClock(values.get("now") ?? "");
      if (now !== null) state.now = now;
    }
  }
  return state;
}

function serialize(body: string, command: TimeCommand | null, outcome: string, state: GameClockState): string {
  const parts: string[] = [];
  const attribute = (name: string, value: string | number) => parts.push(`${name}="${cleanText(String(value), 120)}"`);
  if (command && "pass" in command) {
    attribute("pass", command.pass);
    if (command.for) attribute("for", command.for);
  } else if (command && "set" in command) {
    attribute("set", formatGameClock(command.set).slice(-5));
  } else if (command) {
    attribute("deadline", command.deadline);
    if ("at" in command) attribute("at", formatGameClock(command.at).slice(-5));
    else parts.push("clear");
  } else {
    parts.push(cleanText(body, 120));
  }
  if (outcome !== "ok") {
    attribute("result", "refused");
    attribute("reason", outcome);
    return `[time: ${parts.join(" ")}]`;
  }
  attribute("result", "ok");
  if (command && "deadline" in command) {
    const at = state.deadlines.find((deadline) => key(deadline.name) === key(command.deadline))?.at;
    if (at !== undefined) attribute("now", formatGameClock(at));
  } else if (state.now !== null) {
    attribute("now", formatGameClock(state.now));
    const left = describeGameDeadlines(state);
    if (left.length) attribute("left", left.join("; "));
  }
  return `[time: ${parts.join(" ")}]`;
}

/** Settle the reply's time tags in reply order, from the clock the turn began with. */
export function applyTimeCommandTags(
  content: string,
  start: GameClockState,
): { content: string; state: GameClockState } {
  const state: GameClockState = { now: start.now, deadlines: start.deadlines.map((deadline) => ({ ...deadline })) };
  let seen = 0;
  const rewritten = content.replace(createTimeCommandTagRegex(), (_tag, body: string) => {
    const command = parseTimeCommandTagBody(body);
    const settle = (): string => {
      if (++seen > 20) return "too-many-commands";
      if (!command) return "bad-command";
      if ("set" in command) {
        if (state.now !== null) return "clock-already-set";
        state.now = command.set;
        return "ok";
      }
      if (state.now === null) return "no-clock";
      if ("pass" in command) {
        state.now += command.pass;
        return "ok";
      }
      const index = state.deadlines.findIndex((deadline) => key(deadline.name) === key(command.deadline));
      if ("clear" in command) {
        if (index < 0) return "unknown-deadline";
        state.deadlines.splice(index, 1);
        return "ok";
      }
      // A deadline is fixed once named: moving the bell is a clear and a new one, both on the record.
      if (index >= 0) return "deadline-exists";
      if (state.deadlines.length >= MAX_DEADLINES) return "max-deadlines";
      const today = Math.floor(state.now / DAY) * DAY;
      const at = today + command.at >= state.now ? today + command.at : today + DAY + command.at;
      state.deadlines.push({ name: command.deadline, at });
      return "ok";
    };
    return serialize(body, command, settle(), state);
  });
  return { content: rewritten, state };
}

/** A settled pass tag as a reader sees it: "⏱ +20m, rim path · Day 1, 16:57 · Sunset Bell in 1h33". */
export function describeSettledTimeTag(body: string): string | null {
  const values = attributesOf(body);
  if (values?.get("result") !== "ok" || !values.has("now")) return null;
  const command = parseTimeCommandTagBody(body);
  if (!command || "deadline" in command) return null;
  const head = "pass" in command ? `+${formatGameDuration(command.pass)}${command.for ? `, ${command.for}` : ""}` : "";
  return ["⏱", [head, values.get("now"), values.get("left")?.replaceAll("; ", " · ")].filter(Boolean).join(" · ")].join(
    " ",
  );
}

export function stripTimeCommandTags(text: string): string {
  return text.replace(
    new RegExp(`([^\\S\\r\\n]?)\\[time:[^\\]]{0,${MAX_TIME_TAG_BODY}}\\]([^\\S\\r\\n]?)`, "gi"),
    (_match, before: string, after: string) => (before && after ? " " : ""),
  );
}
