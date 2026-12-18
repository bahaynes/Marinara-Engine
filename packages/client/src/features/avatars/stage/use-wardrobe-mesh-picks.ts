// Custom-mods: reads each stage participant's active Wardrobe pick from the cached chat metadata.
// Works in both Roleplay and Game Mode without adding props to ChatArea, ChatRoleplaySurface, or GameSurface.
import { useMemo } from "react";
import { readChatWardrobePick, type WardrobePick } from "@marinara-engine/shared";
import { useChat } from "../../../hooks/use-chats";
import type { AvatarParticipant } from "../contract";

export function useWardrobeMeshPicks(
  chatId: string,
  participants: readonly AvatarParticipant[],
): Map<string, WardrobePick | null> {
  const { data: chat } = useChat(chatId || null);
  const metadata = chat?.metadata;
  return useMemo(() => {
    const picks = new Map<string, WardrobePick | null>();
    for (const { owner } of participants) {
      picks.set(owner.ownerId, readChatWardrobePick(metadata, owner.ownerType, owner.ownerId));
    }
    return picks;
  }, [metadata, participants]);
}
