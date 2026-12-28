// Avatar stage: avatars in Roleplay and Game chats
// Mounted lazily by the chat surfaces. Picks each participant's kind (AvatarConfig.activeKind, falling
// back by AVATAR_KIND_AGENT to a saved kind whose agent is on), loads renderers with loadAvatarRenderer(),
// creates one director once an avatar shows, and runs the single frame loop within AVATAR_RENDER_BUDGET
// (DPR cap, fps, pause when hidden, offscreen, covered or effects-paused, reduced motion). It never hides the
// full-body sprite: the user turns that off by hand. Avatars share the saved sprite layout (placement key
// `<ownerId>:avatar`); Chat Settings' Avatars drawer turns Arrange on, sizes and frames them, with or without the
// Expression Engine. The stage itself has no controls.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { useQueries, type QueryObserverResult } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  AVATAR_2D_AGENT_ID,
  isAvatar3dKind,
  type AvatarConfig,
  type AvatarFeatureFlags,
  type AvatarImageRef,
  type AvatarKind,
  type CharacterSpriteCatalog,
  type PngtuberAvatarData,
  type SpriteCharacterVisualSettings,
  type SpritePlacement,
  type SpriteSide,
  type WardrobeSpriteLink,
} from "@marinara-engine/shared";
import { clampSpritePlacement, getDefaultSpritePlacement } from "../../../components/chat/sprite-placement";
import { useSpritePlacementDrag } from "../../../components/chat/use-sprite-placement-drag";
import { SPRITE_DISPLAY_SCALE_MAX, SPRITE_DISPLAY_SCALE_MIN } from "../../../components/chat/sprite-display-modes";
import { wardrobeSpriteList } from "../../../components/chat/wardrobe-sprite-list";
import { fetchAvatarModel, useAvatarModelList } from "../../../hooks/use-avatar-models";
import { spriteKeys, type SpriteInfo } from "../../../hooks/use-characters";
import { useMatchMedia } from "../../../hooks/use-match-media";
import { useReducedAmbientEffects } from "../../../hooks/use-reduced-ambient-effects";
import { useChatCovered, useEffectsPaused, useOnScreen } from "../../../hooks/use-scene-pause";
import { useTTSConfig } from "../../../hooks/use-tts";
import { api } from "../../../lib/api-client";
import { isOnDeviceModelWriting, useChatStore } from "../../../stores/chat.store";
import {
  AVATAR_RENDER_BUDGET,
  avatarModelKeys,
  type AvatarDirector,
  type AvatarFraming,
  type AvatarRenderer,
  type AvatarStageProps,
} from "../contract";
import { createAvatarDirector, isUserPersona } from "../director/avatar-director";
import { buildPngtuberLayersFromSprites } from "../renderers/pngtuber/pngtuber-layers";
import {
  AVATAR_PHONE_QUERY,
  AVATAR_SPEAKER_FADE_DEFAULT,
  applyAvatarFeatures,
  avatarDrawDue,
  avatarsUnderLoad,
  nextStageSpeaker,
  noticeAvatarTalking,
  ownerKey,
  recordAvatarDrawCost,
  resolveAvatarImage,
  selectStageAvatars,
  withSpriteAvatar,
  type AvatarDrawClock,
  type AvatarSpeakerFade,
  type StageAvatar,
  type StageAvatarSummary,
} from "./avatar-stage-logic";
import { lastStageSpeaker } from "./avatar-stage-speaker";
import { useAvatarRenderer } from "./use-avatar-renderer";
import { useWardrobeMeshPicks } from "./use-wardrobe-mesh-picks";
import { resolveMeshAvatarConfigForWardrobe } from "./wardrobe-mesh-resolve";
import type { WardrobePick } from "@marinara-engine/shared";

