// Custom-mods: Wardrobe `.mavatar` variant management for MeshAvatarSetupPanel and MeshAvatarSection.
import { useMemo, useState } from "react";
import { Trash2, Upload } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  avatarModelPath,
  normalizeWardrobeItems,
  type AvatarConfig,
  type AvatarOwnerRef,
  type WardrobeItem,
} from "@marinara-engine/shared";
import { useAvatarModelActions, useAvatarModelChanged } from "../../../../hooks/use-avatar-models";
import { useCharacter, usePersona } from "../../../../hooks/use-characters";
import { api } from "../../../../lib/api-client";
import { pickFiles } from "../../../../lib/pick-files";
import { SettingsButton } from "../../../../components/panels/settings/SettingControls";
import { Select } from "../../../../components/ui/Select";
import { Spinner } from "../../../../components/ui/Spinner";
import { AVATAR_SETUP_SELECT_CLASS, errorMessage } from "../pngtuber/PngtuberSetupPanel";

function readCharacterWardrobe(character: unknown): WardrobeItem[] {
  if (!character || typeof character !== "object") return [];
  const raw = (character as { data?: unknown }).data;
  let data: Record<string, unknown> = {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") data = parsed as Record<string, unknown>;
    } catch {
      return [];
    }
  } else if (raw && typeof raw === "object") {
    data = raw as Record<string, unknown>;
  }
  const extensions =
    data.extensions && typeof data.extensions === "object" ? (data.extensions as Record<string, unknown>) : {};
  return normalizeWardrobeItems(extensions.wardrobe);
}

/** Wardrobe items belonging to this character or persona, sorted with Forms before Outfits. */
export function useOwnerWardrobeItems(owner: AvatarOwnerRef): WardrobeItem[] {
  const { data: character } = useCharacter(owner.ownerType === "character" ? owner.ownerId : null);
  const { data: persona } = usePersona(owner.ownerType === "persona" ? owner.ownerId : null);
  return useMemo(() => {
    const items =
      owner.ownerType === "persona" ? normalizeWardrobeItems(persona?.wardrobe) : readCharacterWardrobe(character);
    return [...items].sort((left, right) => {
      if (left.mode !== right.mode) return left.mode === "transformation" ? -1 : 1;
      return left.name.localeCompare(right.name);
    });
  }, [character, owner.ownerType, persona?.wardrobe]);
}

