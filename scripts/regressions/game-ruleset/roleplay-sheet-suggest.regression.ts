/** custom-mods: "Build from story" fills a blank sheet through the ruleset's own builder. The model's
 *  answers pick from what each step offers (anything else is dropped, a missing answer takes the
 *  first option), a class's level is asked once it is picked, and the scores are the semi-optimal
 *  point buy with increases on the top of the class's order, never the model's. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseRulesetDefinition,
  rulesetBuilderRemaining,
  type RulesetCatalogEntriesById,
} from "../../../packages/shared/src/index.js";

const dataDir = mkdtempSync(join(tmpdir(), "marinara-sheet-suggest-"));
process.env.DATA_DIR = dataDir;
process.env.MARINARA_DATA_DIR = dataDir;
const { fillRulesetBuilder } =
  await import("../../../packages/server/src/services/game/roleplay-sheet-suggest.service.js");

const doc = JSON.parse(
  readFileSync(new URL("../../../docs/development/ruleset-5e-2014.example.json", import.meta.url), "utf8"),
);
for (const id of ["level_fighter", "level_wizard"])
  doc.sheet.fields.push({ id, label: id, type: "number", min: 0, max: 20, default: 0 });
const skillIds = doc.sheet.skills.map((skill: { id: string }) => skill.id);
doc.catalogs.push(
  {
    id: "classes",
    label: "Classes",
    entries: [
      {
        id: "fighter",
        label: "Fighter",
        grants: { sets: { level_fighter: 1 }, trained: { choose: [{ what: "skills", count: 2, from: skillIds }] } },
      },
      {
        id: "wizard",
        label: "Wizard",
        grants: { sets: { level_wizard: 1 }, trained: { choose: [{ what: "skills", count: 2, from: skillIds }] } },
      },
    ],
  },
  {
    id: "races",
    label: "Races",
    entries: [
      { id: "dwarf", label: "Dwarf", grants: { abilities: { add: { con: 2 } } } },
      { id: "elf", label: "Elf", grants: { abilities: { choose: [{ count: 1, amount: 2 }] } } },
    ],
  },
);
doc.sheet.builder = {
  tier: "proficient",
  steps: [
    { id: "race", label: "Race", kind: "catalog", catalog: "races", field: "race" },
    { id: "class", label: "Class", kind: "catalog", catalog: "classes", field: "class" },
    { id: "levels", label: "Levels", kind: "fields", fields: ["level_fighter", "level_wizard"] },
    {
      id: "scores",
      label: "Ability Scores",
      kind: "abilities",
      methods: {
        pointBuy: {
          budget: 27,
          costs: [
            [8, 0],
            [9, 1],
            [10, 2],
            [11, 3],
            [12, 4],
            [13, 5],
            [14, 7],
            [15, 9],
          ],
        },
        manual: true,
      },
    },
    { id: "skills", label: "Proficiencies", kind: "trained" },
  ],
};
const parsed = parseRulesetDefinition(doc);
assert.ok(parsed.ok, parsed.ok ? "" : parsed.issues.join("; "));
const definition = parsed.definition;
const catalogs: RulesetCatalogEntriesById = Object.fromEntries(
  (definition.catalogs ?? []).map((catalog) => [catalog.id, catalog.entries ?? []]),
);

const asked: string[][] = [];
const result = await fillRulesetBuilder({
  definition,
  catalogs,
  choose: async (questions) => {
    asked.push(questions.map((question) => question.id));
    // A wizard of 3rd level, named by its label; the race is one not offered, and the skills go unanswered.
    return { "pick:race:0": ["half-orc"], "pick:class:0": ["Wizard"], "field:level_wizard": 3.4 };
  },
});

assert.deepEqual(asked[0], ["pick:race:0", "pick:class:0"], "the first round asks race and class");
assert.ok(asked[1]?.includes("field:level_wizard"), "the picked class's level is asked once it is picked");
assert.ok(!asked.flat().includes("field:level_fighter"), "a class not taken is never asked about");
const times = (id: string) => asked.flat().filter((entry) => entry === id).length;
assert.equal(times("pick:race:0"), 2, "an answer that names no option is asked once more");
assert.equal(times("pick:class:0"), 1, "a label is as good as an id");

assert.equal(result.build.fields.class, "Wizard");
assert.equal(result.build.fields.level_wizard, 3, "a level is rounded to the field");
assert.equal(result.build.fields.race, "Dwarf", "missed twice, the first option stands in");
assert.deepEqual(result.rejected, [
  'pick:race:0=["half-orc"]',
  'pick:race:0=["half-orc"]',
  "choice:class/wizard/0=null",
  "choice:class/wizard/0=null",
]);
assert.deepEqual(
  result.build.abilities,
  { str: 8, dex: 14, con: 17, int: 15, wis: 10, cha: 8 },
  "the wizard's point buy, with the dwarf's +2 Constitution on top",
);
const trained = Object.entries(result.build.skills).filter(([, tier]) => tier === "proficient");
assert.equal(trained.length, 2, "the class's two skills are chosen even unanswered");
const open = Object.entries(rulesetBuilderRemaining(definition, result.build, result.state, catalogs)).filter(
  ([, count]) => count > 0,
);
assert.deepEqual(open, [], "nothing in the builder still waits");

// An elf's free +2 goes to the top of the class's order.
const elf = await fillRulesetBuilder({
  definition,
  catalogs,
  choose: async () => ({ "pick:race:0": ["elf"], Class: ["fighter"], level_fighter: 2 }),
});
assert.equal(elf.build.abilities.str, 17, "the fighter's +2 goes to Strength");
assert.equal(elf.build.fields.level_fighter, 2, "answers keyed by the bare field id or the label count");

// A round that comes back empty (a reply cut off) is asked again, the level with it.
let calls = 0;
const empty = await fillRulesetBuilder({
  definition,
  catalogs,
  choose: async () => {
    calls++;
    if (calls === 2) return {};
    return { "pick:race:0": ["dwarf"], "pick:class:0": ["wizard"], "field:level_wizard": 4 };
  },
});
assert.equal(empty.build.fields.level_wizard, 4, "a level missed in an empty round is asked again");

console.log("Roleplay sheet suggest: picks only what is offered, asks levels once, scores by the class's order.");
