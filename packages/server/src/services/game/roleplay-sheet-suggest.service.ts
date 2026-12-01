// ──────────────────────────────────────────────
// custom-mods: build a Roleplay member's blank ruleset sheet from their card and the chat's story
//
// The player presses "Build from story" on a blank sheet, then reviews the result in the guided
// builder. The model only makes choices, from what each builder step offers right now (race, class,
// level, background, skills, spells); the ruleset's own builder (`applyRulesetBuilder`) works out
// every number, so the sheet is as legal as one built by hand. Ability scores never go to the model:
// they are the "semi-optimal" point buy (15/15/14/10/8/8 by the class's priority order) and its
// increases go to the top of that order.
//
// The fill runs in rounds, since a step's options depend on earlier picks (a subclass on the class
// and its level). Each round asks every open question at once and applies the answers; a question
// is asked once, and one the model misses or answers with something not offered takes the first
// options, so the sheet always comes out whole and the player fixes what they dislike in review.
// ──────────────────────────────────────────────
import {
  applyRulesetBuilder,
  defaultRulesetSheetBuild,
  normalizeCharacterLookupName,
  readPersonaFields,
  readRulesetSheetEnvelope,
  rulesetBuilderAbilityIds,
  rulesetBuilderAbilitySlots,
  rulesetBuilderCatalogIds,
  rulesetBuilderEntrySlots,
  rulesetBuilderOptions,
  rulesetBuilderRemaining,
  rulesetBuilderShownFields,
  rulesetBuilderTrainedSlots,
  rulesetSheetBuildIsBlank,
  type GameCharacterCard,
  type RulesetBuilderState,
  type RulesetCatalogEntriesById,
  type RulesetDefinition,
  type RulesetSheetBuild,
  type RulesetSheetEnvelope,
} from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import { isDebugAgentsEnabled } from "../../config/runtime-config.js";
import { debugJson, logDebugOverride, logger } from "../../lib/logger.js";
import { parseJsonOrNull } from "../../utils/large-json.js";
import { resolveChatSummaryConnection } from "../chat-summary/connection-resolution.js";
import { resolveBaseUrl } from "../generation/connection-base-url.js";
import { createCharactersStorage } from "../storage/characters.storage.js";
import { createChatsStorage } from "../storage/chats.storage.js";
import { createConnectionsStorage } from "../storage/connections.storage.js";
import { readMetadata } from "./game-inventory.service.js";
import { loadRulesetCatalogEntries } from "./ruleset-catalog.service.js";
import { loadRulesetRegistry } from "./ruleset-registry.service.js";

type BuilderStep = NonNullable<RulesetDefinition["sheet"]["builder"]>["steps"][number];

/** One choice put to the model: pick `count` of `options`, or give a number or a short text. */
export interface SheetQuestion {
  id: string;
  label: string;
  count?: number;
  options?: Array<{ id: string; label: string }>;
  number?: { min: number; max: number };
  text?: boolean;
}

export type SheetAnswers = Record<string, unknown>;

/** The most options one question lists: a full caster's spell list can run to hundreds.
 *  ponytail: options past this are never offered to the model; page them if a ruleset needs it. */
const MAX_OPTIONS = 150;
const MAX_ROUNDS = 8;

/** 5e: which ability gets which point-buy score, most important first (Ben, 2026-11-15). CON second for
 *  most; DEX takes the 14 except in heavy-armor classes, where STR is the tax and DEX gets the 10. */
const FIVE_E_PRIORITY: Record<string, string[]> = {
  artificer: ["int", "con", "dex", "wis", "str", "cha"],
  barbarian: ["str", "con", "dex", "wis", "cha", "int"],
  bard: ["cha", "con", "dex", "wis", "int", "str"],
  cleric: ["wis", "con", "dex", "str", "cha", "int"],
  druid: ["wis", "con", "dex", "int", "cha", "str"],
  fighter: ["str", "con", "wis", "dex", "cha", "int"],
  monk: ["dex", "wis", "con", "str", "int", "cha"],
  paladin: ["str", "cha", "con", "dex", "wis", "int"],
  ranger: ["dex", "con", "wis", "str", "int", "cha"],
  rogue: ["dex", "con", "wis", "int", "cha", "str"],
  sorcerer: ["cha", "con", "dex", "wis", "int", "str"],
  warlock: ["cha", "con", "dex", "wis", "int", "str"],
  wizard: ["int", "con", "dex", "wis", "cha", "str"],
};
const SEMI_OPTIMAL_SCORES = [15, 15, 14, 10, 8, 8];

