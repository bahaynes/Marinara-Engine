// custom-mods: guards the Illustrator 2 engine hooks.
//
// Local edit models (Flux.2 Klein, Qwen-Image-Edit) need the prompt to name reference slots ("image 2")
// and the workflow to know which slots hold real images. The slot order is only known after reference
// resolution (location first, avatar-less characters skipped, duplicates collapsed, 4-slot cap), so the
// agent writes [[Name]] and the handler binds it. Workflow variables must always resolve to a valid
// value or ComfyUI rejects the graph, and present-character gating must not filter without tracker data.
import assert from "node:assert/strict";
import {
  buildPresentRows,
  replyAskedForPicture,
  resolvePresentNames,
} from "../../../packages/server/src/routes/generate/present-command.js";
import {
  buildComfyReferenceSlotReplacements,
  COMFYUI_MAX_REFERENCE_IMAGES,
} from "../../../packages/server/src/services/image/comfyui-reference-placeholders.js";
import {
  applyImageAgentContextExtensions,
  bindReferenceTokens,
  buildReferenceSlots,
  filterToPresentCharacters,
  maxReferenceSlotsForSource,
  readWorkflowVariableDeclarations,
  renderWorkflowVariableInstructions,
  resolveWorkflowVariableReplacements,
  stripWorkflowVariableDeclarations,
} from "../../../packages/server/src/services/image/image-agent-comfy-extensions.js";
import { replaceComfyUiPlaceholders } from "../../../packages/server/src/services/image/image-generation.js";
import type { AgentContext } from "@marinara-engine/shared";

// ── Slot flags: exact-match placeholders become JSON booleans/numbers, not strings ──
const slotReplacements = buildComfyReferenceSlotReplacements(2);
assert.equal(COMFYUI_MAX_REFERENCE_IMAGES, 4);
const flagged = replaceComfyUiPlaceholders(
  {
    "210": { inputs: { enabled: "%reference_enabled_01%" } },
    "211": { inputs: { enabled: "%reference_enabled_02%" } },
    "212": { inputs: { enabled: "%reference_enabled_03%" } },
    "213": {
      inputs: { enabled: "%reference_enabled_04%", count: "%reference_count%", label: "refs=%reference_count%" },
    },
  },
  slotReplacements,
) as Record<string, { inputs: Record<string, unknown> }>;
assert.equal(flagged["210"]!.inputs.enabled, true);
assert.equal(flagged["211"]!.inputs.enabled, true);
assert.equal(flagged["212"]!.inputs.enabled, false, "placeholder-backed slot is disabled as a JSON boolean");
assert.equal(flagged["213"]!.inputs.enabled, false);
assert.equal(flagged["213"]!.inputs.count, 2);
assert.equal(flagged["213"]!.inputs.label, "refs=2", "substring substitution still stringifies");
assert.equal(buildComfyReferenceSlotReplacements(0)["%reference_enabled_01%"], false);

// ── Workflow-declared variables ──
const workflowText = JSON.stringify({
  marinara_variables: {
    shot: { type: "enum", values: ["close-up", "medium", "wide"], default: "medium", description: "camera framing" },
    lora_weight: { type: "number", min: 0, max: 1.2, default: 0.8 },
    mood: { type: "string", default: "" },
    sharpen: { type: "boolean", default: true },
    "Bad-Name": { type: "string", default: "x" },
    broken_enum: { type: "enum", values: [], default: "a" },
  },
  "1": { class_type: "PrimitiveStringMultiline", inputs: { value: "%prompt%, %var_shot% shot" } },
});
const declarations = readWorkflowVariableDeclarations(workflowText);
assert.deepEqual(Object.keys(declarations), ["shot", "lora_weight", "mood", "sharpen"], "invalid declarations skipped");
assert.deepEqual(readWorkflowVariableDeclarations('{"1":{"class_type":"SaveImage"}}'), {});
assert.deepEqual(readWorkflowVariableDeclarations("not json marinara_variables"), {});

