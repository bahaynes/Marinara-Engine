import assert from "node:assert/strict";
import { avatarConfigSchema, createAvatarConfig, type MeshAvatarData } from "../../../packages/shared/src/index.ts";
import {
  mergeMeshAvatarData,
  meshAvatarFilePaths,
  withoutMeshWardrobeVariant,
} from "../../../packages/server/src/services/avatars/wardrobe-mesh-variants.ts";
import { resolveMeshAvatarConfigForWardrobe } from "../../../packages/client/src/features/avatars/stage/wardrobe-mesh-resolve.ts";

const owner = { ownerType: "persona" as const, ownerId: "cinder-1" };
const now = "2026-12-18T12:00:00.000Z";

const dragonMesh: MeshAvatarData = {
  file: "mesh-avatar/avatar-dragon.mavatar",
  expressionMap: { neutral: { target: "neutral", source: "preset", confidence: 1 } },
  source: "import",
};

const humanMesh: MeshAvatarData = {
  file: "mesh-avatar/avatar-human.mavatar",
  expressionMap: { neutral: { target: "smile", source: "user", confidence: 1 } },
  source: "generated",
};

const casualMesh: MeshAvatarData = {
  file: "mesh-avatar/avatar-casual.mavatar",
  expressionMap: { neutral: { target: "neutral", source: "preset", confidence: 1 } },
  source: "import",
};

// 1. Adding a Wardrobe variant preserves the base `.mavatar` and lists both files for GC protection.
const withHuman = mergeMeshAvatarData(dragonMesh, humanMesh, "human-form");
assert.equal(withHuman.file, dragonMesh.file);
assert.equal(withHuman.wardrobeVariants?.["human-form"]?.file, humanMesh.file);
assert.deepEqual(meshAvatarFilePaths(withHuman), [dragonMesh.file, humanMesh.file]);

// 2. Adding a second variant keeps the first; replacing the base keeps all variants.
const withBoth = mergeMeshAvatarData(withHuman, casualMesh, "casual-outfit");
const replacedBase = mergeMeshAvatarData(withBoth, {
  file: "mesh-avatar/avatar-dragon-v2.mavatar",
  expressionMap: dragonMesh.expressionMap,
  source: "import",
});
assert.equal(replacedBase.file, "mesh-avatar/avatar-dragon-v2.mavatar");
assert.equal(replacedBase.wardrobeVariants?.["human-form"]?.file, humanMesh.file);
assert.equal(replacedBase.wardrobeVariants?.["casual-outfit"]?.file, casualMesh.file);

// 3. Schema validates the config with wardrobeVariants.
const fullConfig = {
  ...createAvatarConfig(owner, now),
  activeKind: "mesh-avatar" as const,
  kinds: { "mesh-avatar": replacedBase },
};
const parsed = avatarConfigSchema.safeParse(fullConfig);
assert.equal(parsed.success, true, parsed.success ? "" : parsed.error.message);

// 4. Stage resolution: Form overrides Outfit, Outfit overrides Default, unknown/empty falls back to Default.
const pickedForm = resolveMeshAvatarConfigForWardrobe(fullConfig, {
  formId: "human-form",
  outfitId: "casual-outfit",
});
assert.equal(pickedForm?.kinds["mesh-avatar"]?.file, humanMesh.file);
assert.equal(pickedForm?.kinds["mesh-avatar"]?.expressionMap.neutral?.target, "smile");

const pickedOutfit = resolveMeshAvatarConfigForWardrobe(fullConfig, { outfitId: "casual-outfit" });
assert.equal(pickedOutfit?.kinds["mesh-avatar"]?.file, casualMesh.file);

const pickedFallback = resolveMeshAvatarConfigForWardrobe(fullConfig, { formId: "anthro-form" });
assert.equal(pickedFallback, fullConfig);

// 5. Removing a variant drops it cleanly and leaves other variants intact.
const removed = withoutMeshWardrobeVariant(fullConfig, "human-form", now);
assert.equal(removed.changed, true);
assert.equal(removed.config.kinds["mesh-avatar"]?.wardrobeVariants?.["human-form"], undefined);
assert.equal(removed.config.kinds["mesh-avatar"]?.wardrobeVariants?.["casual-outfit"]?.file, casualMesh.file);

console.log("wardrobe-mesh-avatar regression passed");
