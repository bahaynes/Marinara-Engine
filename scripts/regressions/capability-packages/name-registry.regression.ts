// Fork-only (custom-mods): the Engine name registry answers per story, never naming the other story.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "marinara-name-registry-"));
process.env.DATA_DIR = dataDir;

const { getDB, closeDB } = await import("../../../packages/server/src/db/connection.js");
const { capabilityDocuments } = await import("../../../packages/server/src/db/schema/index.js");
const { characterDataSchema } = await import("../../../packages/shared/src/index.js");
const { createChatsStorage } = await import("../../../packages/server/src/services/storage/chats.storage.js");
const { createCharactersStorage } = await import("../../../packages/server/src/services/storage/characters.storage.js");
const { createLorebooksStorage } = await import("../../../packages/server/src/services/storage/lorebooks.storage.js");
const { checkNames } = await import("../../../packages/server/src/services/name-registry/name-registry.js");

try {
  const db = await getDB();
  const chats = createChatsStorage(db);
  const cards = createCharactersStorage(db);
  const books = createLorebooksStorage(db);
  const elara = await cards.create(characterDataSchema.parse({ name: "Elara Voss" }));
  const sol = await cards.create(characterDataSchema.parse({ name: "Sol" }));
  await cards.create(characterDataSchema.parse({ name: "Zed Unplayed" }));

  const a = await chats.create({ name: "A", mode: "roleplay", characterIds: [elara.id] });
  const a2 = await chats.create({ name: "A branch", mode: "roleplay", characterIds: [elara.id] });
  await chats.updateMetadata(a2.id, { branchParentChatId: a.id });
  const b = await chats.create({ name: "B", mode: "roleplay", characterIds: [sol.id] });
  const g1 = await chats.create({ name: "Game 1", mode: "game", characterIds: [], groupId: "g" });
  const g2 = await chats.create({ name: "Game 2", mode: "game", characterIds: [], groupId: "g" });
  const lore = await books.create({ name: "Warcraft" });
  await books.createEntry({
    lorebookId: lore.id,
    name: "Stormwind Overview",
    content: "Stormwind is a city.",
    keys: ["stormwind", "city"],
  });
  const c = await chats.create({ name: "C", mode: "roleplay", characterIds: [] });
  await chats.updateMetadata(c.id, { activeLorebookIds: [lore.id] });
  const keeper = await books.create({ name: "A notes", chatId: a.id });
  await books.createEntry({ lorebookId: keeper.id, name: "Harrowgate", content: "A town.", keys: [] });

  const graph = (chatId: string, names: string[]) =>
    db.insert(capabilityDocuments).values({
      id: `npc-registry:${chatId}`,
      packageId: "npc-registry",
      kind: "npc-graph",
      name: "NPCs",
      data: JSON.stringify({ v: 1, assertions: names.map((o, i) => ({ s: `n${i}`, p: "name", o })) }),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  await graph(a.id, ["Brannoc"]);
  await graph(g1.id, ["Vask"]);

  const verdicts = async (chatId: string, names: string[]) =>
    Object.fromEntries((await checkNames(db, chatId, names)).map((v) => [v.name, v.reason ?? v.verdict]));

  assert.deepEqual(
    await verdicts(b.id, ["Elara Thorn", "Brannoc", "Harrowgate", "Stormwind", "City", "Zed", "Captain Sol", "Mirela"]),
    {
      "Elara Thorn": "other-story", // first name of another story's card
      Brannoc: "other-story", // another story's NPC
      Harrowgate: "other-story", // another story's chat-owned lorebook
      Stormwind: "lore-elsewhere", // canon this chat does not load, matched by a key its text capitalises
      City: "ok", // a key the text keeps lowercase is a plain word
      Zed: "ok", // a library card no chat uses is not history
      "Captain Sol": "ok", // this story's own card, title stripped
      Mirela: "ok",
    },
  );
  // Branches and game sessions are the same story.
  assert.deepEqual(await verdicts(a2.id, ["Elara", "Brannoc", "Harrowgate"]), {
    Elara: "ok",
    Brannoc: "ok",
    Harrowgate: "ok",
  });
  assert.deepEqual(await verdicts(g2.id, ["Vask"]), { Vask: "ok" });
  assert.deepEqual(await verdicts(c.id, ["Stormwind"]), { Stormwind: "ok" });
  console.log("name-registry regression passed");
} finally {
  await closeDB();
  rmSync(dataDir, { recursive: true, force: true });
}
