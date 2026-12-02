// ──────────────────────────────────────────────
// custom-mods: fill a Roleplay member's 5e ruleset sheet from their D&D Beyond character
//
// The player pastes a D&D Beyond character link in Chat Settings > Ruleset. The server reads the
// character-service JSON (public characters need no login; for a private one the player pastes their
// D&D Beyond CobaltSession cookie, which is traded for a short-lived token and never stored),
// maps it onto the sheet and saves it on the chat's copy of the card, never the library card. The
// sheet then opens for review.
//
// The JSON holds raw choices, not the numbers D&D Beyond prints, so the few printed numbers the
// sheet stores (AC, max HP, speed) are worked out here; everything else the ruleset derives itself.
// Every value goes through the ruleset's own field and column specs (unknown ids dropped, text cut
// to the column's limit, numbers clamped), so the same mapping serves 5e-2024 and 5e-2014.
//
// ponytail: the AC arithmetic covers worn armor, shields, unarmored formulas (Unarmored Defense,
// Draconic Resilience), item, feat and custom bonuses and the AC override, as ddb-importer reads
// them; Mage Armor and other spell ACs are not on the sheet's JSON and stay for review. Upgrade
// path: ddb-importer's src/parser/character/ac.ts covers the rest (dual wielder, natural armor).
// ──────────────────────────────────────────────
import {
  normalizeCharacterLookupName,
  readRulesetSheetEnvelope,
  rulesetSheetBuildIssues,
  RULESET_SHEET_MAX_BYTES,
  type GameCharacterCard,
  type RulesetDefinition,
  type RulesetSheetBuild,
  type RulesetSheetEnvelope,
} from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import { logger } from "../../lib/logger.js";
import { createChatsStorage } from "../storage/chats.storage.js";
import { parseJsonRecord as readMetadata } from "../../utils/large-json.js";
import { loadRulesetRegistry } from "./ruleset-registry.service.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- D&D Beyond's JSON is untyped and read defensively */
type Ddb = any;

const ABILITIES = ["str", "dex", "con", "int", "wis", "cha"] as const;
const ABILITY_NAMES = ["strength", "dexterity", "constitution", "intelligence", "wisdom", "charisma"];
const KNOWN_LIST_CLASSES = new Set(["bard", "ranger", "sorcerer", "warlock"]);
const FETCH_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** The character id in a D&D Beyond link (`/characters/123`, `/profile/x/characters/123`) or a bare id. */
export function dndBeyondCharacterId(input: string): string | null {
  const text = input.trim();
  if (/^\d{3,12}$/.test(text)) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!/(^|\.)dndbeyond\.com$/i.test(url.hostname)) return null;
  return url.pathname.match(/\/characters\/(\d{3,12})(?:\/|$)/)?.[1] ?? null;
}

const stripHtml = (html: unknown) =>
  String(html ?? "")
    .replace(/<\/(p|li|tr|h\d|dt|dd)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;/g, "’")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();

/** Cut at a sentence end when one falls in the last half, else hard with an ellipsis. */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf(".\n"));
  return sentence > max / 2 ? head.slice(0, sentence + 1) : `${head.trimEnd()}…`;
}

const abilityMod = (score: number) => Math.floor((score - 10) / 2);

/** Every active modifier: item ones only for equipped (and, when asked, attuned) items. */
function activeModifiers(c: Ddb): Ddb[] {
  const equipped = new Map<number, Ddb>();
  for (const item of c.inventory ?? []) if (item?.equipped) equipped.set(item.definition?.id, item);
  const out: Ddb[] = [];
  for (const [source, list] of Object.entries(c.modifiers ?? {})) {
    for (const mod of (list as Ddb[]) ?? []) {
      if (source === "item") {
        const item = equipped.get(mod.componentId);
        if (!item || (mod.requiresAttunement && !item.isAttuned)) continue;
      }
      out.push({ ...mod, source });
    }
  }
  return out;
}

const modValue = (mod: Ddb) => Number(mod.value ?? mod.fixedValue ?? 0) || 0;

