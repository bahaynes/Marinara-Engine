// Character Tracker portraits: the automatic one for a new NPC and the manual redo from a portrait.
import {
  DEFAULT_TRACKER_PORTRAIT_REWRITE_PROMPT,
  findImageStyleProfile,
  mergeNegativePrompt,
  readImageNegativeTags,
  resolveTrackerPortraitRewriteSettings,
  type ImageGenRequest,
  base64ToBytes,
} from "@marinara-engine/shared";
import { isDebugAgentsEnabled } from "../../config/runtime-config.js";
import type { DB } from "../../db/connection.js";
import { logDebugOverride, logger } from "../../lib/logger.js";
import { openMediaStore, type MediaStore } from "../../platform/media-store.js";
import { npcAvatarSlug } from "../game/npc-avatar-utils.js";
import {
  resolveImageConnectionFallback,
  resolveReferenceImageConnection,
} from "../generation/media-connection-fallback.js";
import { createCharactersStorage } from "../storage/characters.storage.js";
import { createConnectionsStorage } from "../storage/connections.storage.js";
import { parseJsonRecord } from "../../utils/large-json.js";
import { getNpcRegistryService } from "./illustrator-npc-cast.js";
import { generateImage } from "./image-generation.js";
import { resolveConnectionImageDefaults, resolveConnectionImageQuality } from "./image-generation-defaults.js";
import { loadImageGenerationUserSettings } from "./image-generation-settings.js";
import { compileImagePrompt } from "./image-prompt-compiler.js";
import { rewriteTrackerPortraitPrompt, type RewriteTrackerPortraitPromptArgs } from "./tracker-portrait-rewriter.js";

export interface TrackerPortraitCharacter {
  name: string;
  /** Optional card Image Appearance override tags, placed verbatim before `appearance`. */
  imageAppearance?: unknown;
  /** Raw tracker fields (or card fallback): anything but text is left out. */
  appearance?: unknown;
  outfit?: unknown;
  mood?: unknown;
  /** Pronouns or gender in the tracker's or registry's words ("he", "female"). */
  gender?: unknown;
  customFields?: unknown;
  /** The tracker row's card id, when it has a card. */
  characterId?: unknown;
}

/** A card-backed tracker row's negative image tags (#10009), read as the card is in this chat. */
export async function readTrackerCardNegativeTags(
  db: DB,
  chatId: string,
  characterId: unknown,
): Promise<string | null> {
  if (typeof characterId !== "string" || !characterId.trim()) return null;
  const card = await createCharactersStorage(db)
    .getById(characterId, chatId)
    .catch(() => null);
  if (!card) return null;
  return readImageNegativeTags(parseJsonRecord(parseJsonRecord(card.data).extensions));
}

/** The person's pronouns: the tracker row's own field or custom field, else the NPC Registry's. */
async function trackedGender(chatId: string, character: TrackerPortraitCharacter): Promise<string> {
  const custom = Object.entries(parseJsonRecord(character.customFields)).find(
    ([key]) => key.trim().toLowerCase() === "gender",
  )?.[1];
  const own = clause(character.gender) || clause(custom);
  if (own) return own;
  const name = clause(character.name).toLowerCase();
  const registry = await getNpcRegistryService()
    ?.current(chatId)
    .catch(() => null);
  for (const entry of registry?.npcs.values() ?? []) {
    if ([entry.name, ...(entry.aliases ?? [])].some((known) => known.trim().toLowerCase() === name)) {
      return clause(entry.gender);
    }
  }
  return "";
}

const clause = (value: unknown) => (typeof value === "string" ? value : "").replace(/\s+/g, " ").trim();

// ponytail: a keyword guess at "not a person". It misses other creatures and a dragon described only by parts;
// upgrade path is a per-character form record that names the form.
const CREATURE_RE = /\b(?:dragons?|wyverns?|drakes?)\b/i;
const HUMAN_FORM_RE = /\bhuman form\b/i;

/** Dragons and the like: a "head and shoulders, detailed face" frame turned them into anthros. */
export function isCreatureLooks(appearance: string): boolean {
  return CREATURE_RE.test(appearance) && !HUMAN_FORM_RE.test(appearance);
}

/** "a man" or "a woman" when the text says so plainly; anything else is "one person", never a guess. */
export function portraitSubject(gender: unknown): string {
  const words = clause(gender)
    .toLowerCase()
    .split(/[^a-z]+/u);
  const male = words.some((word) => ["he", "him", "his", "male", "man", "boy", "masculine"].includes(word));
  const female = words.some((word) => ["she", "her", "hers", "female", "woman", "girl", "feminine"].includes(word));
  if (male === female) return "one person";
  return male ? "one man" : "one woman";
}

/**
 * custom-mods: the frame goes first. Image models weigh the start most, and a frame named only at the end lost to
 * tracked text that describes a scene: full figures, turned heads, a second person.
 */
