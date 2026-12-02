/** custom-mods: a D&D Beyond character fills a 5e sheet. Scores add every bonus, AC counts worn
 *  armor with its Dex cap plus a shield and an equipped item's bonus (an unequipped one adds
 *  nothing), training comes from proficiency/expertise modifiers, features keep their whole text up
 *  to the column's limit, and links are read for the character id only on dndbeyond.com. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRulesetDefinition, rulesetSheetBuildIssues } from "../../../packages/shared/src/index.js";

const dataDir = mkdtempSync(join(tmpdir(), "marinara-ddb-import-"));
process.env.DATA_DIR = dataDir;
process.env.MARINARA_DATA_DIR = dataDir;
const { dndBeyondCharacterId, dndBeyondSheetBuild } =
  await import("../../../packages/server/src/services/game/dndbeyond-sheet-import.service.js");

assert.equal(dndBeyondCharacterId("https://www.dndbeyond.com/characters/174099832"), "174099832");
assert.equal(dndBeyondCharacterId("https://www.dndbeyond.com/profile/someone/characters/123456/builder"), "123456");
assert.equal(dndBeyondCharacterId("174099832"), "174099832");
assert.equal(dndBeyondCharacterId("https://evil.example/characters/123456"), null);

const doc = JSON.parse(
  readFileSync(new URL("../../../docs/development/ruleset-5e-2014.example.json", import.meta.url), "utf8"),
);
const features = doc.sheet.lists.find((list: { id: string }) => list.id === "features");
features.columns.find((column: { id: string }) => column.id === "text").maxLength = 300;
const parsed = parseRulesetDefinition(doc);
assert.ok(parsed.ok, JSON.stringify(!parsed.ok && parsed.issues));
const definition = parsed.definition;

const longText = `First sentence of the feat. ${"Filler words go here. ".repeat(20)}`;
const character = {
  name: "Test Hero",
  stats: [8, 14, 15, 15, 8, 10].map((value, i) => ({ id: i + 1, value })),
  bonusStats: [1, 2, 3, 4, 5, 6].map((id) => ({ id, value: null })),
  overrideStats: [1, 2, 3, 4, 5, 6].map((id) => ({ id, value: null })),
  baseHitPoints: 28,
  race: { fullName: "Worgen", weightSpeeds: { normal: { walk: 30 } }, racialTraits: [] },
  background: { definition: { name: "Sage" } },
  classes: [
    {
      id: 1,
      level: 5,
      isStartingClass: true,
      definition: { name: "Wizard", hitDice: 6, spellCastingAbilityId: 4 },
      subclassDefinition: { name: "Evoker" },
      classFeatures: [
        { definition: { id: 10, name: "Arcane Recovery", requiredLevel: 1, description: "<p>Regain slots.</p>" } },
        { definition: { id: 11, name: "Later Feature", requiredLevel: 9, description: "Not yet." } },
      ],
    },
  ],
  feats: [{ definition: { id: 20, name: "Long Feat", description: `<p>${longText}</p>` } }],
  inventory: [
    {
      equipped: true,
      definition: { id: 30, name: "Breastplate", filterType: "Armor", armorTypeId: 2, armorClass: 14 },
    },
    { equipped: true, definition: { id: 31, name: "Shield, +1", filterType: "Armor", armorTypeId: 4, armorClass: 2 } },
    { equipped: false, definition: { id: 32, name: "Ring of Protection", filterType: "Ring" } },
  ],
  modifiers: {
    feat: [
      { type: "bonus", subType: "intelligence-score", value: 3, componentId: 20 },
      { type: "resistance", subType: "fire", componentId: 20 },
    ],
    class: [
      { type: "proficiency", subType: "arcana", componentId: 1 },
      { type: "expertise", subType: "history", componentId: 1 },
      { type: "proficiency", subType: "intelligence-saving-throws", componentId: 1 },
      { type: "language", subType: "sylvan", friendlySubtypeName: "Sylvan", componentId: 1 },
    ],
    item: [
      { type: "bonus", subType: "armor-class", value: 1, componentId: 31 },
      { type: "bonus", subType: "armor-class", value: 1, componentId: 32 },
    ],
  },
  classSpells: [{ characterClassId: 1, spells: [{ prepared: true, definition: { name: "Shield", level: 1 } }] }],
  spells: { feat: [{ definition: { name: "Druidcraft", level: 0 } }] },
};

const build = dndBeyondSheetBuild(definition, character);
assert.deepEqual(rulesetSheetBuildIssues(definition, build), []);
assert.equal(build.abilities.int, 18, "base 15 + a feat's 3");
assert.equal(
  build.fields.ac,
  19,
  "breastplate 14 + Dex 2 (capped) + shield 2 + its +1; the unequipped ring adds nothing",
);
assert.equal(build.fields.hp_max, 28 + 2 * 5, "base HP plus the Con modifier (15: +2) per level");
assert.equal(build.fields.class, "Wizard");
assert.equal(build.fields.subclass, "Evoker");
assert.equal(build.skills.arcana, "proficient");
assert.equal(build.skills.history, "expertise");
assert.equal(build.saves.int_save, "proficient");
const names = (build.lists.features ?? []).map((row) => row.name);
assert.ok(names.includes("Arcane Recovery") && !names.includes("Later Feature"), "only features at or below the level");
const feat = (build.lists.features ?? []).find((row) => row.name === "Long Feat");
assert.ok(String(feat?.text).startsWith("First sentence") && String(feat?.text).length <= 300, "cut to the column");
assert.deepEqual(
  (build.lists.spells ?? []).map((row) => [row.name, row.prepared]),
  [
    ["Shield", true],
    ["Druidcraft", true],
  ],
);
assert.ok((build.lists.proficiencies ?? []).some((row) => row.name === "Languages: Sylvan"));

// Unarmored formulas: a monk (Dex 16, Wis 16) gets 10 + Dex + Wis; a bonus to unarmored AC adds;
// armored-only bonuses do not; a tortle-style shell ignores Dex; the player's AC override wins.
const unarmored = (mods: object[], extra: object = {}) =>
  dndBeyondSheetBuild(definition, {
    ...character,
    stats: [10, 16, 12, 10, 16, 10].map((value, i) => ({ id: i + 1, value })),
    feats: [],
    inventory: [],
    modifiers: { class: mods },
    ...extra,
  }).fields.ac;
const monk = { type: "set", subType: "unarmored-armor-class", statId: 5, value: null, isGranted: true };
assert.equal(unarmored([]), 13, "no formula: 10 + Dex");
assert.equal(unarmored([monk]), 16, "Unarmored Defense: 10 + Dex 3 + Wis 3");
assert.equal(
  unarmored([
    monk,
    { type: "bonus", subType: "unarmored-armor-class", value: 1 },
    { type: "bonus", subType: "armored-armor-class", value: 1 },
  ]),
  17,
  "an unarmored bonus counts, an armored one does not",
);
assert.equal(
  unarmored([
    { type: "set", subType: "unarmored-armor-class", statId: null, value: 7 },
    { type: "ignore", subType: "unarmored-dex-ac-bonus" },
  ]),
  17,
  "a flat shell ignores Dex",
);
assert.equal(unarmored([monk], { characterValues: [{ typeId: 1, value: 20 }] }), 20, "the AC override wins");

console.log("dndbeyond-sheet-import: ok");
