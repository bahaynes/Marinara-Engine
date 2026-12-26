// Fork: a character whose reference picture reaches the image model gets no card prose in the image prompt.
import assert from "node:assert/strict";
import {
  likenessPictureSlots,
  namesShownByPicture,
} from "../../../packages/server/src/services/image/pictured-cast.js";
import {
  buildIllustratorAppearanceAppendix,
  IMAGE_APPEARANCE_OVERRIDES_MEMORY_KEY,
} from "../../../packages/server/src/services/image/character-prompts.js";
import type { ReferencePicture } from "../../../packages/server/src/services/image/reference-budget.js";

const comfy = (comfyuiWorkflow: string) => ({
  model: "any.safetensors",
  baseUrl: "http://localhost:8188",
  imageService: "comfyui",
  imageGenerationSource: "comfyui",
  comfyuiWorkflow,
});
const edit = comfy('{"1":"%reference_image_name_01%","2":"%reference_image_name_02%","3":"%reference_image_name_03%"}');

assert.equal(likenessPictureSlots(edit), 3, "as many as the workflow has slots");
assert.equal(likenessPictureSlots(comfy('{"1":"%reference_image%"}')), 1);
assert.equal(likenessPictureSlots(comfy('{"1":"%prompt%"}')), 0, "a text-only workflow needs the card text");
const service = (imageService: string, baseUrl: string, model: string) => ({
  model,
  baseUrl,
  imageService,
  imageGenerationSource: imageService,
});
assert.equal(likenessPictureSlots(service("novelai", "https://image.novelai.net", "nai-diffusion-4-5-full")), 0);
assert.equal(likenessPictureSlots(service("nanogpt", "https://nano-gpt.com/api/v1", "hidream")), 0, "may ignore it");
assert.equal(likenessPictureSlots(service("automatic1111", "http://localhost:7860", "sdxl")), 0, "a start picture");

const picture = (ownerId: string, kind: ReferencePicture["kind"] = "requested", name = ownerId): ReferencePicture => ({
  image: ownerId,
  name,
  kind,
  ownerId,
});
const context = {
  characters: [
    { id: "a", name: "Aria", appearance: "long prose about Aria" },
    { id: "b", name: "Bo", appearance: "long prose about Bo" },
    { id: "duo", name: "The Duo", appearance: "[Nyx] tall, black hair | [Jinx] short, red hair" },
  ],
  persona: { name: "Sam" },
  memory: { _personaId: "p" } as Record<string, unknown>,
};
const shown = (overrides: Partial<Parameters<typeof namesShownByPicture>[0]>) =>
  namesShownByPicture({
    connection: edit,
    fallback: undefined,
    pictures: [picture("a"), picture("p", "persona", "Sam (form: Wolf)"), picture("b")],
    locationTakesSlot: false,
    context,
    ...overrides,
  });

assert.deepEqual(shown({}), ["Aria", "Sam", "Bo"], "cards go by their own name, not a worn form's label");
assert.deepEqual(shown({ locationTakesSlot: true }), ["Aria", "Sam"], "past the last slot the text stays");
assert.deepEqual(shown({ connection: comfy("%prompt%") }), []);
assert.deepEqual(shown({ pictures: [picture("duo"), picture("a", "outfit")] }), [], "not a face of their own");
assert.deepEqual(
  shown({
    context: { ...context, memory: { ...context.memory, [IMAGE_APPEARANCE_OVERRIDES_MEMORY_KEY]: { a: "goggles" } } },
  }),
  ["Sam", "Bo"],
  "an image-only look still goes along",
);
assert.deepEqual(
  shown({
    fallback: {
      ...service("pollinations", "https://image.pollinations.ai", "flux"),
      source: "flux",
      apiKey: "",
    } as never,
  }),
  [],
  "a fallback that takes no pictures would draw strangers",
);

const appendix = (shownByPicture?: string[]) =>
  buildIllustratorAppearanceAppendix({
    sources: [],
    pictured: ["Aria", "Bo"],
    characterPrompts: [],
    wroteCaptions: false,
    resolution: {
      appearanceSources: [
        { name: "Aria", appearance: "long prose about Aria" },
        { name: "Bo", appearance: "long prose about Bo" },
      ],
      requestedAppearanceNames: ["Aria", "Bo"],
    },
    prompt: "two people at a table",
    writerHadAppearance: false,
    shownByPicture,
  });
assert.equal(appendix(["Aria"]), "Bo's Appearance: long prose about Bo");
assert.equal(appendix().split("\n").length, 2, "unchanged without pictures");
console.log("pictured cast regression passed");