function portraitFrame(character: TrackerPortraitCharacter): string {
  const known = portraitSubject(character.gender);
  const subject = known === "one person" ? portraitSubject(character.appearance) : known;
  return `Close head-and-shoulders portrait of ${subject}, alone in the picture, facing the viewer, the whole face clearly visible, simple soft background.`;
}

/**
 * The portrait prompt: optional card override tags verbatim, tracked look, plus tracked outfit unless
 * `includeOutfit` is off. Keep complete tracked text; style compilation must not drop visual details.
 * A creature gets a whole-animal frame and no outfit.
 */
export function buildTrackerPortraitPrompt(
  character: TrackerPortraitCharacter,
  includeOutfit: boolean,
  options: { referenceLine?: string | null } = {},
): string {
  const name = clause(character.name) || "Character";
  const imageAppearance = clause(character.imageAppearance);
  const appearance = clause(character.appearance);
  if (isCreatureLooks(appearance)) {
    return [
      `Portrait of ${name}.`,
      appearance,
      "Full-body creature portrait: the whole animal in its natural four-limbed pose, animal anatomy and proportions, not a humanoid, no clothing, no human face, high quality",
    ].join("\n");
  }
  // Skip exact duplication when Look matches the override, while preserving extra scene details.
  const extraAppearance =
    appearance && (!imageAppearance || appearance.toLowerCase() !== imageAppearance.toLowerCase()) ? appearance : "";
  const outfit = includeOutfit ? clause(character.outfit) : "";
  const referenceLine = clause(options.referenceLine);
  return [
    portraitFrame(character),
    `Portrait of ${name}.`,
    imageAppearance,
    extraAppearance,
    // Without a word about clothes some models draw bare shoulders.
    outfit || "Wearing simple everyday clothes that suit them.",
    referenceLine,
    "Character portrait, head and shoulders, detailed face, high quality",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The chat's image style: the game setup's choice first, then the chat's. */
export function trackerPortraitStyleProfileId(chatMeta: Record<string, unknown>): string | null {
  const setup = chatMeta.gameSetupConfig as Record<string, unknown> | undefined;
  const id = setup?.imageStyleProfileId ?? chatMeta.imageStyleProfileId;
  return typeof id === "string" ? id : null;
}

/** Refuses a portrait: one for this character is already being made, or a newer one was saved meanwhile. */
export class TrackerPortraitConflictError extends Error {}

/** Character keys currently generating a portrait, so one character never gets two paid requests at once. */
const portraitsInProgress = new Set<string>();

const savedFileStamp = (store: MediaStore, path: string) => {
  const file = store.statSync(path);
  return file ? `${file.lastModified}:${file.size}` : null;
};

export interface TrackerPortraitRewriteOption {
  enabled: boolean;
  prompt?: string;
  chatConnectionId?: string | null;
  illustratorPromptConnectionId?: string | null;
}

/** Builds the `rewritePrompt` option for `generateTrackerPortrait` from Character Tracker settings and chat state. */
export function trackerPortraitRewriteOption(
  trackerSettings: Record<string, unknown> | null | undefined,
  chatMeta: Record<string, unknown> | null | undefined,
  chatConnectionId: unknown,
): TrackerPortraitRewriteOption {
  const illustratorPromptConnectionId =
    typeof chatMeta?.illustratorPromptConnectionId === "string" ? chatMeta.illustratorPromptConnectionId : null;
  return {
    ...resolveTrackerPortraitRewriteSettings(trackerSettings),
    chatConnectionId: typeof chatConnectionId === "string" ? chatConnectionId : null,
    illustratorPromptConnectionId,
  };
}

/**
 * Generates the portrait and saves it on disk only after the image arrives. Returns its URL path.
 * When `uniqueFilename` is true, writes an immutable per-scene file so earlier swipes/branches stay intact;
 * otherwise overwrites `<safeName>.png` unless something else (such as an upload) saved it meanwhile.
 */
export async function generateTrackerPortrait(args: {
  db: DB;
  connectionId: string;
  chatId: string;
  styleProfileId: string | null;
  character: TrackerPortraitCharacter;
  includeOutfit: boolean;
  uniqueFilename?: boolean;
  referenceImage?: string;
  referenceLine?: string | null;
  /**
   * The card's negative image tags. The rewriter writes the positive only, so they join the negative here. Left
   * out, a card-backed row's tags are read from its card (the tracker's Auto-generate avatars).
   */
  negativeTags?: string | null;
  rewritePrompt?: TrackerPortraitRewriteOption;
  rewriteFn?: (args: RewriteTrackerPortraitPromptArgs) => Promise<string | null>;
  debugMode?: boolean;
  onFallback?: ImageGenRequest["onFallback"];
}): Promise<string> {
  const safeName = npcAvatarSlug(args.character.name);
  if (!safeName) throw new Error("Invalid character name");
  const npcAvatars = openMediaStore("npcAvatars");
  const npcDir = npcAvatars.pathOf(args.chatId);
  const lockKey = `${npcDir}:${safeName}`;
  const filename = args.uniqueFilename ? `scene-${safeName}-${crypto.randomUUID().slice(0, 8)}.png` : `${safeName}.png`;
  const portraitFile = `${args.chatId}/${filename}`;
  if (portraitsInProgress.has(lockKey)) {
    throw new TrackerPortraitConflictError("A portrait for this character is already being made.");
  }
  portraitsInProgress.add(lockKey);
  try {
    const savedBefore = args.uniqueFilename ? null : savedFileStamp(npcAvatars, portraitFile);
    const connections = createConnectionsStorage(args.db);
    const chosen = await connections.getWithKey(args.connectionId);
    if (!chosen) throw new Error("Image connection not found");
    const connection = args.referenceImage ? await resolveReferenceImageConnection(connections, chosen) : chosen;
    const model = connection.model || "";
    const imageDefaults = resolveConnectionImageDefaults(connection);
    const imageSettings = await loadImageGenerationUserSettings(args.db);
    const resolvedStyleProfile = findImageStyleProfile(
      imageSettings.styleProfiles,
      args.styleProfileId || imageDefaults?.styleProfileId || imageSettings.styleProfiles.defaultProfileId,
    );

    let promptToCompile: string | null = null;
    if (args.rewritePrompt?.enabled) {
      const rewriter = args.rewriteFn ?? rewriteTrackerPortraitPrompt;
      try {
        const rewritten = await rewriter({
          db: args.db,
          chatConnectionId: args.rewritePrompt.chatConnectionId ?? null,
          illustratorPromptConnectionId: args.rewritePrompt.illustratorPromptConnectionId ?? null,
          systemPrompt: args.rewritePrompt.prompt || DEFAULT_TRACKER_PORTRAIT_REWRITE_PROMPT,
          character: args.character,
          includeOutfit: args.includeOutfit,
          promptMode: resolvedStyleProfile.promptMode,
          portraitTags: resolvedStyleProfile.subjectTags.portrait ?? "",
          imagePromptInstructions: connection.imagePromptInstructions,
          debugMode: args.debugMode,
        });
        if (rewritten) {
          promptToCompile = [rewritten, clause(args.referenceLine)].filter(Boolean).join("\n");
        }
      } catch (err) {
        logger.warn(
          err,
          '[character-tracker/portrait-rewriter] Rewrite failed for "%s"; falling back to direct prompt',
          args.character.name,
        );
      }
    }

    const compiled = compileImagePrompt({
      kind: "portrait",
      prompt:
        promptToCompile ??
        buildTrackerPortraitPrompt(
          { ...args.character, gender: await trackedGender(args.chatId, args.character) },
          args.includeOutfit,
          { referenceLine: args.referenceLine },
        ),
      negativePrompt:
        mergeNegativePrompt(
          "",
          (args.negativeTags !== undefined
            ? args.negativeTags
            : await readTrackerCardNegativeTags(args.db, args.chatId, args.character.characterId)) ?? "",
        ) || undefined,
      styleProfiles: imageSettings.styleProfiles,
      styleProfileId: args.styleProfileId,
      imageDefaults,
    });
    const debugOverrideEnabled = args.debugMode === true || isDebugAgentsEnabled();
    logDebugOverride(debugOverrideEnabled, "[debug/character-tracker/portrait] prompt:\n%s", compiled.prompt);
    if (compiled.negativePrompt) {
      logDebugOverride(
        debugOverrideEnabled,
        "[debug/character-tracker/portrait] negative prompt:\n%s",
        compiled.negativePrompt,
      );
    }
    const image = await generateImage(
      model,
      connection.baseUrl || "https://image.pollinations.ai",
      connection.apiKey || "",
      connection.imageService || (connection as { imageGenerationSource?: string }).imageGenerationSource || model,
      {
        prompt: compiled.prompt,
        negativePrompt: compiled.negativePrompt || undefined,
        model,
        width: imageSettings.portrait.width,
        height: imageSettings.portrait.height,
        ...(args.referenceImage ? { referenceImages: [args.referenceImage] } : {}),
        imageEndpointId: connection.imageEndpointId || undefined,
        comfyWorkflow: connection.comfyuiWorkflow || undefined,
        imageDefaults,
        quality: resolveConnectionImageQuality(connection),
        debugMode: args.debugMode,
        preserveProviderOutput: true,
        fallback: await resolveImageConnectionFallback(connections, connection.id),
        onFallback: args.onFallback,
      },
    );
    if (!args.uniqueFilename && savedFileStamp(npcAvatars, portraitFile) !== savedBefore) {
      throw new TrackerPortraitConflictError(
        "A newer portrait was saved while this one was being made, so it was kept.",
      );
    }
    npcAvatars.writeSync(portraitFile, base64ToBytes(image.base64));
    return `/api/avatars/npc/${args.chatId}/${filename}`;
  } finally {
    portraitsInProgress.delete(lockKey);
  }
}
