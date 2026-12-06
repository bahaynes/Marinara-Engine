// Fork-only (custom-mods). Engine-managed name registry: tells an agent whether a name is free for a chat's story,
// without telling it which other story owns the name. Agents never read other chats.
import { chatPlayerCardId, parseCardData, type CapabilityNameRegistryHost } from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import { eq } from "../../db/file-query.js";
import { capabilityDocuments } from "../../db/schema/index.js";
import { createChatsStorage } from "../storage/chats.storage.js";
import { createCharactersStorage } from "../storage/characters.storage.js";
import { createLorebooksStorage } from "../storage/lorebooks.storage.js";
import { loadLorebookIncludes } from "../lorebook/index.js";

export type NameVerdict = Awaited<ReturnType<CapabilityNameRegistryHost["check"]>>[number];

type ChatRow = { id: string; mode?: unknown; groupId?: unknown; characterIds?: unknown; metadata?: unknown };
type Owner = { story: string } | { lore: string };

const TITLES = new Set(
  "the a an sir ser lady lord dame captain capt cpt sergeant sgt lieutenant lt commander general master mistress mr mrs ms miss dr doctor father mother brother sister king queen prince princess duke duchess baron baroness count countess".split(
    " ",
  ),
);

/** Lowercase, accents stripped, punctuation to spaces, leading titles dropped. */
export function normalizeName(raw: string): string {
  const words = raw
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9'\s-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  while (words.length > 1 && TITLES.has(words[0]!)) words.shift();
  return words.join(" ");
}

const json = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};
const record = (value: unknown) => {
  const parsed = json(value);
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
};

/**
 * One story per branch tree, and per game (all sessions share groupId). Branch lineage lives in chat metadata.
 * ponytail: plain roleplay chats started separately from the same card are separate stories; groupId is not a story
 * key outside game mode.
 */
function storyKey(chat: ChatRow, byId: Map<string, ChatRow>): string {
  let root = chat;
  for (let depth = 0; depth < 32; depth += 1) {
    const parent = record(root.metadata).branchParentChatId;
    const next = typeof parent === "string" ? byId.get(parent) : undefined;
    if (!next) break;
    root = next;
  }
  const meta = record(root.metadata);
  const game = root.mode === "game" ? meta.gameId || root.groupId : null;
  return typeof game === "string" && game ? `game:${game}` : `chat:${root.id}`;
}

/** Whole names, plus the first word of a person's name, so "Elara Voss" and "Elara Thorn" collide. */
function keysFor(name: string, person: boolean): string[] {
  const full = normalizeName(name);
  if (!full) return [];
  const first = full.split(" ")[0]!;
  return person && first !== full && first.length >= 3 ? [full, first] : [full];
}

function properNoun(key: string, text: string): boolean {
  if (/^\p{Lu}/u.test(key)) return true;
  const capitalised = key.replace(/(^|\s)(\p{Ll})/gu, (_, gap: string, letter: string) => gap + letter.toUpperCase());
  const escaped = capitalised.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return key.length >= 3 && new RegExp(`(^|[^\\p{L}])${escaped}($|[^\\p{L}])`, "u").test(text);
}

function add(index: Map<string, Owner[]>, name: unknown, person: boolean, owner: Owner) {
  if (typeof name !== "string") return;
  for (const key of keysFor(name, person)) {
    const owners = index.get(key) ?? [];
    owners.push(owner);
    index.set(key, owners);
  }
}

/**
 * Checks names against every story on this instance. Sources: cards and personas used in a chat, NPC Registry
 * graphs, chat-owned lorebooks (story names), and library lorebooks (canon; allowed only in chats that load them).
 * ponytail: rebuilt per call (reads every chat row and NPC graph); fine at hundreds of chats. Upgrade: cache keyed on
 * table revisions. NPC names include swiped-away assertions, which can over-block a name that never stuck.
 */
export async function checkNames(db: DB, chatId: string, names: readonly string[]): Promise<NameVerdict[]> {
  const chats = (await createChatsStorage(db).list()) as unknown as ChatRow[];
  const byId = new Map(chats.map((chat) => [chat.id, chat]));
  const chat = byId.get(chatId);
  if (!chat) throw new Error(`Chat ${chatId} not found`);
  const here = storyKey(chat, byId);
  const index = new Map<string, Owner[]>();

  // Cards and personas count only once a chat uses them; an unplayed library card is not history.
  const cardStories = new Map<string, Set<string>>();
  for (const row of chats) {
    const story = storyKey(row, byId);
    const ids = json(row.characterIds);
    const cards = [...(Array.isArray(ids) ? ids.map(String) : []), chatPlayerCardId(row as never)];
    for (const id of cards) if (id) cardStories.set(id, (cardStories.get(id) ?? new Set()).add(story));
  }
  for (const card of await createCharactersStorage(db).list()) {
    const stories = cardStories.get(card.id);
    if (!stories) continue;
    const data = parseCardData(card.data);
    for (const story of stories) {
      add(index, data.name, true, { story });
      for (const alias of data.extensions?.nameAliases ?? []) add(index, alias, true, { story });
    }
  }

  // NPC Registry graphs (package document per chat): every asserted name and alias.
  const graphs = await db.select().from(capabilityDocuments).where(eq(capabilityDocuments.packageId, "npc-registry"));
  for (const doc of graphs) {
    const owner = byId.get(doc.id.replace(/^npc-registry:/, ""));
    if (!owner) continue;
    const story = storyKey(owner, byId);
    const assertions = record(doc.data).assertions;
    for (const fact of Array.isArray(assertions) ? assertions : []) {
      const { p, o } = (fact ?? {}) as { p?: unknown; o?: unknown };
      if (p === "name" || p === "alias") add(index, o, true, { story });
    }
  }

  // Lorebooks: chat-owned books are that story's names; other books are canon for the chats that load them.
  // An entry's names are its title and its proper-noun keys: a key written capitalised, or one the entry's own text
  // capitalises ("sharn" keys "Sharn Overview", whose text says "Sharn"). ponytail: a plain word that opens a sentence
  // in the text ("city" / "City walls...") counts too; upgrade is a part-of-speech check.
  const loaded = new Set((await loadLorebookIncludes(db, chatId)).currentBookIds);
  const lorebooks = createLorebooksStorage(db);
  const books = (await lorebooks.list()) as unknown as Array<{ id: string; chatId?: string | null }>;
  const bookOwner = new Map<string, Owner>();
  for (const book of books) {
    const owner = book.chatId ? byId.get(book.chatId) : undefined;
    bookOwner.set(book.id, owner ? { story: storyKey(owner, byId) } : { lore: book.id });
  }
  const entries = (await lorebooks.listEntriesByLorebooks(books.map((book) => book.id))) as unknown as Array<{
    lorebookId: string;
    name?: string;
    content?: string;
    keys?: string[];
  }>;
  for (const entry of entries) {
    const owner = bookOwner.get(entry.lorebookId);
    if (!owner) continue;
    add(index, entry.name, false, owner);
    for (const key of entry.keys ?? []) if (properNoun(key.trim(), entry.content ?? "")) add(index, key, false, owner);
  }

  return names.map((name) => {
    const owners = keysFor(name, true).flatMap((key) => index.get(key) ?? []);
    const ours = owners.some((owner) => ("story" in owner ? owner.story === here : loaded.has(owner.lore)));
    if (ours || owners.length === 0) return { name, verdict: "ok" as const };
    return {
      name,
      verdict: "taken" as const,
      reason: owners.some((owner) => "story" in owner) ? ("other-story" as const) : ("lore-elsewhere" as const),
    };
  });
}
