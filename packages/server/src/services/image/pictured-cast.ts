// custom-mods: a character whose reference picture reaches the image model needs no card prose.
import { resolveImageBackend } from "@marinara-engine/shared";
import { avatarImageService } from "../avatars/generation/generation-context.js";
import type { ImageGenRequest } from "./image-generation.js";
import {
  readIllustratorImageAppearanceOverride,
  personaEntityId,
  splitEnsembleAppearance,
} from "./character-prompts.js";
import { COMFYUI_MAX_REFERENCE_IMAGES, numberedComfyReferencePlaceholder } from "./comfyui-reference-placeholders.js";
import { maxReferenceSlotsForSource } from "./image-agent-comfy-extensions.js";
import { isNovelAiImageConnection } from "./illustrator-references.js";
import type { ReferencePicture } from "./reference-budget.js";
import { imageConnectionTakesEntryPictures } from "./writer-reference-pictures.js";

type PictureConnection = Parameters<typeof imageConnectionTakesEntryPictures>[0] & {
  imageGenerationSource?: string | null;
};

type AvatarConnection = Parameters<typeof avatarImageService>[0];

/** Backends where the model decides per request whether it looks at a picture, so its prompt keeps the card text. */
const UNSURE_BACKENDS = new Set(["nanogpt", "spicyapi"]);

/** How many reference pictures surely reach the connection's model; 0 when its prompts still need the card text. */
export function likenessPictureSlots(connection: PictureConnection): number {
  // NovelAI pairs a picture with tags, and a start-picture service only draws over the first one.
  if (isNovelAiImageConnection(connection) || !imageConnectionTakesEntryPictures(connection)) return 0;
  const { source, baseUrl, serviceHint, model, comfyWorkflow } = avatarImageService(connection as AvatarConnection);
  if (UNSURE_BACKENDS.has(resolveImageBackend(source, baseUrl, serviceHint, model))) return 0;
  if (!comfyWorkflow) return maxReferenceSlotsForSource(source);
  for (let slots = COMFYUI_MAX_REFERENCE_IMAGES; slots > 1; slots--) {
    const bases = ["reference_image", "reference_image_name"] as const;
    if (bases.some((base) => comfyWorkflow.includes(numberedComfyReferencePlaceholder(base, slots - 1)))) return slots;
  }
  return 1;
}

/**
 * Names whose card Appearance stays out of the image prompt, because their picture is sent. Measured on Qwen Image
 * 2.1 edit: the prose fights the picture (hair colour drifts, "occasional scratches" become wounds). The card's
 * image-only look is written for pictures, so it still goes along; so does an ensemble card, whose one picture is
 * not each member's face, and anyone whose picture falls past the slots or would be lost on the fallback connection.
 */
export function namesShownByPicture(args: {
  connection: PictureConnection;
  fallback: ImageGenRequest["fallback"] | null | undefined;
  pictures: readonly ReferencePicture[];
  locationTakesSlot: boolean;
  context: {
    characters: ReadonlyArray<{ id: string; name: string; appearance?: string | null }>;
    persona?: { name: string } | null;
    memory: Record<string, unknown>;
  };
}): string[] {
  const { fallback, context } = args;
  let slots = likenessPictureSlots(args.connection);
  if (fallback) {
    slots = Math.min(
      slots,
      likenessPictureSlots({
        model: fallback.model,
        baseUrl: fallback.baseUrl,
        imageService: fallback.serviceHint,
        imageGenerationSource: fallback.imageGenerationSource,
        comfyuiWorkflow: fallback.comfyWorkflow,
      }),
    );
  }
  const names: string[] = [];
  for (const picture of args.pictures.slice(0, Math.max(0, slots - (args.locationTakesSlot ? 1 : 0)))) {
    if (picture.kind !== "requested" && picture.kind !== "cast" && picture.kind !== "persona") continue;
    const card = context.characters.find((character) => character.id === picture.ownerId);
    const entityId = picture.kind === "persona" ? personaEntityId(context.memory) : picture.ownerId;
    if (readIllustratorImageAppearanceOverride(context.memory, entityId)) continue;
    if (card && splitEnsembleAppearance(card.appearance ?? "")) continue;
    names.push(card?.name ?? (picture.kind === "persona" ? context.persona?.name : undefined) ?? picture.name);
  }
  return names;
}