export function MeshAvatarWardrobeVariants({
  owner,
  config,
  onChanged,
}: {
  owner: AvatarOwnerRef;
  config: AvatarConfig | null;
  onChanged?: () => void;
}) {
  const { t } = useTranslation();
  const items = useOwnerWardrobeItems(owner);
  const { importFile } = useAvatarModelActions(owner, onChanged);
  const changed = useAvatarModelChanged(owner, onChanged);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);

  const removeVariant = useMutation({
    mutationFn: (itemId: string) =>
      api.delete<AvatarConfig>(`${avatarModelPath(owner)}/kinds/mesh-avatar/wardrobe/${encodeURIComponent(itemId)}`),
    onSuccess: (next) => {
      void changed(next);
    },
  });

  if (items.length === 0) return null;

  const variants = config?.kinds["mesh-avatar"]?.wardrobeVariants ?? {};
  const busy = importFile.isPending || removeVariant.isPending;

  const onImportVariant = (item: WardrobeItem, files: FileList) => {
    const file = files[0];
    if (!file) return;
    setBusyItemId(item.id);
    importFile.mutate(
      { kind: "mesh-avatar", file, wardrobeItemId: item.id },
      {
        onSuccess: () => toast.success(t("avatars.meshAvatar.wardrobeImported", { name: item.name })),
        onError: (error) => toast.error(t("avatars.meshAvatar.importFailed", { reason: errorMessage(error) })),
        onSettled: () => setBusyItemId(null),
      },
    );
  };

  const onRemoveVariant = (item: WardrobeItem) => {
    setBusyItemId(item.id);
    removeVariant.mutate(item.id, {
      onSuccess: () => toast.success(t("avatars.meshAvatar.wardrobeRemoved", { name: item.name })),
      onError: (error) => toast.error(t("avatars.meshAvatar.saveFailed", { reason: errorMessage(error) })),
      onSettled: () => setBusyItemId(null),
    });
  };

  return (
    <div className="space-y-2 border-t border-[var(--border)] pt-3">
      <div>
        <div className="text-[0.6875rem] font-semibold text-[var(--foreground)]">
          {t("avatars.meshAvatar.wardrobeTitle")}
        </div>
        <p className="text-[0.625rem] text-[var(--muted-foreground)]">{t("avatars.meshAvatar.wardrobeDescription")}</p>
      </div>
      <div className="space-y-1.5">
        {items.map((item) => {
          const hasVariant = !!variants[item.id];
          const itemBusy = busy && busyItemId === item.id;
          return (
            <div
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--secondary)]/60 px-2.5 py-2 ring-1 ring-[var(--border)]"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--foreground)]">
                  <span className="truncate">{item.name}</span>
                  <span className="shrink-0 rounded bg-[var(--background)]/70 px-1.5 py-0.5 text-[0.5625rem] uppercase tracking-wide text-[var(--muted-foreground)]">
                    {item.mode === "transformation"
                      ? t("avatars.meshAvatar.wardrobeModeForm")
                      : t("avatars.meshAvatar.wardrobeModeOutfit")}
                  </span>
                </div>
                <p className="text-[0.625rem] text-[var(--muted-foreground)]">
                  {hasVariant
                    ? t("avatars.meshAvatar.wardrobeCustomStatus")
                    : t("avatars.meshAvatar.wardrobeDefaultStatus")}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <SettingsButton
                  disabled={busy}
                  onClick={() => pickFiles({ accept: ".mavatar", onSelect: (files) => onImportVariant(item, files) })}
                >
                  {itemBusy && importFile.isPending ? (
                    <Spinner size="sm" aria-hidden="true" />
                  ) : (
                    <Upload size="0.75rem" aria-hidden="true" />
                  )}
                  {hasVariant ? t("avatars.meshAvatar.replace") : t("avatars.meshAvatar.import")}
                </SettingsButton>
                {hasVariant && (
                  <SettingsButton variant="danger" disabled={busy} onClick={() => onRemoveVariant(item)}>
                    <Trash2 size="0.75rem" aria-hidden="true" />
                    {t("avatars.meshAvatar.remove")}
                  </SettingsButton>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Optional save-target picker for MeshAvatarSection so generated `.mavatar` rigs can be saved straight to a Wardrobe item. */
export function MeshAvatarWardrobeTargetSelect({
  owner,
  value,
  disabled,
  onChange,
}: {
  owner: AvatarOwnerRef;
  value: string;
  disabled?: boolean;
  onChange: (wardrobeItemId: string) => void;
}) {
  const { t } = useTranslation();
  const items = useOwnerWardrobeItems(owner);
  if (items.length === 0) return null;
  return (
    <div className="md:max-w-sm">
      <label className="flex flex-col gap-1 text-[0.6875rem] font-medium text-[var(--muted-foreground)]">
        {t("avatars.meshAvatar.wardrobeSaveTarget")}
        <Select
          id="avatar-mesh-wardrobe-target"
          disabled={disabled}
          label={t("avatars.meshAvatar.wardrobeSaveTarget")}
          value={value}
          onChange={onChange}
          className={AVATAR_SETUP_SELECT_CLASS}
          options={[
            { value: "", label: t("avatars.meshAvatar.wardrobeSaveTargetDefault") },
            ...items.map((item) => ({
              value: item.id,
              label: `${item.name} (${
                item.mode === "transformation"
                  ? t("avatars.meshAvatar.wardrobeModeForm")
                  : t("avatars.meshAvatar.wardrobeModeOutfit")
              })`,
            })),
          ]}
        />
      </label>
    </div>
  );
}