/** Where avatars stand, matching the chat's saved sprite layout. */
export interface AvatarStageLayout {
  side?: SpriteSide | "center";
  placements?: Record<string, SpritePlacement>;
  characterVisualSettings?: Record<string, SpriteCharacterVisualSettings>;
  /** Full-body sprite scale, which avatars share. */
  scale?: number;
  /** Scene-wide multiplier (Visual Novel sprite size). */
  scaleMultiplier?: number;
  /** Each 3D avatar's framing, by owner id (portrait when unset). */
  framings?: Record<string, AvatarFraming>;
  /** With two or more avatars, how the ones not speaking fade. */
  speakerFade?: AvatarSpeakerFade;
  /** The chat's messages, to open on whoever spoke last; without them the first avatar opens. */
  messages?: readonly { role: string; characterId?: string | null; content: string }[];
  /** Arrange mode, turned on in Chat Settings: avatars can be dragged and moved with the arrow keys. */
  editing?: boolean;
  onPlacementChange?: (placementKey: string, placement: SpritePlacement) => void;
  /** The avatars the stage shows, for Chat Settings' Avatars drawer; empty once the stage is gone. */
  onShownChange?: (avatars: StageAvatarSummary[]) => void;
  /** What each owner wears in this chat (#10097): sprite-built faces come from that folder, like the overlay's. */
  wardrobeSpriteLinks?: Record<string, WardrobeSpriteLink>;
  /** Owners whose card (and so wardrobe) is still loading: their sprites wait instead of flashing the plain ones. */
  wardrobeLoadingIds?: readonly string[];
}

interface StageSlot {
  renderer: AvatarRenderer;
  features: AvatarFeatureFlags;
}

/** Each participant's sprite list: null while loading, empty when it failed. Structurally shared by React
 *  Query, so an unchanged list keeps its identity. */
function combineSpriteLists(results: QueryObserverResult<SpriteInfo[]>[]): (SpriteInfo[] | null)[] {
  return results.map((result) => result.data ?? (result.isError ? [] : null));
}

/** Each participant's sprite folders while they wear a linked folder: data, or failed. Structurally shared. */
function combineCatalogs(
  results: QueryObserverResult<CharacterSpriteCatalog>[],
): { data: CharacterSpriteCatalog | undefined; failed: boolean }[] {
  return results.map((result) => ({ data: result.data, failed: result.isError }));
}

/** Narrowed lists by their source list and the handles they keep: narrowing builds a new array each time, and the
 *  sprite setup and each slot's config key on the array, so the same narrowing must hand back the same array. */
const narrowedListCache = new WeakMap<SpriteInfo[], Map<string, SpriteInfo[]>>();
function stableNarrowedList(
  all: SpriteInfo[] | null | undefined,
  narrowed: SpriteInfo[] | undefined,
): SpriteInfo[] | null {
  if (!narrowed) return null;
  if (!all || narrowed === all) return narrowed;
  const key = narrowed.map((sprite) => sprite.expression).join("\n");
  let lists = narrowedListCache.get(all);
  if (!lists) narrowedListCache.set(all, (lists = new Map()));
  const cached = lists.get(key);
  if (cached) return cached;
  lists.set(key, narrowed);
  return narrowed;
}

/** The PNGTuber setup a sprite list makes, built once per list so avatars do not remount on every render. */
const spriteSetupCache = new WeakMap<SpriteInfo[], PngtuberAvatarData | null>();
function spriteSetupFor(sprites: SpriteInfo[] | null | undefined): PngtuberAvatarData | null {
  if (!sprites) return null;
  if (!spriteSetupCache.has(sprites)) spriteSetupCache.set(sprites, buildPngtuberLayersFromSprites(sprites));
  return spriteSetupCache.get(sprites) ?? null;
}

export function avatarPlacementKey(ownerId: string) {
  return `${ownerId}:avatar`;
}