/** The ruleset-free reading of a D&D Beyond character: what the sheet is filled from. */
export function readDndBeyondCharacter(c: Ddb) {
  const mods = activeModifiers(c);
  const of = (type: string, subType?: string) =>
    mods.filter((m) => m.type === type && (subType === undefined || m.subType === subType));

  const abilities: Record<string, number> = {};
  ABILITIES.forEach((id, i) => {
    const statId = i + 1;
    const pick = (list: Ddb[]) => list?.find((s: Ddb) => s.id === statId)?.value;
    const override = pick(c.overrideStats);
    if (typeof override === "number" && override > 0) {
      abilities[id] = override;
      return;
    }
    let score = (pick(c.stats) ?? 10) + (pick(c.bonusStats) ?? 0);
    for (const m of of("bonus", `${ABILITY_NAMES[i]}-score`)) score += modValue(m);
    for (const m of of("set", `${ABILITY_NAMES[i]}-score`)) score = Math.max(score, modValue(m));
    abilities[id] = Math.min(score, 30);
  });

  const classes = (c.classes ?? []).map((entry: Ddb) => ({
    id: entry.id,
    key: String(entry.definition?.name ?? "")
      .toLowerCase()
      .replace(/[^a-z]/g, ""),
    name: String(entry.definition?.name ?? ""),
    level: Number(entry.level) || 0,
    starting: entry.isStartingClass === true,
    subclass: String(entry.subclassDefinition?.name ?? ""),
    hitDie: Number(entry.definition?.hitDice) || 8,
    castingAbility:
      ABILITIES[(entry.subclassDefinition?.spellCastingAbilityId ?? entry.definition?.spellCastingAbilityId) - 1],
    features: [
      ...(entry.classFeatures ?? []),
      ...(entry.subclassDefinition?.classFeatures ?? []).map((definition: Ddb) => ({ definition })),
    ],
  }));
  classes.sort((a: Ddb, b: Ddb) => Number(b.starting) - Number(a.starting) || b.level - a.level);
  const totalLevel = classes.reduce((sum: number, entry: Ddb) => sum + entry.level, 0) || 1;
  const proficiencyBonus = 2 + Math.floor((totalLevel - 1) / 4);

  // Training: a skill or save the character is proficient in, and the tiers above.
  const tier: Record<string, number> = { "half-proficiency": 1, proficiency: 2, expertise: 3 };
  const training = new Map<string, number>();
  for (const m of mods) {
    const rank = tier[m.type];
    if (rank && typeof m.subType === "string") training.set(m.subType, Math.max(training.get(m.subType) ?? 0, rank));
  }

  // AC: worn armor (Dex capped by its type) or the best unarmored formula, plus shields and bonuses.
  // Unarmored formulas are `set unarmored-armor-class` modifiers: 10 + Dex (capped or ignored by
  // other modifiers) + the modifier of the ability in `statId` (Wis, Con) + a flat `value`.
  const statMod = (statId: unknown) => {
    const id = ABILITIES[Number(statId) - 1];
    return id ? abilityMod(abilities[id] ?? 10) : 0;
  };
  const dex = abilityMod(abilities.dex ?? 10);
  const sum = (list: Ddb[]) => list.reduce((total, m) => total + modValue(m), 0);
  let armorBase: number | null = null;
  let shield = 0;
  for (const item of c.inventory ?? []) {
    const d = item?.definition;
    if (!item?.equipped || d?.filterType !== "Armor") continue;
    const ac = Number(d.armorClass) || 0;
    const mediumDex = Math.max(2, ...of("set", "ac-max-dex-armored-modifier").map(modValue));
    let base: number | null = null;
    if (d.armorTypeId === 4) shield = Math.max(shield, ac);
    else if (d.armorTypeId === 1) base = ac + dex;
    else if (d.armorTypeId === 2) base = ac + Math.min(dex, mediumDex);
    else if (d.armorTypeId === 3) base = ac;
    if (base !== null) armorBase = Math.max(armorBase ?? 0, base);
  }
  let bodyAc: number;
  if (armorBase === null) {
    const dexCap = of("ignore", "unarmored-dex-ac-bonus").length
      ? 0
      : Math.min(20, ...of("set", "ac-max-dex-modifier").map(modValue));
    const formulas = of("set", "unarmored-armor-class")
      .filter((m) => m.isGranted !== false)
      .map((m) => 10 + Math.max(0, Math.min(dex, dexCap)) + statMod(m.statId) + modValue(m));
    bodyAc = Math.max(10 + dex, ...formulas) + sum(of("bonus", "unarmored-armor-class"));
  } else bodyAc = armorBase + sum(of("bonus", "armored-armor-class"));
  // characterValues: typeId 1 is the player's AC override; 2 and 3 are their magic and misc bonuses.
  const values = (Array.isArray(c.characterValues) ? c.characterValues : []) as Ddb[];
  const override = Number(values.find((v) => v?.typeId === 1)?.value) || 0;
  const custom = values
    .filter((v) => v?.typeId === 2 || v?.typeId === 3)
    .reduce((t, v) => t + (Number(v.value) || 0), 0);
  const ac = override > 0 ? override : bodyAc + shield + sum(of("bonus", "armor-class")) + custom;

  const conMod = abilityMod(abilities.con ?? 10);
  const hpPerLevel = of("bonus", "hit-points-per-level").reduce((sum, m) => sum + modValue(m), 0);
  const hpMax =
    Number(c.overrideHitPoints) > 0
      ? Number(c.overrideHitPoints)
      : (Number(c.baseHitPoints) || 0) + (Number(c.bonusHitPoints) || 0) + (conMod + hpPerLevel) * totalLevel;

  const walk = Number(c.race?.weightSpeeds?.normal?.walk) || 30;
  const speeds = {
    speed:
      Math.max(walk, ...of("set", "innate-speed-walking").map(modValue)) +
      of("bonus", "speed").reduce((s, m) => s + modValue(m), 0),
    fly_speed: Math.max(
      Number(c.race?.weightSpeeds?.normal?.fly) || 0,
      ...of("set", "innate-speed-flying").map(modValue),
    ),
    swim_speed: Math.max(
      Number(c.race?.weightSpeeds?.normal?.swim) || 0,
      ...of("set", "innate-speed-swimming").map(modValue),
    ),
    climb_speed: Math.max(
      Number(c.race?.weightSpeeds?.normal?.climb) || 0,
      ...of("set", "innate-speed-climbing").map(modValue),
    ),
  };

  // Features: class and subclass features up to the class's level, species traits, feats.
  const resistByComponent = new Map<number, string[]>();
  for (const m of of("resistance")) {
    const list = resistByComponent.get(m.componentId) ?? [];
    list.push(String(m.subType).replace(/-/g, " "));
    resistByComponent.set(m.componentId, list);
  }
  const darkvisionByComponent = new Map<number, number>();
  for (const m of of("set-base", "darkvision")) darkvisionByComponent.set(m.componentId, modValue(m));
  const features: { name: string; class: string; text: string; resist?: string; darkvision?: number }[] = [];
  const seen = new Set<string>();
  const addFeature = (d: Ddb, group: string) => {
    const name = String(d?.name ?? "").trim();
    if (!name || d?.hideInSheet === true || seen.has(name.toLowerCase())) return;
    seen.add(name.toLowerCase());
    const row: (typeof features)[number] = { name, class: group, text: stripHtml(d.description || d.snippet) };
    const resist = resistByComponent.get(d.id);
    if (resist) {
      row.resist = resist.join(", ");
      resistByComponent.delete(d.id);
    }
    const darkvision = darkvisionByComponent.get(d.id);
    if (darkvision) {
      row.darkvision = darkvision;
      darkvisionByComponent.delete(d.id);
    }
    features.push(row);
  };
  for (const entry of classes) {
    const own = entry.features
      .map((f: Ddb) => f.definition)
      .filter((d: Ddb) => d && (Number(d.requiredLevel) || 0) <= entry.level)
      .sort(
        (a: Ddb, b: Ddb) =>
          (a.requiredLevel ?? 0) - (b.requiredLevel ?? 0) || (a.displayOrder ?? 0) - (b.displayOrder ?? 0),
      );
    for (const d of own) addFeature(d, entry.key);
  }
  for (const trait of c.race?.racialTraits ?? []) addFeature(trait.definition, "species");
  for (const feat of c.feats ?? []) addFeature(feat.definition, "feat");
  // A resistance or darkvision whose source is not a listed feature (an item, a choice) gets its own row.
  const leftoverResist = [...resistByComponent.values()].flat();
  if (leftoverResist.length)
    features.push({ name: "Resistances", class: "other", text: "", resist: leftoverResist.join(", ") });
  const leftoverDark = Math.max(0, ...darkvisionByComponent.values());
  if (leftoverDark) features.push({ name: "Darkvision", class: "other", text: "", darkvision: leftoverDark });

  // Spells: the class lists (prepared as D&D Beyond marks them) and every granted spell.
  const classKeyById = new Map(classes.map((entry: Ddb) => [entry.id, entry.key]));
  const level1 = classes[0];
  const spellRows = new Map<string, Ddb>();
  const attackSpells: Ddb[] = [];
  const addSpell = (s: Ddb, classKey: string, alwaysPrepared: boolean) => {
    const d = s?.definition;
    const name = String(d?.name ?? "").trim();
    if (!name) return;
    const level = Number(d.level) || 0;
    const prepared =
      alwaysPrepared ||
      level === 0 ||
      s.prepared === true ||
      s.alwaysPrepared === true ||
      (KNOWN_LIST_CLASSES.has(classKey) && s.countsAsKnownSpell !== false);
    const key = name.toLowerCase();
    const existing = spellRows.get(key);
    if (existing) {
      existing.prepared ||= prepared;
      return;
    }
    spellRows.set(key, {
      name,
      class: classKey,
      level,
      prepared,
      ritual: d.ritual === true,
      concentration: d.concentration === true,
      ...(key === "eldritch blast" ? { eldritch_blast: 1 } : {}),
    });
    if (d.requiresAttackRoll && level === 0) attackSpells.push(d);
  };
  for (const list of c.classSpells ?? [])
    for (const s of list.spells ?? []) addSpell(s, classKeyById.get(list.characterClassId) ?? level1?.key ?? "", false);
  for (const list of Object.values(c.spells ?? {}))
    for (const s of (list as Ddb[]) ?? []) addSpell(s, level1?.key ?? "", true);

  // Attacks: equipped weapons, then attack cantrips with their dice scaled by character level.
  const attacks: Ddb[] = [];
  for (const item of c.inventory ?? []) {
    const d = item?.definition;
    if (!item?.equipped || d?.filterType !== "Weapon" || !d.damage?.diceString) continue;
    const props = new Set<string>((d.properties ?? []).map((p: Ddb) => String(p.name).toLowerCase()));
    const ranged = d.attackType === 2;
    const magic = mods.filter((m) => m.source === "item" && m.componentId === d.id && m.subType === "magic");
    attacks.push({
      name: d.name,
      ability: props.has("finesse") ? "finesse" : ranged ? "dex" : "str",
      proficient: true,
      finesse_or_ranged: props.has("finesse") || ranged,
      loading: props.has("loading"),
      bonus: magic.reduce((sum, m) => sum + modValue(m), 0),
      damage: d.damage.diceString,
      damage_type: String(d.damageType ?? "").toLowerCase(),
      reach: ranged ? 0 : props.has("reach") ? 10 : 5,
      range: ranged || props.has("thrown") ? Number(d.range) || 0 : 0,
      long_range: ranged || props.has("thrown") ? Number(d.longRange) || 0 : 0,
    });
  }
  const castingAbility = level1?.castingAbility ?? "int";
  const tierCount = 1 + [5, 11, 17].filter((at) => totalLevel >= at).length;
  for (const d of attackSpells) {
    const damage = (d.modifiers ?? []).find((m: Ddb) => m.type === "damage" && m.die?.diceString);
    if (!damage) continue;
    const count = Number(damage.die.diceCount) || 1;
    const dice =
      d.scaleType === "characterlevel" ? `${count * tierCount}d${damage.die.diceValue}` : damage.die.diceString;
    attacks.push({
      name: d.name,
      ability: castingAbility,
      proficient: true,
      finesse_or_ranged: false,
      damage: dice,
      damage_type: String(damage.subType ?? "").toLowerCase(),
      reach: d.range?.origin === "Touch" ? 5 : 0,
      range: Number(d.range?.rangeValue) || 0,
    });
  }

  // Proficiencies: armor, weapons and tools (skills and saves are training), then languages.
  const proficiencies: string[] = [];
  for (const m of of("proficiency")) {
    const sub = String(m.subType ?? "");
    const name = String(m.friendlySubtypeName ?? sub);
    if (sub.endsWith("-saving-throws") || sub.startsWith("choose-") || !name) continue;
    if (/(-armor|^shields)$/.test(sub)) proficiencies.push(`Armor: ${name}`);
    else if (/-weapons$/.test(sub)) proficiencies.push(`Weapons: ${name}`);
    else if (/(tools|supplies|kit|instrument|set|utensils)$/.test(sub) || /tools|supplies|kit/i.test(name))
      proficiencies.push(`Tools: ${name}`);
  }
  for (const m of of("language")) proficiencies.push(`Languages: ${m.friendlySubtypeName ?? m.subType}`);
  const martial = training.has("martial-weapons");

  return {
    name: String(c.name ?? ""),
    abilities,
    training,
    classes,
    totalLevel,
    proficiencyBonus,
    ac,
    hpMax,
    speeds,
    race: String(c.race?.fullName ?? ""),
    background: String(c.background?.definition?.name ?? c.background?.customBackground?.name ?? ""),
    xp: Number(c.currentXp) || 0,
    castingAbility,
    weaponTraining: martial ? "simple_martial" : "simple_named",
    features,
    spells: [...spellRows.values()],
    attacks,
    proficiencies: [...new Set(proficiencies)],
  };
}