/** The ability order for the class picked first, when the ruleset's abilities are 5e's six. */
function abilityPriority(definition: RulesetDefinition, state: RulesetBuilderState): string[] | null {
  const ids = definition.sheet.abilities.map((ability) => ability.id);
  const classStep = definition.sheet.builder?.steps.find((step) => step.kind === "catalog" && step.id === "class");
  const first = classStep ? state.picks?.[classStep.id]?.[0] : undefined;
  const order = first ? FIVE_E_PRIORITY[first.replace(/-(multiclass|third-class)$/, "")] : undefined;
  if (!order || ids.length !== order.length || !order.every((id) => ids.includes(id))) return null;
  return order;
}

/** The ruleset's point buy, spent the semi-optimal way, when it is 5e's (27 points, 8 to 15). */
function semiOptimalBase(
  definition: RulesetDefinition,
  step: Extract<BuilderStep, { kind: "abilities" }>,
  order: string[],
): Record<string, number> | null {
  const pointBuy = step.methods.pointBuy;
  if (!pointBuy || pointBuy.budget !== 27) return null;
  const cost = new Map(pointBuy.costs);
  if (SEMI_OPTIMAL_SCORES.some((score) => !cost.has(score))) return null;
  const ids = rulesetBuilderAbilityIds(definition, step);
  if (!order.every((id) => ids.includes(id))) return null;
  return Object.fromEntries(order.map((id, index) => [id, SEMI_OPTIMAL_SCORES[index]!]));
}

const fieldOf = (definition: RulesetDefinition, id: string) => definition.sheet.fields.find((field) => field.id === id);

const looseKey = (text: string) =>
  text
    .toLowerCase()
    .replace(/\(.*?\)/g, "")
    .replace(/[^a-z0-9]+/g, "");

/** The offered ids an answer names, by id or by label, up to `count`. Models answer with labels
 *  ("Circle of the Moon") or with "id (Label)" as often as with the bare id. */
function matchIds(
  answer: unknown,
  options: ReadonlyArray<{ id: string; label: string }>,
  count: number,
  repeat = false,
): string[] {
  const byKey = new Map<string, string>();
  for (const option of options) {
    byKey.set(looseKey(option.label), option.id);
    byKey.set(looseKey(option.id), option.id);
  }
  const wanted = (Array.isArray(answer) ? answer : [answer]).filter(
    (value): value is string => typeof value === "string" && !!value.trim(),
  );
  const out: string[] = [];
  for (const value of wanted) {
    if (out.length >= count) break;
    const id = options.some((option) => option.id === value) ? value : byKey.get(looseKey(value));
    if (id !== undefined && (repeat || !out.includes(id))) out.push(id);
  }
  return out;
}

