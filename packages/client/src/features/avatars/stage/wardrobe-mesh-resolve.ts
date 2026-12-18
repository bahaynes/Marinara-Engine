// Custom-mods: pure resolver for wardrobe-scoped `.mavatar` variants on the 2D Avatars stage.
// Kept free of React and DOM imports so Node regression tests can run it directly.
import type { AvatarConfig, WardrobePick } from "@marinara-engine/shared";

/** If `config` has a `mesh-avatar` variant matching the owner's active Wardrobe Form (preferred) or Outfit,
 *  returns a shallow copy of `config` whose `kinds["mesh-avatar"]` points to that variant's `.mavatar` file
 *  and expression map. Otherwise returns `config` unchanged. */
export function resolveMeshAvatarConfigForWardrobe(
  config: AvatarConfig | null,
  pick: WardrobePick | null | undefined,
): AvatarConfig | null {
  if (!config || !pick) return config;
  const mesh = config.kinds["mesh-avatar"];
  const variants = mesh?.wardrobeVariants;
  if (!mesh || !variants) return config;
  const variant =
    (pick.formId ? variants[pick.formId] : undefined) ?? (pick.outfitId ? variants[pick.outfitId] : undefined);
  if (!variant) return config;
  return {
    ...config,
    kinds: {
      ...config.kinds,
      "mesh-avatar": {
        ...mesh,
        file: variant.file,
        expressionMap: variant.expressionMap,
        source: variant.source,
      },
    },
  };
}