type Spec = { type: string; maxLength?: number; min?: number; max?: number; values?: string[] };

/** The value as the spec takes it, or undefined when it cannot. */
function fit(spec: Spec | undefined, value: unknown): unknown {
  if (!spec || value === undefined || value === null) return undefined;
  switch (spec.type) {
    case "number": {
      const n = Number(value);
      if (!Number.isFinite(n)) return undefined;
      return Math.min(spec.max ?? n, Math.max(spec.min ?? n, Math.round(n)));
    }
    case "text":
    case "longtext":
      return cutText(String(value), spec.maxLength ?? 80);
    case "enum":
      return spec.values?.includes(String(value)) ? String(value) : undefined;
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    case "dice":
      return /^\d+d\d+$/.test(String(value)) ? String(value) : undefined;
    default:
      return undefined;
  }
}

/** Fill the ruleset's sheet from a D&D Beyond character; `textLimit` caps long descriptions further. */
export function dndBeyondSheetBuild(
  definition: RulesetDefinition,
  character: Ddb,
  textLimit = Infinity,
): RulesetSheetBuild {
  const read = readDndBeyondCharacter(character);
  const sheet = definition.sheet as Ddb;
  const fieldSpecs = new Map<string, Spec>((sheet.fields ?? []).map((f: Ddb) => [f.id, f]));
  const fields: Record<string, unknown> = {};
  const setField = (id: string, value: unknown) => {
    const fitted = fit(fieldSpecs.get(id), value);
    if (fitted !== undefined) fields[id] = fitted;
  };
  for (const id of fieldSpecs.keys()) if (id.startsWith("level_")) setField(id, 0);
  for (const entry of read.classes)
    setField(`level_${entry.key}`, (Number(fields[`level_${entry.key}`]) || 0) + entry.level);
  const [first, second] = read.classes;
  setField("class", read.classes.map((entry: Ddb) => entry.name).join(" / "));
  if (first) setField("first_class", first.key);
  setField("second_class", second?.key ?? "none");
  setField(
    "subclass",
    read.classes
      .map((entry: Ddb) => entry.subclass)
      .filter(Boolean)
      .join(" / "),
  );
  setField("race", read.race);
  setField("background", read.background);
  setField("xp", read.xp);
  setField("ac", read.ac);
  setField("hp_max", read.hpMax);
  if (first) setField("hit_die", `d${first.hitDie}`);
  for (const [id, value] of Object.entries(read.speeds)) setField(id, value);
  setField("spellcasting_ability", read.castingAbility);
  setField("weapon_training", read.weaponTraining);

  const abilities: Record<string, number> = {};
  for (const ability of sheet.abilities ?? []) {
    const score = read.abilities[ability.id];
    if (typeof score === "number")
      abilities[ability.id] = Math.min(ability.max ?? 30, Math.max(ability.min ?? 1, score));
  }

  const tiers: string[] = ((definition as Ddb).resolution?.proficiencyTiers ?? []).map((tier: Ddb) => tier.id);
  const tierFor = (rank: number) =>
    rank >= 3 && tiers.includes("expertise")
      ? "expertise"
      : rank >= 2
        ? "proficient"
        : rank >= 1 && tiers.includes("half")
          ? "half"
          : undefined;
  const skills: Record<string, string> = {};
  for (const skill of sheet.skills ?? []) {
    // Thieves' tools is a tool on D&D Beyond; the ruleset counts it from the Proficiencies list.
    const rank = read.training.get(String(skill.id).replace(/_/g, "-"));
    const chosen = rank && !/tools$/.test(skill.id) ? tierFor(rank) : undefined;
    if (chosen) skills[skill.id] = chosen;
  }
  const saves: Record<string, string> = {};
  for (const save of sheet.saves ?? []) {
    const index = ABILITIES.indexOf(save.ability);
    if (index >= 0 && (read.training.get(`${ABILITY_NAMES[index]}-saving-throws`) ?? 0) >= 2)
      saves[save.id] = "proficient";
  }

  const lists: Record<string, Record<string, unknown>[]> = {};
  const fillList = (id: string, rows: Record<string, unknown>[]) => {
    const list = (sheet.lists ?? []).find((entry: Ddb) => entry.id === id);
    if (!list) return;
    const columns = new Map<string, Spec>(list.columns.map((column: Ddb) => [column.id, column]));
    lists[id] = rows.slice(0, list.maxItems ?? rows.length).flatMap((row) => {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(row)) {
        const spec = columns.get(key);
        const fitted = fit(
          spec?.type === "longtext" ? { ...spec, maxLength: Math.min(spec.maxLength ?? 800, textLimit) } : spec,
          value,
        );
        if (fitted !== undefined && fitted !== "") out[key] = fitted;
      }
      return list.columns.some((column: Ddb) => column.required && out[column.id] === undefined) ? [] : [out];
    });
  };
  const spellClasses = new Set<string>(
    ((sheet.lists ?? []).find((l: Ddb) => l.id === "spells")?.columns ?? []).find((col: Ddb) => col.id === "class")
      ?.values ?? [],
  );
  fillList("attacks", read.attacks);
  fillList(
    "spells",
    read.spells.map((row) => ({ ...row, class: spellClasses.has(row.class) ? row.class : "any" })),
  );
  fillList("features", read.features);
  fillList(
    "proficiencies",
    read.proficiencies.map((name) => ({ name })),
  );
  fillList("counters", []);

  return { abilities, skills, saves, bonuses: {}, fields, lists } as RulesetSheetBuild;
}