/** `chosen`, topped up to `count` with the first offered. */
function fillIds(chosen: string[], offered: string[], count: number): string[] {
  const out = [...chosen];
  for (const id of offered) {
    if (out.length >= count) break;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** A question is asked at most twice: again when nothing in the first answer was offered. */
const MAX_ASKS = 2;

/** The answers keyed by question id. Models key them by the id, the id without its "pick:" prefix
 *  and counter ("level_bard" for "field:level_bard"), or the question's label. */
export function keyAnswers(questions: SheetQuestion[], raw: SheetAnswers): SheetAnswers {
  const byKey = new Map<string, unknown>();
  for (const [key, value] of Object.entries(raw)) byKey.set(looseKey(key), value);
  const out: SheetAnswers = {};
  for (const question of questions) {
    const bare = question.id.replace(/^(pick|field|choice):/, "").replace(/:\d+$/, "");
    const value =
      raw[question.id] ??
      byKey.get(looseKey(question.id)) ??
      byKey.get(looseKey(bare)) ??
      byKey.get(looseKey(question.label));
    if (value !== undefined) out[question.id] = value;
  }
  return out;
}

export interface FillRulesetBuilderInput {
  definition: RulesetDefinition;
  catalogs: RulesetCatalogEntriesById;
  build?: RulesetSheetBuild;
  state?: RulesetBuilderState;
  /** Answers the questions of one round; called at most once per round. */
  choose: (
    questions: SheetQuestion[],
    current: { build: RulesetSheetBuild; state: RulesetBuilderState },
  ) => Promise<SheetAnswers>;
}

/** Fill a builder from blank: the model's choices, the builder's numbers. */
export async function fillRulesetBuilder(
  input: FillRulesetBuilderInput,
): Promise<{ build: RulesetSheetBuild; state: RulesetBuilderState; rounds: number; rejected: string[] }> {
  const { definition, catalogs } = input;
  const steps = definition.sheet.builder?.steps ?? [];
  let build = input.build ?? defaultRulesetSheetBuild(definition);
  let state: RulesetBuilderState = structuredClone(input.state ?? {});
  const asks = new Map<string, number>();
  const ask = (id: string) => {
    const times = asks.get(id) ?? 0;
    if (times >= MAX_ASKS) return false;
    asks.set(id, times + 1);
    return true;
  };
  /** A question whose answer missed may be asked again; on its last ask the first options stand in. */
  const retry = (id: string) => (asks.get(id) ?? 0) < MAX_ASKS;
  const rejected: string[] = [];
  /** Field questions answered, so a level typed over is not asked again. */
  const answered = new Set<string>();
  let scored = false;
  let rounds = 0;

  const apply = () => {
    const applied = applyRulesetBuilder(definition, build, state, catalogs);
    build = applied.build;
    state = applied.state;
  };

  for (let round = 0; round < MAX_ROUNDS; round++) {
    apply();
    const remaining = rulesetBuilderRemaining(definition, build, state, catalogs);
    const questions: SheetQuestion[] = [];
    const settle: Array<(answers: SheetAnswers) => void> = [];
    let changedByCode = false;

    // Scores: the code's, once the class is known.
    const order = abilityPriority(definition, state);
    const abilitiesStep = steps.find((step) => step.kind === "abilities");
    if (order && abilitiesStep?.kind === "abilities" && !scored) {
      const base = semiOptimalBase(definition, abilitiesStep, order);
      if (base) {
        state = { ...state, method: "pointBuy", base };
        scored = true;
        changedByCode = true;
      }
    }

    for (const step of steps) {
      const open = remaining[step.id] ?? 0;
      if (step.kind === "catalog" && !step.takesAll && open > 0) {
        const picked = state.picks?.[step.id] ?? [];
        const offered = rulesetBuilderOptions(definition, step, state, catalogs, build).filter(
          (entry) => !picked.includes(entry.id),
        );
        if (offered.length === 0) continue;
        const id = `pick:${step.id}:${picked.length}`;
        if (!ask(id)) continue;
        const options = offered.slice(0, MAX_OPTIONS).map((entry) => ({ id: entry.id, label: entry.label }));
        const count = Math.min(open, options.length);
        questions.push({ id, label: step.label, count, options });
        settle.push((answers) => {
          const matched = matchIds(answers[id], options, count);
          if (matched.length === 0) {
            rejected.push(`${id}=${JSON.stringify(answers[id] ?? null)}`);
            if (retry(id)) return;
          }
          const ids = fillIds(
            matched,
            options.map((option) => option.id),
            count,
          );
          state = { ...state, picks: { ...state.picks, [step.id]: [...picked, ...ids] } };
        });
      } else if (step.kind === "fields") {
        for (const fieldId of rulesetBuilderShownFields(definition, step, build)) {
          const field = fieldOf(definition, fieldId);
          if (!field) continue;
          const value = build.fields[fieldId];
          // Empty fields wait for an answer. A number a pick wrote (a class's level 1) is asked
          // too: it is the level the player would type over.
          const builderSet = state.applied?.fields?.[fieldId] !== undefined && field.type === "number";
          const empty = value === undefined || value === "";
          if (!empty && !builderSet) continue;
          if (step.optional?.includes(fieldId) && !builderSet) continue;
          const id = `field:${fieldId}`;
          if (answered.has(id) || (field.type !== "number" && field.type !== "enum" && !empty)) continue;
          if (field.type !== "number" && field.type !== "enum" && field.type !== "text" && field.type !== "longtext")
            continue;
          if (!ask(id)) continue;
          // On its last ask a field left unanswered keeps what it has.
          const missed = (what: unknown) => {
            rejected.push(`${id}=${JSON.stringify(what ?? null)}`);
          };
          if (field.type === "number") {
            // Never below what a pick wrote: a class taken is at least its 1st level.
            const min = builderSet && typeof value === "number" ? Math.max(field.min, value) : field.min;
            questions.push({ id, label: field.label, number: { min, max: field.max } });
            settle.push((answers) => {
              const raw =
                typeof answers[id] === "string" || typeof answers[id] === "number" ? Number(answers[id]) : NaN;
              if (!Number.isFinite(raw)) return missed(answers[id]);
              answered.add(id);
              const clamped = Math.min(field.max, Math.max(min, field.integer ? Math.round(raw) : raw));
              build = { ...build, fields: { ...build.fields, [fieldId]: clamped } };
            });
          } else if (field.type === "enum") {
            const options = field.values.map((v) => ({ id: v, label: field.valueLabels?.[v] ?? v }));
            questions.push({ id, label: field.label, count: 1, options });
            settle.push((answers) => {
              const matched = matchIds(answers[id], options, 1);
              if (matched.length === 0) {
                missed(answers[id]);
                if (retry(id)) return;
              }
              answered.add(id);
              const [pick] = fillIds(matched, field.values, 1);
              if (pick !== undefined) build = { ...build, fields: { ...build.fields, [fieldId]: pick } };
            });
          } else {
            questions.push({ id, label: field.label, text: true });
            settle.push((answers) => {
              const text = typeof answers[id] === "string" ? (answers[id] as string).trim() : "";
              if (!text) return missed(answers[id]);
              answered.add(id);
              build = { ...build, fields: { ...build.fields, [fieldId]: text.slice(0, field.maxLength) } };
            });
          }
        }
      }
    }

    // Ability increases a pick lets the player place: the top of the order, as far as each may go.
    for (const slot of rulesetBuilderAbilitySlots(definition, state, catalogs, build)) {
      const need = slot.count - slot.chosen.length;
      if (need <= 0) continue;
      const ranked = order ? [...slot.from].sort((a, b) => order.indexOf(a) - order.indexOf(b)) : slot.from;
      // Each increase to the highest-ranked score it can still raise, held under the choice's cap.
      const scores = { ...build.abilities };
      const chosen: string[] = [];
      for (let n = 0; n < need; n++) {
        const id = ranked.find(
          (ability) =>
            (slot.repeat || !chosen.includes(ability)) &&
            (slot.upTo === undefined || (scores[ability] ?? 0) + slot.amount <= slot.upTo),
        );
        if (id === undefined) break;
        chosen.push(id);
        scores[id] = (scores[id] ?? 0) + slot.amount;
      }
      state = { ...state, abilityChoices: { ...state.abilityChoices, [slot.key]: [...slot.chosen, ...chosen] } };
      changedByCode = true;
    }

    for (const slot of [
      ...rulesetBuilderTrainedSlots(definition, state, catalogs, build).map((slot) => ({
        slot,
        into: "trainedChoices" as const,
        label: slot.what === "skills" ? "Skill proficiencies" : "Saving throw proficiencies",
      })),
      ...rulesetBuilderEntrySlots(definition, state, catalogs, build).map((slot) => ({
        slot,
        into: "entryChoices" as const,
        label: definition.catalogs?.find((catalog) => catalog.id === slot.catalog)?.label ?? slot.catalog,
      })),
    ]) {
      const need = Math.min(slot.slot.count, slot.slot.from.length) - slot.slot.chosen.length;
      if (need <= 0) continue;
      const id = `choice:${slot.slot.key}`;
      if (!ask(id)) continue;
      const offered = slot.slot.from.filter((value) => !slot.slot.chosen.includes(value));
      const labels =
        slot.into === "entryChoices"
          ? new Map(
              (catalogs[(slot.slot as { catalog: string }).catalog] ?? []).map((entry) => [entry.id, entry.label]),
            )
          : new Map(
              (slot.slot.stepId && (slot.slot as { what?: string }).what === "saves"
                ? definition.sheet.saves
                : definition.sheet.skills
              ).map((entry) => [entry.id, entry.label]),
            );
      const options = offered.slice(0, MAX_OPTIONS).map((value) => ({ id: value, label: labels.get(value) ?? value }));
      const from = slot.slot.entry ? ` (from ${slot.slot.entry.label})` : "";
      questions.push({ id, label: `${slot.label}${from}`, count: need, options });
      settle.push((answers) => {
        const matched = matchIds(answers[id], options, need);
        if (matched.length === 0) {
          rejected.push(`${id}=${JSON.stringify(answers[id] ?? null)}`);
          if (retry(id)) return;
        }
        const ids = fillIds(
          matched,
          options.map((option) => option.id),
          need,
        );
        state = {
          ...state,
          [slot.into]: { ...state[slot.into], [slot.slot.key]: [...slot.slot.chosen, ...ids] },
        };
      });
    }

    if (questions.length === 0) {
      if (!changedByCode) break;
      continue;
    }
    rounds++;
    const answers = keyAnswers(questions, await input.choose(questions, { build, state }));
    for (const fill of settle) fill(answers);
  }
  apply();
  return { build, state, rounds, rejected };
}

// ── The chat around it ──

export type SuggestRoleplaySheetOutcome =
  { ok: true; envelope: RulesetSheetEnvelope; rounds: number } | { ok: false; status: 400 | 404 | 409; error: string };

function promptFor(args: {
  rulesetName: string;
  name: string;
  card: string;
  story: string;
  party: string;
  sofar: string;
  questions: SheetQuestion[];
}): Array<{ role: "system" | "user"; content: string }> {
  const lines = args.questions.map((question) => {
    if (question.number)
      return `- ${question.id}: ${question.label}. A number from ${question.number.min} to ${question.number.max}.`;
    if (question.text) return `- ${question.id}: ${question.label}. A short text.`;
    const options = (question.options ?? []).map((option) => `${option.id} (${option.label})`).join("; ");
    return `- ${question.id}: ${question.label}. Choose ${question.count}: ${options}`;
  });
  return [
    {
      role: "system",
      content: [
        `You build a ${args.rulesetName} character sheet for ${args.name}, a character in an ongoing story.`,
        `Choose what fits who ${args.name} is in their card and in the story: their abilities, training and powers as shown, and a level that matches what they have done and the party they travel with.`,
        `Answer with one JSON object and nothing else. Its keys are the question ids. For a choice, give a list of the option ids (the part before the parentheses), exactly as many as asked. For a number, give a number. For a text, give a short string.`,
      ].join("\n"),
    },
    {
      role: "user",
      content: [
        `CHARACTER CARD (${args.name}):\n${args.card || "(no card text)"}`,
        args.story ? `RECENT STORY:\n${args.story}` : "",
        args.party ? `PARTY:\n${args.party}` : "",
        args.sofar ? `CHOSEN SO FAR:\n${args.sofar}` : "",
        `QUESTIONS:\n${lines.join("\n")}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
    },
  ];
}

/** The first JSON object in a reply; models wrap it in prose or a code fence. */
function readAnswers(text: string): SheetAnswers {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return {};
  const parsed = parseJsonOrNull(text.slice(start, end + 1));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as SheetAnswers) : {};
}

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

/** What the card says about a member: a character in the chat, else the persona. */
async function memberCardText(
  db: DB,
  chat: { characterIds: unknown; personaId: string | null },
  name: string,
): Promise<string> {
  const characters = createCharactersStorage(db);
  const key = normalizeCharacterLookupName(name);
  const ids = parseJsonOrNull(chat.characterIds);
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== "string" || id.startsWith("npc:")) continue;
    const row = await characters.getById(id);
    const data = row ? (parseJsonOrNull(row.data) as Record<string, unknown> | null) : null;
    if (!data || typeof data.name !== "string" || normalizeCharacterLookupName(data.name) !== key) continue;
    return ["description", "personality", "backstory", "appearance"]
      .map((field) => (typeof data[field] === "string" ? (data[field] as string).trim() : ""))
      .filter(Boolean)
      .join("\n\n")
      .replaceAll("{{char}}", name);
  }
  if (chat.personaId) {
    const persona = await characters.getPersona(chat.personaId).then((row) => (row ? readPersonaFields(row) : null));
    if (persona && normalizeCharacterLookupName(persona.name ?? "") === key) {
      return [persona.description, persona.personality, persona.backstory]
        .filter((text): text is string => typeof text === "string" && !!text.trim())
        .join("\n\n");
    }
  }
  return "";
}

/** "Choose" answers as readable lines, so a later round knows what was taken. */
function describeSoFar(definition: RulesetDefinition, build: RulesetSheetBuild, state: RulesetBuilderState): string {
  const lines: string[] = [];
  for (const step of definition.sheet.builder?.steps ?? []) {
    const picks = state.picks?.[step.id];
    if (step.kind === "catalog" && !step.takesAll && picks?.length) lines.push(`${step.label}: ${picks.join(", ")}`);
  }
  const scores = definition.sheet.abilities
    .map((ability) => `${ability.id} ${build.abilities[ability.id] ?? "?"}`)
    .join(", ");
  lines.push(`Ability scores: ${scores}`);
  return lines.join("\n");
}

/** Build `name`'s blank sheet in a Roleplay chat and save it to the chat's card, ready for review. */
export async function suggestRoleplaySheet(
  db: DB,
  input: { chatId: string; name: string; signal?: AbortSignal; debugMode?: boolean },
): Promise<SuggestRoleplaySheetOutcome> {
  const chats = createChatsStorage(db);
  const chat = await chats.getById(input.chatId);
  if (!chat) return { ok: false, status: 404, error: "Chat not found" };
  const metadata = readMetadata(chat.metadata);
  const ref = metadata.gameRuleset as { id?: string } | null | undefined;
  if (!ref?.id) return { ok: false, status: 409, error: "This chat plays by no ruleset." };
  const registered = (await loadRulesetRegistry(db)).get(ref.id);
  if (!registered) return { ok: false, status: 400, error: `The ruleset "${ref.id}" is not installed.` };
  const definition = registered.definition;
  if (!definition.sheet.builder) return { ok: false, status: 409, error: "This ruleset has no guided builder." };

  const cards = (Array.isArray(metadata.gameCharacterCards) ? metadata.gameCharacterCards : []) as GameCharacterCard[];
  const key = normalizeCharacterLookupName(input.name);
  const card = cards.find((entry) => normalizeCharacterLookupName(entry.name ?? "") === key);
  if (!card) return { ok: false, status: 404, error: `${input.name} has no sheet in this chat.` };
  const stored = readRulesetSheetEnvelope(definition, card.rulesetSheet);
  if (stored && !rulesetSheetBuildIsBlank(definition, stored.build)) {
    return { ok: false, status: 409, error: `${input.name}'s sheet is not blank; edit it in the builder instead.` };
  }

  const catalogs: RulesetCatalogEntriesById = {};
  for (const id of rulesetBuilderCatalogIds(definition)) {
    const header = definition.catalogs?.find((catalog) => catalog.id === id);
    if (!header) continue;
    const read = await loadRulesetCatalogEntries(registered.packageId, definition, header);
    if (read.ok) catalogs[id] = read.entries;
  }

  const connections = createConnectionsStorage(db);
  const connection = await resolveChatSummaryConnection({
    chatConnectionId: chat.connectionId,
    chatMetadata: metadata,
    connections,
    resolveBaseUrl,
  });
  if (!connection.ok) return { ok: false, status: 400, error: connection.error };

  const cardText = clip(await memberCardText(db, chat, input.name), 6000);
  const recent = await chats.listMessagesPaginated(input.chatId, 12);
  const story = clip(
    recent
      .map((message) => `${message.role === "user" ? "Player" : "Narrator"}: ${String(message.content ?? "").trim()}`)
      .filter((line) => line.length > 10)
      .join("\n\n"),
    8000,
  );
  const party = cards
    .filter((entry) => normalizeCharacterLookupName(entry.name ?? "") !== key)
    .map((entry) => {
      const sheet = readRulesetSheetEnvelope(definition, entry.rulesetSheet);
      const fields = sheet?.build.fields ?? {};
      const levels = Object.entries(fields)
        .filter(([id, value]) => id.startsWith("level_") && typeof value === "number" && value > 0)
        .map(([id, value]) => `${id.slice(6)} ${value}`);
      return `- ${entry.name}: ${[fields.class, levels.join(" / ")].filter(Boolean).join(", ") || "no sheet yet"}`;
    })
    .join("\n");

  const result = await fillRulesetBuilder({
    definition,
    catalogs,
    build: stored?.build ?? defaultRulesetSheetBuild(definition),
    choose: async (questions, current) => {
      input.signal?.throwIfAborted();
      const messages = promptFor({
        rulesetName: definition.name,
        name: input.name,
        card: cardText,
        story,
        party,
        sofar: describeSoFar(definition, current.build, current.state),
        questions,
      });
      logDebugOverride(
        input.debugMode === true || isDebugAgentsEnabled(),
        "[debug/roleplay/sheet-suggest/%s] prompt:\n%s",
        input.name,
        debugJson(messages),
      );
      const reply = await connection.provider.chatComplete(messages, {
        model: connection.model,
        signal: input.signal,
        maxTokens: 2048,
        temperature: 0.4,
        enabledParameters: { ...connection.enabledParameters, temperature: true, maxTokens: true },
        ...(connection.reasoning ?? {}),
      });
      const answers = readAnswers(reply.content ?? "");
      const keyed = keyAnswers(questions, answers);
      if (Object.keys(keyed).length === 0) {
        logger.warn(
          "[roleplay/sheet-suggest] %s: a reply that answers no question (finish %s): %s",
          input.name,
          reply.finishReason ?? "?",
          JSON.stringify((reply.content ?? "").slice(0, 400)),
        );
      }
      logger.info(
        "[roleplay/sheet-suggest] %s in %s: %d questions, %d answered",
        input.name,
        input.chatId,
        questions.length,
        Object.keys(keyed).length,
      );
      return answers;
    },
  });
  if (result.rejected.length > 0) {
    logger.warn(
      "[roleplay/sheet-suggest] %s: answers that named no option: %s",
      input.name,
      result.rejected.join("; ").slice(0, 1500),
    );
  }

  const envelope: RulesetSheetEnvelope = {
    v: definition.sheet.version,
    build: result.build,
    builder: result.state,
  } as RulesetSheetEnvelope;
  await chats.patchMetadata(input.chatId, (current) => {
    const now = (Array.isArray(current.gameCharacterCards) ? current.gameCharacterCards : []) as GameCharacterCard[];
    return {
      gameCharacterCards: now.map((entry) =>
        normalizeCharacterLookupName(entry.name ?? "") === key ? { ...entry, rulesetSheet: envelope } : entry,
      ),
    };
  });
  return { ok: true, envelope, rounds: result.rounds };
}
