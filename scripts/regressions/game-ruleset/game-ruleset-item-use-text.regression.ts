/** An item use's own words (custom-mods): a use and each further use may carry `text` (at most 300
 *  characters), and the Game Master's item line names each use, says its words before its numbers,
 *  shows the further uses too, and keeps the summary for what the uses leave out. An item whose uses
 *  carry no words reads as before: its summary only while it has no rules of its own. */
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
  use: { ...use, title: "Mend", text: "close a wound you can touch" },
  moreUses: [{ label: "Kindle", use: { ...use, text: "light a fire for the night" } }],
} as unknown as RulesetCatalogItem;
const summary = "Hums near running water.";
const line = rulesetItemPromptFacts(rulesetItemFacts(definition, item), summary);
assert.match(line, /use \(Action\) Mend: close a wound you can touch, heals 2/);
assert.match(line, /use \(Action\) Kindle: light a fire for the night, heals 2/);
assert.ok(line.endsWith(summary), line);

// Without words on its uses, an item with rules of its own still hides its summary, as upstream does.
const { text: _text, ...wordless } = item.use!;
const plain = { ...item, use: wordless, moreUses: undefined } as unknown as RulesetCatalogItem;
assert.ok(!rulesetItemPromptFacts(rulesetItemFacts(definition, plain), summary).includes(summary));

console.log("Item use text: each use says its words and name to the Game Master, further uses included.");
