// Custom-mods: pure helpers for wardrobe-scoped `.mavatar` variants in 2D Avatars.
// Kept pure and separate from upstream storage/routes so rebases stay tiny and unit tests need no mocks.
import type {
  AvatarConfig,
  AvatarFilePath,
  AvatarKindDataMap,
  MeshAvatarData,
  MeshAvatarVariantData,
} from "@marinara-engine/shared";

export const MAX_MESH_WARDROBE_VARIANTS = 100;

/** Every `.mavatar` file referenced by a `mesh-avatar` config, including Wardrobe variants. */
export function meshAvatarFilePaths(data: MeshAvatarData): AvatarFilePath[] {
  const variantFiles = Object.values(data.wardrobeVariants ?? {}).map((variant) => variant.file);
  return [...new Set([data.file, ...variantFiles])];
}

/** Merge a newly imported or generated `mesh-avatar` payload into the owner's existing config.
 *  - With `wardrobeItemId`: stores the new `.mavatar` under `wardrobeVariants[wardrobeItemId]` and keeps the
 *    base `.mavatar` intact (seeding the base when the owner did not have one yet).
 *  - Without `wardrobeItemId`: replaces the base `.mavatar` while preserving existing `wardrobeVariants`. */
export function mergeMeshAvatarData(
  current: MeshAvatarData | undefined,
  incoming: MeshAvatarData,
  wardrobeItemId?: string,
): AvatarKindDataMap["mesh-avatar"] {
  const cleanId = wardrobeItemId?.trim();
  const variant: MeshAvatarVariantData = {
    file: incoming.file,
    expressionMap: incoming.expressionMap,
    source: incoming.source,
  };
  if (!cleanId) {
    return current?.wardrobeVariants && Object.keys(current.wardrobeVariants).length > 0
      ? { ...variant, wardrobeVariants: current.wardrobeVariants }
      : variant;
  }
  const existing = current?.wardrobeVariants ?? {};
  if (!(cleanId in existing) && Object.keys(existing).length >= MAX_MESH_WARDROBE_VARIANTS) {
    throw new RangeError(`Too many Wardrobe mesh avatar variants (max ${MAX_MESH_WARDROBE_VARIANTS}).`);
  }
  const base: MeshAvatarVariantData = current
    ? { file: current.file, expressionMap: current.expressionMap, source: current.source }
    : variant;
  return {
    ...base,
    wardrobeVariants: { ...existing, [cleanId]: variant },
  };
}

/** Return a copy of `current` with one Wardrobe `.mavatar` variant removed, or `current` if absent. */
export function withoutMeshWardrobeVariant(
  current: AvatarConfig,
  wardrobeItemId: string,
  now = new Date().toISOString(),
): { config: AvatarConfig; changed: boolean } {
  const cleanId = wardrobeItemId.trim();
  const mesh = current.kinds["mesh-avatar"];
  if (!cleanId || !mesh?.wardrobeVariants || !(cleanId in mesh.wardrobeVariants)) {
    return { config: current, changed: false };
  }
  const { [cleanId]: _removed, ...remaining } = mesh.wardrobeVariants;
  const nextMesh: MeshAvatarData =
    Object.keys(remaining).length > 0
      ? { file: mesh.file, expressionMap: mesh.expressionMap, source: mesh.source, wardrobeVariants: remaining }
      : { file: mesh.file, expressionMap: mesh.expressionMap, source: mesh.source };
  return {
    changed: true,
    config: {
      ...current,
      kinds: { ...current.kinds, "mesh-avatar": nextMesh },
      updatedAt: now,
    },
  };
}
