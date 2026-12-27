// Fork: the Illustrator's writer fills in a scene sheet and code writes the image prompt from it (D-073).
import assert from "node:assert/strict";
import {
  foldSceneSheet,
  readFoldedSceneSheet,
  sceneSheetActive,
  sceneSheetAnswerIncomplete,
  sceneSheetReferenceText,
  sceneSheetSettings,
  withSceneSheetContext,
} from "../../../packages/server/src/services/image/scene-sheet.js";
import { bindIllustratorReferenceTokens } from "../../../packages/server/src/services/image/image-agent-comfy-extensions.js";
import { renderAgentPromptTemplate } from "../../../packages/server/src/services/agents/agent-executor.js";
import {
  buildManualIllustratorPromptMessages,
  parseManualIllustratorPromptPlan,
} from "../../../packages/server/src/services/generation/illustrator-manual-prompt-generation.js";
import type { AgentContext } from "../../../packages/shared/src/index.js";

const answer = {
  shouldGenerate: true,
  moment: "Mira looks up",
  place: "Workshop. Props: lamp, vice",
  light: "one lamp from the left",
  props: ["lamp", "gift card", "none", "vice", "stool", "crate"],
  camera: "medium shot",
  angle: "eye level",
  people: [
    {
      name: "Mira Vale",
      position: "beside Tobin at the workbench",
      body: "hunched forward. Gaze: at the card. Hands: on the bench",
      gaze: "Tobin's mouth and the card",
      expression: "wide eyes",
      hands: "left hand on Tobin's sleeve",
      details: "none",
      clothes: "unchanged",
    },
    { name: "Tobin", position: "at the workbench", body: "standing", gaze: "Mira", clothes: "wearing a wet raincoat" },
    { name: "mira vale", position: "listed twice" },
    { name: "Nao", position: "in the doorway" },
    { name: "Rina", position: "past the cap" },
  ],
  contact: "Mira's left hand on Tobin's sleeve",
};
const folded = foldSceneSheet(answer) as Record<string, unknown>;
const sheet = readFoldedSceneSheet(folded)!;
const prompt = folded.prompt as string;
assert.deepEqual(folded.characters, ["Mira Vale", "Tobin", "Nao"], "each person once, at most three");
assert.match(prompt, /Eyes: Tobin's mouth\. /u, "one gaze target");
assert.match(prompt, /beside Tobin at the workbench; hunched forward\. Eyes/u, "folded-in fields are said once");
assert.match(prompt, /Wearing a wet raincoat\./u);
assert.match(prompt, /Setting: Workshop\. In view: lamp, gift card, vice, stool\. Light: one lamp from the left\.$/u);
assert.doesNotMatch(prompt, /none|unchanged/iu);

// Only people with a picture become "image N"; clothes come from the picture unless something else says them.
const references = { referenceNames: ["Mira Vale", "Tobin"], castText: [] as string[], hasLocationPicture: false };
const bound = bindIllustratorReferenceTokens(`${prompt}\n\n${sceneSheetReferenceText({ sheet, ...references })}`, {
  locationImage: null,
  referenceImages: ["a", "b"],
  referenceNames: references.referenceNames,
  source: "comfyui",
  bindPlainNames: true,
  castNames: folded.characters as string[],
});
assert.match(bound, /image 1: beside image 2 at the workbench/u);
assert.match(bound, /image 1 wears the same clothes as in reference image 1\./u);
assert.doesNotMatch(bound, /Mira|Tobin|image 2 wears|Nao wears/u);
assert.match(bound, /Nao: in the doorway/u);
for (const [why, change] of [
  ["the tracker names an outfit", { castText: ["Mira Vale wears a red coat."] }],
  ["an outfit picture goes along", { referenceNames: ["Mira Vale", "Mira Vale (outfit: Red coat)"] }],
  ["nobody has a picture", { referenceNames: [] }],
] as const) {
  assert.doesNotMatch(sceneSheetReferenceText({ sheet, ...references, ...change }), /same clothes/u, why);
}
assert.match(sceneSheetReferenceText({ sheet, ...references, hasLocationPicture: true }), /\[\[location\]\]/u);

// Other answers pass through, a declined moment draws nothing, and "between X and Y" is one target.
const plain = { prompt: "A fox.", characters: ["Tobin"] };
assert.equal(foldSceneSheet(plain), plain);
assert.equal((foldSceneSheet({ ...answer, shouldGenerate: false }) as Record<string, unknown>).prompt, "");
const between = foldSceneSheet({ place: "a hall", people: [{ name: "Nao", gaze: "between the door and the lamp" }] });
assert.match((between as unknown as { prompt: string }).prompt, /Eyes: at the door\./u);

// A local writer once returned one person without the sheet around it; that is asked again, a "no" is not.
assert.equal(sceneSheetAnswerIncomplete({ sceneSheet: true }, foldSceneSheet(answer.people[0])), true);
assert.equal(sceneSheetAnswerIncomplete({ sceneSheet: true }, { shouldGenerate: false }), false);
assert.equal(sceneSheetAnswerIncomplete({ sceneSheet: true }, folded), false);
assert.equal(sceneSheetAnswerIncomplete({}, {}), false);
const marks = foldSceneSheet({
  place: "Nao's bedroom, near the bench",
  people: [
    {
      name: "Nao",
      expression: "wide eyes, red ears",
      details: "goggles on forehead, ears tipped red, sticky soda on knuckles, pink nails",
    },
  ],
});
assert.match(
  (marks as unknown as { prompt: string }).prompt,
  /Face: wide eyes\. [\s\S]*Setting: bedroom, near the bench\./u,
  "the place names nobody",
);
assert.match(
  (marks as unknown as { prompt: string }).prompt,
  /Visible details: goggles on forehead, pink nails\./u,
  "details that are drawn as horns or sores are dropped",
);

// A thing said twice is drawn twice; someone without a picture is told apart from those who have one.
const twice = foldSceneSheet({
  place: "a bench",
  props: ["steel pliers", "goggles", "capacitor in a drink can", "bag of chips", "candle"],
  people: [
    { name: "Mira Vale", hands: "holding a can", details: "goggles on her forehead" },
    {
      name: "Tobin",
      body: "tail around the couch arm",
      details: "fox ears and tail, fox ears tilted back, blue scarf",
      hands: "on the blue scarf",
    },
    { name: "Nao", looks: "a tall woman, short black hair, green hoodie", hands: "holding pliers" },
  ],
}) as unknown as Record<string, unknown>;
assert.match(twice.prompt as string, /In view: bag of chips, candle\./u);
assert.match(twice.prompt as string, /Visible details: fox ears tilted back\. Nao/u);
const twiceSheet = readFoldedSceneSheet(twice)!;
const nao =
  /Nao is a different person from Mira Vale and Tobin, with another face, hair and clothes: a tall woman, short black hair, green hoodie\./u;
assert.match(sceneSheetReferenceText({ sheet: twiceSheet, ...references }), nao);
assert.match(
  sceneSheetReferenceText({ sheet: twiceSheet, ...references, castText: ["Nao: red hair."] }),
  /Nao is a different person from Mira Vale and Tobin, with another face, hair and clothes\./u,
  "known looks are not contradicted",
);
assert.equal(
  sceneSheetReferenceText({ sheet: twiceSheet, ...references, referenceNames: [] }),
  "Nao is a tall woman, short black hair, green hoodie.",
);

// Facts folded into the body are moved to their own field, never lost.
const unfolded = foldSceneSheet({
  place: "a couch",
  people: [
    { name: "Nao", body: "leaning back. gaze: at Mira. expression: wide eyes. hands: on her knees.", hands: "" },
  ],
}) as unknown as { prompt: string };
assert.match(unfolded.prompt, /Nao: leaning back\. Eyes: at Mira\. Face: wide eyes\. Hands: on her knees\./u);

// The switch: roleplay chats that turned it on, never a comic prompt mode, NovelAI captions or layout boxes.
const agent = { settings: { a: 1 }, promptTemplate: 'Return {"shouldGenerate": boolean, "prompt": ""}' };
const on = { illustratorSceneSheet: true };
assert.equal(sceneSheetSettings(agent, "roleplay", {}), agent.settings);
assert.equal(sceneSheetSettings(agent, "game", on), agent.settings);
assert.equal(sceneSheetSettings({ ...agent, promptTemplate: "Draw a comic page" }, "roleplay", on), agent.settings);
const settings = sceneSheetSettings(agent, "roleplay", on);
assert.equal(settings.sceneSheet, true);
const context = {
  chatMode: "roleplay",
  recentMessages: [{ role: "assistant", content: "Mira looks up." }],
  characters: [],
  persona: { name: "Tobin", description: "" },
  memory: { _illustratorImageStyleInstruction: "Ink.", _imagePromptInstructions: "30 words." },
} as unknown as AgentContext;
const captions = { ...context, memory: { _illustratorCharacterPromptInstruction: "boxes" } };
assert.equal(sceneSheetActive(withSceneSheetContext(captions, settings)), false);
const sheetContext = withSceneSheetContext(context, settings);
assert.deepEqual(sheetContext.memory, { _illustratorSceneSheet: true }, "prompt-writing advice stays out");
assert.equal(context.memory._imagePromptInstructions, "30 words.", "the caller's memory is untouched");

const template = renderAgentPromptTemplate(agent.promptTemplate, settings, sheetContext);
assert.match(template, /"I" and "you" in the story are Tobin\./u);
assert.match(template, /"shouldGenerate": boolean/u);
assert.match(template, /looks: "" for Tobin, who have a picture/u, "the writer is told whose looks are known");
assert.equal(renderAgentPromptTemplate(agent.promptTemplate, {}, context), agent.promptTemplate);

// The Illustration button gets the same sheet and accepts it.
const manual = (forContext: AgentContext) =>
  buildManualIllustratorPromptMessages({
    context: forContext,
    contextSize: 5,
    selectedPromptTemplate: renderAgentPromptTemplate(agent.promptTemplate, settings, forContext),
    styleInstruction: "Ink outlines.",
    imagePromptInstructions: "30 words.",
  })
    .map((message) => message.content)
    .join("\n");
assert.match(manual(sheetContext), /Fill in the scene sheet now/u);
assert.doesNotMatch(manual(sheetContext), /Ink outlines|30 words|provider-ready/u);
assert.match(manual(context), /Ink outlines[\s\S]*30 words/u);
const plan = parseManualIllustratorPromptPlan(JSON.stringify(answer));
assert.equal(plan?.prompt, prompt);
assert.deepEqual(plan?.sceneSheet, sheet);
console.log("scene sheet regression passed");
