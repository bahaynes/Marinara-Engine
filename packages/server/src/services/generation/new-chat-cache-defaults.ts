import { DEFAULT_ADVANCED_MEMORY_SETTINGS, type AdvancedMemorySettings } from "@marinara-engine/shared";

/**
 * Fork: the prompt-cache settings a new chat starts with, so they need no remembering. They are written when the chat
 * is created instead of being schema defaults, because a chat with nothing saved would otherwise switch modes on its
 * next turn, and Advanced Memory's first pass over a long history blocks that turn. Conversation mode has no Advanced
 * Memory, and scene chats and imports are left alone. The regression runner sets MARINARA_UPSTREAM_CHAT_DEFAULTS, so
 * upstream's tests get the new chats they were written for; a test of these defaults deletes it first.
 */
export function newChatCacheDefaults(mode: string): Record<string, unknown> {
  if (process.env.MARINARA_UPSTREAM_CHAT_DEFAULTS === "1") return {};
  if (mode !== "roleplay" && mode !== "game") return {};
  const advancedMemory: AdvancedMemorySettings = {
    ...DEFAULT_ADVANCED_MEMORY_SETTINGS,
    knowledgeStarts: {},
    enabled: true,
  };
  return {
    advancedMemory,
    enableMemoryRecall: false,
    // Game turns build the GM prompt in the Engine, so this choice only exists for a preset-built prompt. A Game also
    // never has Individual replies, the only chats that ask who knows what.
    ...(mode === "roleplay" ? { impersonateUseChatPrompt: true, advancedMemoryFreshStart: true } : {}),
  };
}
