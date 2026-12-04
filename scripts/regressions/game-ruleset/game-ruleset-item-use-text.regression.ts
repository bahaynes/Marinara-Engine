/** An item use's own words (custom-mods): a use and each further use may carry `text` (at most 300
 *  characters), and the Game Master's item line names each use, says its words before its numbers,
 *  and shows the further uses too. An item with `showsSummary` keeps its summary beside its rules, for
 *  what they leave out; one without reads as before, its summary only while it has no rules of its own. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseRulesetDefinition,
  rulesetItemFacts,
  rulesetItemPromptFacts,
  rulesetItemUseSchema,
  type RulesetCatalogItem,
} from "../../../packages/shared/src/index.js";

const parsed = parseRulesetDefinition(
  JSON.parse(readFileSync(new URL("../../../docs/examples/rulesets/ember-roads.json", import.meta.url), "utf8")),
);
assert.ok(parsed.ok, "the example ruleset reads");
const definition = parsed.definition;

// The field is checked where the catalog is read: 300 characters, no more.
const use = { kind: "heal", budget: "act", amount: { flat: 2 } } as const;
assert.ok(rulesetItemUseSchema.safeParse({ ...use, text: "x".repeat(300) }).success);
assert.ok(!rulesetItemUseSchema.safeParse({ ...use, text: "x".repeat(301) }).success);

const item = {
  category: "gear",
  rarity: "uncommon",
  stats: {},
  showsSummary: true,
  use: { ...use, title: "Mend", text: "close a wound you can touch" },
  moreUses: [{ label: "Kindle", use: { ...use, text: "light a fire for the night" } }],
} as unknown as RulesetCatalogItem;
const summary = "Hums near running water.";
const line = rulesetItemPromptFacts(rulesetItemFacts(definition, item), summary);
assert.match(line, /use \(Action\) Mend: close a wound you can touch, heals 2/);
assert.match(line, /use \(Action\) Kindle: light a fire for the night, heals 2/);
assert.ok(line.endsWith(summary), line);

// Without `showsSummary`, an item with rules of its own still hides its summary, as upstream does,
// words on its uses or not.
const plain = { ...item, showsSummary: undefined } as unknown as RulesetCatalogItem;
assert.ok(!rulesetItemPromptFacts(rulesetItemFacts(definition, plain), summary).includes(summary));
// And an item of worn effects alone, with no use to carry words, keeps it when it says so.
const tattoo = {
  category: "gear",
  stats: {},
  showsSummary: true,
  worn: { resist: ["burn"] },
} as unknown as RulesetCatalogItem;
const tattooLine = rulesetItemPromptFacts(rulesetItemFacts(definition, tattoo), summary);
assert.ok(tattooLine.includes("worn:") && tattooLine.endsWith(summary), tattooLine);

console.log("Item use text: each use says its words and name to the Game Master; showsSummary keeps the summary.");