export function AvatarStage({
  chatId,
  mode,
  participants,
  enabledAgentIds,
  side = "left",
  placements,
  characterVisualSettings,
  scale = 1,
  scaleMultiplier = 1,
  framings,
  speakerFade = AVATAR_SPEAKER_FADE_DEFAULT,
  messages,
  editing = false,
  onPlacementChange,
  onShownChange,
  wardrobeSpriteLinks,
  wardrobeLoadingIds,
}: AvatarStageProps & AvatarStageLayout) {
  const { t } = useTranslation();
  const phone = useMatchMedia(AVATAR_PHONE_QUERY);
  const reducedMotion = useReducedAmbientEffects();
  const effectsPaused = useEffectsPaused();
  const stageRef = useRef<HTMLDivElement>(null);

  const { data: summaries } = useAvatarModelList(participants.length > 0 && enabledAgentIds.length > 0);
  const wardrobeMeshPicks = useWardrobeMeshPicks(chatId, participants);
  // Sprite-backed saved PNGTuber setups resolve pictures from their owner's sprite list.
  const spriteLists = useQueries({
    queries: participants.map(({ owner }) => ({
      queryKey: spriteKeys.list(owner.ownerId),
      queryFn: () => api.get<SpriteInfo[]>(`/sprites/${owner.ownerId}`),
      enabled: enabledAgentIds.includes(AVATAR_2D_AGENT_ID),
      staleTime: 5 * 60_000,
    })),
    combine: combineSpriteLists,
  });
  // The folders, only for owners wearing a linked sprite folder (#10097).
  const catalogs = useQueries({
    queries: participants.map(({ owner }) => ({
      queryKey: spriteKeys.catalog(owner.ownerId),
      queryFn: () => api.get<CharacterSpriteCatalog>(`/sprites/${owner.ownerId}/catalog`),
      enabled: enabledAgentIds.includes(AVATAR_2D_AGENT_ID) && !!wardrobeSpriteLinks?.[owner.ownerId],
      staleTime: 5 * 60_000,
    })),
    combine: combineCatalogs,
  });
  const spritesByOwner = useMemo(
    () =>
      new Map(
        participants.map((participant, position) => {
          const ownerId = participant.owner.ownerId;
          const all = spriteLists[position];
          const narrowed = wardrobeSpriteList(
            all ?? undefined,
            catalogs[position]?.data,
            wardrobeSpriteLinks?.[ownerId],
            {
              pending: wardrobeLoadingIds?.includes(ownerId) ?? false,
              catalogFailed: catalogs[position]?.failed ?? false,
            },
          );
          // A waiting owner (card or catalog loading) has no list yet, like a sprite list still loading.
          return [ownerKey(participant.owner), stableNarrowedList(all, narrowed)];
        }),
      ),
    [catalogs, participants, spriteLists, wardrobeLoadingIds, wardrobeSpriteLinks],
  );
  const shown = useMemo(
    () => selectStageAvatars(participants, summaries, enabledAgentIds),
    [enabledAgentIds, participants, summaries],
  );
  useEffect(() => {
    onShownChange?.(
      shown.map(({ participant, kind }) => ({ ownerId: participant.owner.ownerId, name: participant.name, kind })),
    );
  }, [onShownChange, shown]);
  useEffect(() => {
    if (!onShownChange) return;
    return () => onShownChange([]);
  }, [onShownChange]);
  const configQueries = useQueries({
    queries: shown.map(({ participant }) => ({
      queryKey: avatarModelKeys.detail(participant.owner),
      queryFn: () => fetchAvatarModel(participant.owner),
      staleTime: 5 * 60_000,
    })),
  });

  // One director per chat, created only once an avatar shows (it may start downloading the classifier
  // model); it subscribes to its own feeds.
  const showsAvatars = shown.length > 0;
  const [director, setDirector] = useState<AvatarDirector | null>(null);
  useEffect(() => {
    if (!showsAvatars) return;
    const created = createAvatarDirector({ chatId, mode, reducedMotion });
    setDirector(created);
    return () => {
      created.dispose();
      setDirector(null);
    };
  }, [chatId, mode, reducedMotion, showsAvatars]);
  useEffect(() => {
    director?.setParticipants(participants);
  }, [director, participants]);
  // Read the way ChatArea decides to auto-play a Roleplay reply: the avatar then waits for the voice.
  const { data: ttsConfig } = useTTSConfig();
  const voiceAutoplay =
    !!ttsConfig?.enabled && (mode === "roleplay" ? !!ttsConfig.autoplayRP : !!ttsConfig.autoplayGame);
  useEffect(() => {
    director?.setVoiceAutoplay(voiceAutoplay);
  }, [director, voiceAutoplay]);

  const onScreen = useOnScreen(stageRef, shown.length > 0);
  const covered = useChatCovered(stageRef, shown.length > 0);

  // Mounted renderers, keyed by owner id. The loop reads this map; slots add and remove themselves.
  const slotsRef = useRef(new Map<string, StageSlot>());
  const [slotsVersion, setSlotsVersion] = useState(0);
  const setSlot = useCallback((ownerId: string, slot: StageSlot | null) => {
    if (slot) slotsRef.current.set(ownerId, slot);
    else slotsRef.current.delete(ownerId);
    setSlotsVersion((version) => version + 1);
  }, []);

  // Who is lit: whoever last spoke here, or before that the last speaker in the messages. Only mounted avatars count,
  // so one that cannot load never leaves the stage empty.
  const personaIds = useMemo(
    () => new Set(participants.filter(isUserPersona).map(({ owner }) => owner.ownerId)),
    [participants],
  );
  const [spoke, setSpoke] = useState<{ chatId: string; ownerId: string } | null>(null);
  const isMounted = (ownerId: string) => slotsRef.current.has(ownerId);
  const fades = shown.length > 1 && speakerFade.othersOpacity < 1;
  const litOwnerId = !fades
    ? null
    : spoke?.chatId === chatId && isMounted(spoke.ownerId)
      ? spoke.ownerId
      : (lastStageSpeaker(messages ?? [], participants, personaIds, isMounted) ??
        shown.find(({ participant }) => isMounted(participant.owner.ownerId))?.participant.owner.ownerId ??
        null);
  // Avatars that share the stage one at a time each get the size and spot of a lone avatar, and Arrange moves the
  // visible one for all of them; dimmed avatars are all lit up and moved one by one.
  const oneAtATime = fades && speakerFade.othersOpacity === 0;
  const opacityOf = (ownerId: string) =>
    (editing && !oneAtATime) || litOwnerId === null || ownerId === litOwnerId ? 1 : speakerFade.othersOpacity;
  const moveEveryAvatar = (_key: string, placement: SpritePlacement) => {
    for (const { participant } of shown) onPlacementChange?.(avatarPlacementKey(participant.owner.ownerId), placement);
  };
  const layoutCount = oneAtATime ? 1 : shown.length;
  const opacityOfRef = useRef(opacityOf);
  opacityOfRef.current = opacityOf;
  const fadeMs = speakerFade.seconds * 1000;

  const paused = effectsPaused || !onScreen || covered;
  useEffect(() => {
    const slots = slotsRef.current;
    for (const slot of slots.values()) slot.renderer.setPaused(paused || !director);
    if (paused || !director || slots.size === 0) return;
    let frameRequest = 0;
    const loopStarted = performance.now();
    // One loop, one clock per avatar: the speaking avatar draws at the talking rate, the others at the idle rate.
    const clocks = new Map<string, AvatarDrawClock>();
    let underLoad = false;
    let speaker: string | null = null;
    const lastVisible = new Map<string, number>();
    const tick = (now: number) => {
      frameRequest = requestAnimationFrame(tick);
      let drew = false;
      const modelWriting = isOnDeviceModelWriting(useChatStore.getState());
      if (modelWriting) {
        for (const [ownerId, clock] of clocks) {
          const isTalking = () => director.frame(ownerId, now).state === "talking";
          noticeAvatarTalking(clock, now, { phone, underLoad }, isTalking);
        }
      }
      for (const [ownerId, slot] of slots) {
        let clock = clocks.get(ownerId);
        if (!clock) clocks.set(ownerId, (clock = { lastDrawMs: loopStarted, talking: false, costMs: 0 }));
        if (!avatarDrawDue(clock, now, { phone, underLoad, modelWriting })) continue;
        const started = performance.now();
        const dtMs = Math.min(now - clock.lastDrawMs, AVATAR_RENDER_BUDGET.maxFrameGapMs);
        clock.lastDrawMs = now;
        const frame = applyAvatarFeatures(director.frame(ownerId, now), slot.features, reducedMotion);
        clock.talking = frame.state === "talking";
        // A fully faded avatar still listens for its next line but is not drawn.
        if (opacityOfRef.current(ownerId) > 0) lastVisible.set(ownerId, now);
        if (now - (lastVisible.get(ownerId) ?? loopStarted) > fadeMs + 100) continue;
        slot.renderer.update(frame, dtMs);
        recordAvatarDrawCost(clock, performance.now() - started);
        drew = true;
      }
      if (drew) underLoad = avatarsUnderLoad(clocks.values(), phone);
      const talkingIds = [...clocks].filter(([, clock]) => clock.talking).map(([ownerId]) => ownerId);
      const next = nextStageSpeaker(speaker, talkingIds, personaIds);
      if (next !== null && next !== speaker) setSpoke({ chatId, ownerId: next });
      speaker = next;
    };
    frameRequest = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameRequest);
  }, [chatId, director, fadeMs, paused, personaIds, phone, reducedMotion, slotsVersion]);

  if (shown.length === 0) return null;

  return (
    <div
      ref={stageRef}
      data-avatar-stage
      data-avatar-paused={paused ? "true" : undefined}
      className={`pointer-events-none absolute inset-0 overflow-hidden ${editing ? "z-[35]" : "z-[5]"}`}
    >
      {shown.map((avatar, position) => {
        const sprites = spritesByOwner.get(ownerKey(avatar.participant.owner));
        const ownerId = avatar.participant.owner.ownerId;
        const ownerSettings = characterVisualSettings?.[ownerId];
        const ownerSide = ownerSettings?.spritePosition ?? side;
        const key = avatarPlacementKey(ownerId);
        const placement = clampSpritePlacement(
          placements?.[key] ??
            placements?.[`${ownerId}:full-body`] ??
            placements?.[ownerId] ??
            getDefaultSpritePlacement(oneAtATime ? 0 : avatar.index, layoutCount, ownerSide),
        );
        return (
          <AvatarSlot
            key={`${ownerId}:${avatar.kind}`}
            avatar={avatar}
            savedConfig={configQueries[position]?.data}
            wardrobePick={wardrobeMeshPicks.get(ownerId) ?? null}
            spriteSetup={spriteSetupFor(sprites)}
            sprites={isAvatar3dKind(avatar.kind) ? undefined : (sprites ?? null)}
            placementKey={key}
            placement={placement}
            count={layoutCount}
            opacity={opacityOf(ownerId)}
            fadeSeconds={speakerFade.seconds}
            scale={(ownerSettings?.fullBodySpriteScale ?? scale) * scaleMultiplier}
            framing={framings?.[ownerId] ?? "portrait"}
            editing={editing && opacityOf(ownerId) > 0}
            phone={phone}
            reducedMotion={reducedMotion}
            stageRef={stageRef}
            label={t("avatars.stage.avatarLabel", { name: avatar.participant.name })}
            dragLabel={t("ui.chat.charactersprite.dragToMove")}
            releaseLabel={t("ui.chat.charactersprite.releaseToSave")}
            moveHelp={t("avatars.stage.moveHelp")}
            onSlot={setSlot}
            onPlacementChange={oneAtATime ? moveEveryAvatar : onPlacementChange}
          />
        );
      })}
    </div>
  );
}

