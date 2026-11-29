/** custom-mods: the Engine keeps a ruleset Roleplay chat's game clock from [time:] tags; the narrator
 *  only asks for minutes, and the chat's settled tags are the record. */
import assert from "node:assert/strict";
import {
  applyTimeCommandTags,
  describeSettledTimeTag,
  readGameClockState,
  stripTimeCommandTags,
} from "../../../packages/shared/src/index.js";

const empty = readGameClockState([]);
assert.deepEqual(empty, { now: null, deadlines: [] });

// Nothing passes before the clock is set; set starts it on day 1.
let turn = applyTimeCommandTags(`[time: pass="5"] Late afternoon. [time: set="16:30"]`, empty);
assert.match(turn.content, /^\[time: pass="5" result="refused" reason="no-clock"\]/);
assert.match(turn.content, /\[time: set="16:30" result="ok" now="Day 1, 16:30"\]$/);

// A deadline is the next HH:MM; passes count down to it; set again is refused.
const opening = turn.content + ` [time: deadline="Sunset Bell" at="18:30"]`;
turn = applyTimeCommandTags(opening, empty);
assert.match(turn.content, /deadline="Sunset Bell" at="18:30" result="ok" now="Day 1, 18:30"/);
let state = readGameClockState([turn.content]);
assert.deepEqual(state, { now: 16 * 60 + 30 + 1440, deadlines: [{ name: "Sunset Bell", at: 18 * 60 + 30 + 1440 }] });

// The narrator's own result/now is never trusted: the Engine re-settles the tag from the turn start.
const reply = `[time: pass="20" for="rim path" result="ok" now="Day 1, 09:00"] They climb. [time: set="10:00"]`;
turn = applyTimeCommandTags(reply, state);
assert.match(turn.content, /pass="20" for="rim path" result="ok" now="Day 1, 16:50" left="Sunset Bell in 1h40"/);
assert.match(turn.content, /set="10:00" result="refused" reason="clock-already-set"/);
assert.equal(turn.state.now, 16 * 60 + 50 + 1440);

// The record replays across messages; a message the regeneration replaces is simply left out.
state = readGameClockState([applyTimeCommandTags(opening, empty).content, turn.content]);
assert.equal(state.now, 16 * 60 + 50 + 1440);
assert.equal(
  describeSettledTimeTag(turn.content.match(/\[time:([^\]]*)\]/)![1]!),
  "⏱ +20m, rim path · Day 1, 16:50 · Sunset Bell in 1h40",
);

// Moving a deadline takes a clear first; a passed deadline says so; bad commands are refused.
turn = applyTimeCommandTags(
  `[time: deadline="Sunset Bell" at="17:00"][time: pass="120"][time: deadline="Sunset Bell" clear][time: pass="0"]`,
  state,
);
assert.match(turn.content, /reason="deadline-exists"/);
assert.match(turn.content, /pass="120" result="ok" now="Day 1, 18:50" left="Sunset Bell passed 20m ago"/);
assert.match(turn.content, /deadline="Sunset Bell" clear result="ok"/);
assert.match(turn.content, /reason="bad-command"/);
assert.deepEqual(readGameClockState([turn.content]).deadlines, []);

// Crossing midnight rolls the day.
assert.match(applyTimeCommandTags(`[time: pass="480"]`, state).content, /now="Day 2, 00:50"/);
assert.equal(stripTimeCommandTags(`a [time: pass="5"] b`), "a b");

console.log("Roleplay game clock: set, pass, deadlines, forged results and replay passed.");