export type DndBeyondImportOutcome =
  { ok: true; envelope: RulesetSheetEnvelope; characterName: string } | { ok: false; status: number; error: string };

const USER_AGENT = "Mozilla/5.0 (Marinara Engine sheet import)";

/** Trade the player's CobaltSession cookie for the bearer token D&D Beyond's services take (as ddb-proxy does). */
async function dndBeyondToken(
  cobalt: string,
  signal: AbortSignal,
): Promise<{ ok: true; token: string } | { ok: false; status: number; error: string }> {
  const value = cobalt.trim().replace(/^CobaltSession=/i, "");
  if (!/^[\w.\-~+/=%]+$/.test(value)) return { ok: false, status: 400, error: "That is not a CobaltSession cookie." };
  try {
    const response = await fetch("https://auth-service.dndbeyond.com/v1/cobalt-token", {
      method: "POST",
      headers: { Cookie: `CobaltSession=${value}`, "User-Agent": USER_AGENT },
      signal,
    });
    const token = response.ok ? ((await response.json()) as Ddb)?.token : null;
    if (typeof token === "string" && token) return { ok: true, token };
    return { ok: false, status: 400, error: "D&D Beyond did not accept that cookie. Copy a fresh CobaltSession." };
  } catch (error) {
    logger.warn(error, "[roleplay/dndbeyond-import] Cobalt token exchange failed");
    return { ok: false, status: 502, error: "D&D Beyond could not be reached." };
  }
}

