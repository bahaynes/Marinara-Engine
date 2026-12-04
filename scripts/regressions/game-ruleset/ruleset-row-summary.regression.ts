/** A sheet list row on one line (custom-mods), as the editor's collapsed rows show it on a phone: the
 *  row's name, then the columns the ruleset's sheet summary names for the list, else the first two
 *  filled short columns; a number with its label, a yes as its label, an enum by its value's label, and
 *  a no or an empty cell left out. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseRulesetDefinition } from "../../../packages/shared/src/index.js";
import { rulesetRowSummary } from "../../../packages/client/src/lib/ruleset-row-summary.js";

const parsed = parseRulesetDefinition(
  JSON.parse(readFileSync(new URL("../../../docs/examples/rulesets/ember-roads.json", import.meta.url), "utf8")),
);
assert.ok(parsed.ok, "the example ruleset reads");
const definition = parsed.definition;
const list = (id: string) => definition.sheet.lists.find((one) => one.id === id)!;
const same = (text: string) => text;

// Gear's summary names its damage column: that, and nothing else, after the name.
assert.deepEqual(
  rulesetRowSummary(definition, list("gear"), { name: "Hand axe", damage: "1d6", bulk: 1, packed: true }, same),
  { name: "Hand axe", values: ["1d6"] },
);

// Tricks have no summary: the first two filled short columns, a number with its label, an enum by its
// value's label.
const tricks = list("tricks");
const recharge = tricks.columns.find((column) => column.id === "recharge");
assert.ok(recharge?.type === "enum");
const value = recharge.values[0]!;
assert.deepEqual(rulesetRowSummary(definition, tricks, { name: "Smoke", uses: 2, recharge: value }, same), {
  name: "Smoke",
  values: ["Uses 2", recharge.valueLabels?.[value] ?? value],
});

// A no and an empty cell are left out; a yes reads as its column's label; no name is an empty name.
const asked = {
  ...definition,
  gm: {
    ...definition.gm,
    sheetSummary: {
      ...definition.gm.sheetSummary,
      lists: [{ list: "gear", nameColumn: "name", columns: ["packed", "harm", "bulk"] }],
    },
  },
} as typeof definition;
assert.deepEqual(rulesetRowSummary(asked, list("gear"), { packed: false, harm: "", bulk: 1 }, same), {
  name: "",
  values: ["Bulk 1"],
});
assert.deepEqual(rulesetRowSummary(asked, list("gear"), { name: " Rope ", packed: true }, same).values, ["Packed"]);

console.log("Row summary: a sheet row's name and its summary values, on one line.");