/** Sizes follow the full-body sprite's, so swapping the sprite for an avatar keeps the scene's scale. */
function avatarSizeClass(count: number) {
  if (count >= 3) {
    return "h-[calc(54vh*var(--avatar-scale))] max-w-[calc(58vw*var(--avatar-scale))] md:h-[calc(50vh*var(--avatar-scale))] md:max-w-[calc(28vw*var(--avatar-scale))]";
  }
  if (count === 2) {
    return "h-[calc(60vh*var(--avatar-scale))] max-w-[calc(64vw*var(--avatar-scale))] md:h-[calc(56vh*var(--avatar-scale))] md:max-w-[calc(34vw*var(--avatar-scale))]";
  }
  return "h-[calc(64vh*var(--avatar-scale))] max-w-[calc(86vw*var(--avatar-scale))] md:h-[calc(62vh*var(--avatar-scale))] md:max-w-[calc(44vw*var(--avatar-scale))]";
}

function AvatarSlot({
  avatar,
  savedConfig,
  wardrobePick,
  spriteSetup,
  sprites,
  placementKey,
  placement,
  count,
  opacity,
  fadeSeconds,
  scale,
  framing,
  editing,
  phone,
  reducedMotion,
  stageRef,
  label,
  dragLabel,
  releaseLabel,
  moveHelp,
  onSlot,
  onPlacementChange,
}: {
  avatar: StageAvatar;
  /** The owner's avatar.json: undefined while loading, null when it has none. */
  savedConfig: AvatarConfig | null | undefined;
  /** Active Wardrobe Form/Outfit pick for this owner in the current chat. */
  wardrobePick: WardrobePick | null;
  /** The PNGTuber setup the owner's expression sprites make, used while none is saved. */
  spriteSetup: PngtuberAvatarData | null;
  /** The owner's sprites for a 2D avatar (null while loading); a mesh avatar falls back to them. Undefined for VRM. */
  sprites: SpriteInfo[] | null | undefined;
  placementKey: string;
  placement: SpritePlacement;
  count: number;
  opacity: number;
  fadeSeconds: number;
  scale: number;
  framing: AvatarFraming;
  editing: boolean;
  phone: boolean;
  reducedMotion: boolean;
  stageRef: RefObject<HTMLDivElement | null>;
  label: string;
  dragLabel: string;
  releaseLabel: string;
  moveHelp: string;
  onSlot: (ownerId: string, slot: StageSlot | null) => void;
  onPlacementChange?: (placementKey: string, placement: SpritePlacement) => void;
}) {
  const { owner } = avatar.participant;
  const { ownerType, ownerId } = owner;
  const config = useMemo(() => {
    if (savedConfig === undefined) return null;
    const shownConfig = withSpriteAvatar({ ownerType, ownerId }, savedConfig, spriteSetup);
    return shownConfig?.enabled ? resolveMeshAvatarConfigForWardrobe(shownConfig, wardrobePick) : null;
  }, [ownerId, ownerType, savedConfig, spriteSetup, wardrobePick]);
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const resolveImage = useMemo(() => {
    if (!config || sprites === null) return null;
    return (ref: AvatarImageRef) => resolveAvatarImage(owner, config, sprites, ref);
  }, [config, owner, sprites]);
  const imagesKey = sprites ? sprites.map((sprite) => sprite.url).join("|") : "";
  const kind: AvatarKind | null = config ? avatar.kind : null;
  const { renderer } = useAvatarRenderer({
    canvas,
    owner,
    config,
    kind,
    resolveImage,
    imagesKey,
    reducedMotion: reducedMotion || config?.features.idleMotion === false,
    phone,
  });
  const features = config?.features;
  // Before the slot joins the stage's loop, so the first frame is already framed.
  useEffect(() => {
    renderer?.setFraming?.(framing);
  }, [framing, renderer]);
  useEffect(() => {
    if (!renderer || !features) return;
    onSlot(owner.ownerId, { renderer, features });
    return () => onSlot(owner.ownerId, null);
  }, [features, onSlot, owner.ownerId, renderer]);

  const {
    placement: current,
    dragging,
    onPointerDown,
    nudgePlacement,
  } = useSpritePlacementDrag({
    placement,
    placementKey,
    editing,
    stageRef,
    onPlacementChange,
  });

  const style = useMemo<CSSProperties>(
    () =>
      ({
        left: `${current.x}%`,
        top: `${current.y}%`,
        zIndex: dragging ? 40 : 10 + avatar.index,
        touchAction: editing ? "none" : "auto",
        opacity,
        transition: `opacity ${fadeSeconds}s ease-in-out`,
        "--avatar-scale": Math.max(SPRITE_DISPLAY_SCALE_MIN, Math.min(SPRITE_DISPLAY_SCALE_MAX, scale)),
      }) as CSSProperties,
    [avatar.index, current.x, current.y, dragging, editing, fadeSeconds, opacity, scale],
  );

  return (
    <div
      data-avatar-owner={owner.ownerId}
      data-avatar-kind={avatar.kind}
      data-game-skip-bg-nav={editing ? "true" : undefined}
      className={`absolute -translate-x-1/2 -translate-y-full select-none ${editing ? "pointer-events-auto cursor-grab active:cursor-grabbing" : "pointer-events-none"}`}
      style={style}
      onPointerDown={onPointerDown}
    >
      {editing && (
        <div className="pointer-events-none absolute left-1/2 top-0 z-[2] -translate-x-1/2 -translate-y-[calc(100%+0.35rem)] whitespace-nowrap rounded-full border border-[var(--marinara-chat-chrome-button-border)] bg-[var(--marinara-chat-chrome-button-bg)] px-2 py-1 text-[0.5625rem] font-semibold uppercase tracking-wide text-[var(--marinara-chat-chrome-button-text-hover)] shadow-md">
          {dragging ? releaseLabel : dragLabel}
        </div>
      )}
      <canvas
        ref={setCanvas}
        role="img"
        aria-hidden={opacity === 0 || undefined}
        aria-label={label}
        tabIndex={editing ? 0 : undefined}
        title={editing ? moveHelp : undefined}
        aria-keyshortcuts={editing ? "ArrowUp ArrowDown ArrowLeft ArrowRight" : undefined}
        onKeyDown={(event) => {
          if (!editing) return;
          const step = event.shiftKey ? 5 : 1;
          const directions: Record<string, SpritePlacement> = {
            ArrowLeft: { x: -step, y: 0 },
            ArrowRight: { x: step, y: 0 },
            ArrowUp: { x: 0, y: -step },
            ArrowDown: { x: 0, y: step },
          };
          const delta = directions[event.key];
          if (!delta) return;
          event.preventDefault();
          event.stopPropagation();
          nudgePlacement(delta);
        }}
        className={`${avatarSizeClass(count)} block aspect-[3/4] ${editing ? "outline-dashed outline-1 outline-[var(--marinara-chat-chrome-button-border)]" : ""}`}
      />
    </div>
  );
}