const defaults = resolveWorkflowVariableReplacements(declarations, undefined);
assert.deepEqual(defaults, {
  "%var_shot%": "medium",
  "%var_lora_weight%": 0.8,
  "%var_mood%": "",
  "%var_sharpen%": true,
});
const agentChosen = resolveWorkflowVariableReplacements(declarations, {
  shot: "extreme close-up", // not in enum → default
  lora_weight: "5", // clamped to max
  mood: "  tense\n quiet ",
  sharpen: "false",
  injected: "%prompt%", // undeclared → dropped
});
assert.equal(agentChosen["%var_shot%"], "medium");
assert.equal(agentChosen["%var_lora_weight%"], 1.2);
assert.equal(agentChosen["%var_mood%"], "tense quiet");
assert.equal(agentChosen["%var_sharpen%"], false);
assert.equal("%var_injected%" in agentChosen, false);

const stripped = stripWorkflowVariableDeclarations(JSON.parse(workflowText) as Record<string, unknown>);
assert.equal("marinara_variables" in stripped, false, "declarations never reach ComfyUI");
assert.ok("1" in stripped);
assert.match(
  renderWorkflowVariableInstructions(declarations),
  /shot \(one of: close-up \| medium \| wide; default "medium"\) — camera framing/,
);
assert.equal(renderWorkflowVariableInstructions({}), "");

// ── Reference slots and [[Name]] binding ──
// Location takes slot 1; Bea has no avatar (absent from referenceImages); Cy shares Ann's image.
const slots = buildReferenceSlots({
  locationImage: "LOC",
  referenceImages: ["ANN", "ANN", "DEX", "EVE", "FAY"],
  referenceNames: ["Ann Lee", "Cy", "Dex", "Eve", "Fay"],
  maxSlots: maxReferenceSlotsForSource("comfyui"),
});
assert.deepEqual(slots.names, ["location", "Ann Lee", "Dex", "Eve"]);
assert.deepEqual(slots.dropped, ["Fay"]);
assert.equal(maxReferenceSlotsForSource("openai"), 6);
assert.equal(
  bindReferenceTokens("[[Ann]] hands [[Dex]] a map while [[Bea]] watches in [[location]]; [[Fay]] waves.", slots.names),
  "image 2 hands image 3 a map while Bea watches in image 1; Fay waves.",
);
assert.equal(bindReferenceTokens("No tokens here.", slots.names), "No tokens here.");
// Plain names are left alone unless the agent asks (stock Illustrator explains references by name).
assert.equal(bindReferenceTokens("[[Ann]] smiles at Dex.", slots.names), "image 2 smiles at Dex.");
// The 2026-10-02 Illustrator 2 prompt: tokens first, then bare first names and possessives.
assert.equal(
  bindReferenceTokens(
    "[[Marianne]] in a cream-white gown rests over [[Hera-Zaire]]. Marianne smiles at Hera's face; Heracles waits.",
    ["Marianne", "Hera-Zaire"],
    true,
  ),
  "image 1 in a cream-white gown rests over image 2. image 1 smiles at image 2's face; Heracles waits.",
);
// Shared name words, stopwords, the location slot and unslotted names stay as written.
assert.equal(
  bindReferenceTokens(
    "Ann Lee, Ann Moss, Ann and Lee wait by the location with Bea.",
    ["location", "Ann Lee", "Ann Moss"],
    true,
  ),
  "image 2, image 3, Ann and image 2 wait by the location with Bea.",
);
// The writer's longer name for a slot owner binds whole, unless two slots could own it.
assert.equal(
  bindReferenceTokens("Rina Tachibana waves at Rina's cat.", ["Miu Iruma", "Rina"], true, ["Rina Tachibana"]),
  "image 2 waves at image 2's cat.",
);
assert.equal(bindReferenceTokens("Ann Lee waves.", ["Ann", "Lee"], true, ["Ann Lee"]), "image 1 image 2 waves.");
assert.equal(
  bindReferenceTokens("Sir Dex greets the lady.", ["Sir Dex", "Lady Eve"], true),
  "image 1 greets the lady.",
);

