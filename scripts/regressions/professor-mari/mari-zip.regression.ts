// custom-mods: Professor Mari takes the files inside a .zip.
import assert from "node:assert/strict";
import AdmZip from "adm-zip";
import { listMariZipFiles, mariZipEntryTicked } from "../../../packages/client/src/components/chat/mari/mari-zip.js";

const zip = new AdmZip();
zip.addFile("Codex/03_STORY_ARCHIVE.md", Buffer.from("# Archive\n".repeat(50)));
zip.addFile("Codex/Transcript.md", Buffer.alloc(300 * 1024, "a"));
zip.addFile("Codex/map.png", Buffer.from([1, 2, 3]));
zip.addFile("Codex/tool.exe", Buffer.from([1]));
zip.addFile("__MACOSX/Codex/._03.md", Buffer.from([1]));
const file = new File([new Uint8Array(zip.toBuffer())], "codex.zip");

const { entries, skipped } = await listMariZipFiles([file]);
assert.deepEqual(entries.map((entry) => entry.path).sort(), [
  "Codex/03_STORY_ARCHIVE.md",
  "Codex/Transcript.md",
  "Codex/map.png",
]);
assert.equal(skipped, 1, "the .exe is counted, the macOS metadata is not");
const entry = (name: string) => entries.find((candidate) => candidate.path.endsWith(name))!;
assert.equal(await (await entry("ARCHIVE.md").read()).text(), "# Archive\n".repeat(50));
assert.equal(entry("map.png").type, "image/png", "a picture goes down the picture path");

const ticked = (name: string, cutoff: number, choices = new Map<string, boolean>()) =>
  mariZipEntryTicked(entry(name), cutoff, choices);
assert.equal(ticked("ARCHIVE.md", 200), true);
assert.equal(ticked("Transcript.md", 200), false, "over the cutoff starts unticked");
assert.equal(ticked("Transcript.md", 400), true, "the cutoff is the user's to raise");
assert.equal(ticked("Transcript.md", 200, new Map([["Codex/Transcript.md", true]])), true, "a tick beats the cutoff");
const huge = { path: "chat.jsonl", size: 51 * 1024 * 1024 };
assert.equal(mariZipEntryTicked(huge, 1e9, new Map([["chat.jsonl", true]])), false, "over 20 MB is never attached");

const two = await listMariZipFiles([file, new File([file], "other.zip")]);
assert.equal(new Set(two.entries.map((candidate) => candidate.path)).size, 6, "two zips do not collide");