async function fetchDndBeyondCharacter(
  id: string,
  cobalt: string | undefined,
  signal?: AbortSignal,
): Promise<{ ok: true; data: Ddb } | { ok: false; status: number; error: string }> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT };
  if (cobalt?.trim()) {
    const auth = await dndBeyondToken(cobalt, combined);
    if (!auth.ok) return auth;
    headers.Authorization = `Bearer ${auth.token}`;
  }
  let response: Response;
  try {
    response = await fetch(`https://character-service.dndbeyond.com/character/v5/character/${id}`, {
      headers,
      signal: combined,
    });
  } catch (error) {
    logger.warn(error, "[roleplay/dndbeyond-import] Fetch of character %s failed", id);
    return { ok: false, status: 502, error: "D&D Beyond could not be reached." };
  }
  const privateHint = headers.Authorization
    ? "D&D Beyond would not share that character with that login. Use the cookie of the account that owns it or is in its campaign."
    : "D&D Beyond would not share that character. Set its Character Privacy to Public, or paste your CobaltSession cookie.";
  if (response.status === 401 || response.status === 403 || response.status === 404)
    return { ok: false, status: 400, error: privateHint };
  if (!response.ok) return { ok: false, status: 502, error: `D&D Beyond answered ${response.status}.` };
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > MAX_RESPONSE_BYTES) return { ok: false, status: 502, error: "D&D Beyond sent more than a character." };
  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES)
    return { ok: false, status: 502, error: "D&D Beyond sent more than a character." };
  let body: Ddb;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, status: 502, error: "D&D Beyond sent something that is not a character." };
  }
  if (body?.success !== true || !body.data) return { ok: false, status: 400, error: privateHint };
  return { ok: true, data: body.data };
}