// ── Present-character gating ──
const present = [{ name: "Ann" }, { name: "Dex Moreau" }];
assert.deepEqual(filterToPresentCharacters(["Ann Lee", "Dex", "Bea", "Robin"], present, "Robin"), {
  kept: ["Ann Lee", "Dex", "Robin"],
  dropped: ["Bea"],
});
// A character the tracker missed still passes when the latest response names them in full.
assert.deepEqual(filterToPresentCharacters(["Ann", "Bea", "Cy"], present, null, "Bea floats in; Cyrus watches."), {
  kept: ["Ann", "Bea"],
  dropped: ["Cy"],
});
assert.deepEqual(filterToPresentCharacters(["Ann", "Bea"], [], null), { kept: ["Ann", "Bea"], dropped: [] });
assert.deepEqual(filterToPresentCharacters(["Ann", "Bea"], undefined, null), { kept: ["Ann", "Bea"], dropped: [] });

const baseContext = {
  memory: { _imagePromptInstructions: "Connection rule." },
  gameState: { presentCharacters: present },
  mainResponse: "Gus bursts through the door.",
  characters: [
    { id: "a", name: "Ann Lee", description: "" },
    { id: "b", name: "Bea", description: "" },
    { id: "d", name: "Dex Moreau", description: "" },
    { id: "g", name: "Gus", description: "" },
  ],
} as unknown as AgentContext;
const trimmed = applyImageAgentContextExtensions(baseContext, { presentCharactersOnly: true }, workflowText);
assert.deepEqual(
  trimmed.characters.map((character) => character.name),
  ["Ann Lee", "Dex Moreau", "Gus"],
  "absent cards trimmed; newcomers named in the response kept",
);
assert.match(String(trimmed.memory._imagePromptInstructions), /^Connection rule\.\n\nImage workflow variables:/);
const untouched = applyImageAgentContextExtensions(baseContext, {}, null);
assert.equal(untouched, baseContext, "stock agents and plain workflows are unchanged");
const noTracker = applyImageAgentContextExtensions(
  { ...baseContext, gameState: null } as AgentContext,
  { presentCharactersOnly: true },
  null,
);
assert.equal(noTracker.characters.length, 4, "no tracker data → no filtering");

console.log("image-agent-comfy-extensions regression passed");

// custom-mods: with the [present] command, presentCharacters is current, so a name the reply only mentions stays out.
{
  const context = {
    characters: [
      { id: "a", name: "Anna" },
      { id: "b", name: "Bruno" },
    ],
    memory: {},
    mainResponse: "Anna frowns. 'Bruno wanted white,' she says.",
    gameState: { presentCharacters: [{ name: "Anna" }] },
  } as never;
  const trimmed = (rosterIsCurrent: boolean) =>
    applyImageAgentContextExtensions(context, { presentCharactersOnly: true }, null, rosterIsCurrent).characters.map(
      (character) => character.name,
    );
  assert.deepEqual(trimmed(true), ["Anna"]);
  assert.deepEqual(trimmed(false), ["Anna", "Bruno"], "a tracker roster keeps the rescue for late arrivals");
  assert.deepEqual(
    applyImageAgentContextExtensions(context, {}, null, true).characters.map((character) => character.name),
    ["Anna", "Bruno"],
    "setting off changes nothing",
  );
  assert.deepEqual(filterToPresentCharacters(["Anna", "Bruno"], [{ name: "Anna" }], null, null).dropped, ["Bruno"]);
}

// custom-mods: this reply's line sets the roster; a live [illustrate] replaces the automatic picture.
{
  const present = { command: { type: "present", names: ["Anna"] } } as never;
  const { names, fromLine } = resolvePresentNames({
    activity: [present],
    content: "",
    previousNames: ["Bruno"],
    personaName: "Me",
  });
  assert.deepEqual([names, fromLine], [["Anna"], true]);
  assert.deepEqual(
    buildPresentRows(names, [{ name: "Anna", outfit: "red cloak" }]).map((row) => row.outfit),
    ["red cloak"],
  );
  const illustrate = (extra: object) => ({ command: { type: "illustrate", subject: "x" }, ...extra }) as never;
  assert.equal(replyAskedForPicture([present]), false);
  assert.equal(replyAskedForPicture([illustrate({})]), true);
  assert.equal(replyAskedForPicture([illustrate({ deleted: true })]), false);
  assert.equal(replyAskedForPicture([illustrate({ error: "denied" })]), false);
}
