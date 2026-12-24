import assert from "node:assert/strict";
import {
  fitCastToPromptLimit,
  fitPromptToLimit,
  splitCastText,
} from "../../../packages/server/src/services/image/prompt-fit.js";

// Under the limit: untouched.
assert.equal(fitPromptToLimit("a short prompt", 3000), "a short prompt");

// Over it: cut at the last paragraph break that keeps most of the room, so a whole character block goes.
const scene = "A woman on a quay at dawn. ".repeat(40);
const block = (name: string) =>
  `${name}: tall, long dark hair, amber eyes, scarred hands, weathered coat. `.repeat(8).trim();
const prompt = `${scene.trim()}\n\n${block("Minue")}\n\n${block("Dagny")}`;
const fit = fitPromptToLimit(prompt, 2000);
assert.ok(fit.length <= 2000, "fits the limit");
assert.ok(fit.startsWith(scene.trim()), "keeps the scene at the front");
assert.ok(!fit.endsWith("\n"), "no trailing break");
assert.ok(fit.includes("Minue:"), "keeps the earlier character");

// No break near the end: a hard cut at the limit.
const solid = "x".repeat(5000);
assert.equal(fitPromptToLimit(solid, 3000).length, 3000);

// Sentence breaks keep their period.
const sentences = "The boat drifts. ".repeat(200);
const cut = fitPromptToLimit(sentences, 1000);
assert.ok(cut.endsWith("drifts."), "ends on a whole sentence");
assert.ok(cut.length <= 1000);

// Cast text the server appended is shortened before the scene or the line about the reference pictures.
const looksBlock = [
  "Odo's Appearance: tall, red beard",
  `Wren's Appearance: - Hair: short black curls.\n- Eyes: green.\n- Habits: ${"hums while working, ".repeat(60)}`,
].join("\n");
const castLines = "Odo wears a coat left on the chair.\nWren wears a grey smock.";
const story = "Odo and Wren mend a sail on the quay at dawn, gulls overhead.";
const line = "Attached are reference images of Odo, Wren.";
const long = [story, looksBlock, castLines, line].join("\n\n");
const blocks = splitCastText(looksBlock, castLines);
assert.equal(blocks.looks.length, 2, "a card's own list stays one person's looks");
assert.equal(blocks.outfits.length, 2);
const compiledLength = (prompt: string) => prompt.length + 80;
const fitCast = (limit: number | null) => fitCastToPromptLimit({ prompt: long, blocks, limit, compiledLength });
const shrunk = fitCast(500);
assert.ok(compiledLength(shrunk) <= 500, "fits with the style text counted");
assert.ok(shrunk.startsWith(story) && shrunk.endsWith(line), "the scene and the reference line survive");
assert.ok(shrunk.includes("Odo's Appearance: tall, red beard"), "short looks stay whole");
assert.ok(shrunk.includes("Hair: short black curls"), "long looks keep their start");
assert.ok(!shrunk.includes(" wears "), "outfits go first");
assert.equal(fitCast(null), long, "no known limit changes nothing");
assert.equal(fitCast(5000), long, "a prompt that fits is unchanged");
const slight = fitCastToPromptLimit({ prompt: long, blocks, limit: long.length + 80 - 10, compiledLength });
assert.ok(slight.includes("hums while working") && !slight.includes(" wears "), "a small excess costs only outfits");

process.stdout.write("Image prompt fit regression passed.\n");