/** Replace `name`'s sheet in a Roleplay chat with their D&D Beyond character, ready for review. */
export async function importDndBeyondSheet(
  db: DB,
  input: { chatId: string; name: string; url: string; cobalt?: string; signal?: AbortSignal },
): Promise<DndBeyondImportOutcome> {
  const characterId = dndBeyondCharacterId(input.url);
  if (!characterId) return { ok: false, status: 400, error: "That is not a D&D Beyond character link." };
  const chats = createChatsStorage(db);
  const chat = await chats.getById(input.chatId);
  if (!chat) return { ok: false, status: 404, error: "Chat not found" };
  const metadata = readMetadata(chat.metadata);
  const ref = metadata.gameRuleset as { id?: string } | null | undefined;
  if (!ref?.id) return { ok: false, status: 409, error: "This chat plays by no ruleset." };
  const registered = (await loadRulesetRegistry(db)).get(ref.id);
  if (!registered) return { ok: false, status: 400, error: `The ruleset "${ref.id}" is not installed.` };
  const definition = registered.definition;
  const key = normalizeCharacterLookupName(input.name);
  const cards = (Array.isArray(metadata.gameCharacterCards) ? metadata.gameCharacterCards : []) as GameCharacterCard[];
  const card = cards.find((entry) => normalizeCharacterLookupName(entry.name ?? "") === key);
  if (!card) return { ok: false, status: 404, error: `${input.name} has no sheet in this chat.` };

  const fetched = await fetchDndBeyondCharacter(characterId, input.cobalt, input.signal);
  if (!fetched.ok) return fetched;

  // Live state on the envelope (anything beside build) stays; the guided builder's record does not
  // describe the imported build, so it goes. The character id stays so the form can offer a re-import.
  const previous = (card.rulesetSheet && typeof card.rulesetSheet === "object" ? card.rulesetSheet : {}) as Record<
    string,
    unknown
  >;
  const { builder: _builder, ...kept } = previous;
  let envelope: RulesetSheetEnvelope | null = null;
  for (const limit of [Infinity, 1500, 600]) {
    const build = dndBeyondSheetBuild(definition, fetched.data, limit);
    const candidate = {
      ...kept,
      v: definition.sheet.version,
      build,
      dndBeyondCharacterId: characterId,
    } as RulesetSheetEnvelope;
    if (new TextEncoder().encode(JSON.stringify(candidate)).length > RULESET_SHEET_MAX_BYTES) continue;
    const issues = rulesetSheetBuildIssues(definition, build);
    if (issues.length > 0) {
      logger.warn(
        "[roleplay/dndbeyond-import] %s: the mapped sheet has issues: %s",
        input.name,
        issues.join("; ").slice(0, 1500),
      );
      return {
        ok: false,
        status: 422,
        error: `The imported sheet did not fit the ruleset: ${issues.slice(0, 3).join("; ")}`,
      };
    }
    envelope = readRulesetSheetEnvelope(definition, candidate);
    break;
  }
  if (!envelope) return { ok: false, status: 422, error: "The imported sheet is too large for one character." };

  await chats.patchMetadata(input.chatId, (current) => {
    const now = (Array.isArray(current.gameCharacterCards) ? current.gameCharacterCards : []) as GameCharacterCard[];
    return {
      gameCharacterCards: now.map((entry) =>
        normalizeCharacterLookupName(entry.name ?? "") === key ? { ...entry, rulesetSheet: envelope } : entry,
      ),
    };
  });
  logger.info(
    "[roleplay/dndbeyond-import] %s in %s from D&D Beyond character %s",
    input.name,
    input.chatId,
    characterId,
  );
  return { ok: true, envelope, characterName: String(fetched.data.name ?? "") };
}
