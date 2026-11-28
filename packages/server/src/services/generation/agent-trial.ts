// Fork: in-chat agent trial. Chat metadata `agentTrial` maps an agent type (or capability package id, which
// matches its agent type) to the probability that its output reaches this reply's prompt. The agent still runs
// and its state and UI still update; only the narrator's view is randomised. The arms are saved on the reply as
// `extra.agentTrial`, so a posterior over player fixes can score each agent (plan: continuity-ledger spec §3).

export type AgentTrialArms = Record<string, "on" | "off">;

/** The trial's per-agent probabilities, or null when the chat runs no trial. Values outside 0..1 are dropped. */
export function readAgentTrial(chatMeta: Record<string, unknown>): Record<string, number> | null {
  const raw = chatMeta.agentTrial;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  for (const [key, p] of Object.entries(raw)) {
    if (typeof p === "number" && p >= 0 && p <= 1) out[key] = p;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Deterministic arm: FNV-1a over chat, anchor and agent key, then murmur3's fmix32. Without the finaliser, keys that
 * differ only in their last characters land on nearly the same high bits and the agents flip together.
 * Anchored on the message before the reply, so swipes of one reply share their arms.
 */
export function agentTrialArmOn(chatId: string, anchorMessageId: string, agentKey: string, p: number): boolean {
  let h = 2166136261;
  for (const ch of `${chatId}:${anchorMessageId}:${agentKey}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 2 ** 32 < p;
}

/** Arms for the trial agents that are active in this chat; null when there is no trial or no anchor. */
export function resolveAgentTrialArms(args: {
  chatMeta: Record<string, unknown>;
  chatId: string;
  anchorMessageId: string | null | undefined;
  activeAgentIds: readonly string[];
}): AgentTrialArms | null {
  const trial = readAgentTrial(args.chatMeta);
  if (!trial || !args.anchorMessageId) return null;
  const arms: AgentTrialArms = {};
  for (const key of args.activeAgentIds) {
    const p = trial[key];
    if (p === undefined) continue;
    arms[key] = agentTrialArmOn(args.chatId, args.anchorMessageId, key, p) ? "on" : "off";
  }
  return Object.keys(arms).length ? arms : null;
}

/** The message a reply answers: the one before the regenerated/continued target, else the newest message. */
export function agentTrialAnchorId(
  messages: ReadonlyArray<{ id: string }>,
  targetMessageId: string | null | undefined,
): string | null {
  if (!targetMessageId) return messages.at(-1)?.id ?? null;
  const i = messages.findIndex((m) => m.id === targetMessageId);
  return i > 0 ? messages[i - 1]!.id : null;
}
