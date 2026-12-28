import type { AvatarParticipant } from "../contract";
import { attributeReplyParagraphs } from "../director/reply-text";

/** Who spoke last in the messages, among the owners `canShow` accepts: the avatar to light up before anyone speaks. */
export function lastStageSpeaker(
  messages: readonly { role: string; characterId?: string | null; content: string }[],
  participants: readonly AvatarParticipant[],
  personaIds: ReadonlySet<string>,
  canShow: (ownerId: string) => boolean,
): string | null {
  const cast = participants
    .filter(({ owner }) => !personaIds.has(owner.ownerId))
    .map(({ owner, name }) => ({ ownerId: owner.ownerId, name }));
  const persona = [...personaIds].find(canShow) ?? null;
  for (let index = messages.length - 1; index >= 0; index--) {
    const { role, characterId, content } = messages[index]!;
    if (role === "user" && persona) return persona;
    if (role !== "assistant") continue;
    const known = cast.some(({ ownerId }) => ownerId === characterId) ? characterId! : null;
    const speaker = attributeReplyParagraphs(content, cast, known, null).findLast(
      ({ ownerId }) => ownerId !== null && canShow(ownerId),
    );
    if (speaker) return speaker.ownerId;
  }
  return null;
}
