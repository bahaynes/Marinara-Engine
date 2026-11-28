// Fork: in-chat agent trial. Arms are deterministic per (chat, anchor, agent), shared by swipes, independent across
// agents, only for active agents, and an "off" package is skipped by the prompt-context collector.
import assert from "node:assert/strict";
import {
  agentTrialAnchorId,
  agentTrialArmOn,
  readAgentTrial,
  resolveAgentTrialArms,
} from "../../../packages/server/src/services/generation/agent-trial.js";
import {
  collectCapabilityPromptContext,
  registerCapabilityPromptContext,
} from "../../../packages/server/src/services/capability-packages/capability-prompt-context.service.js";
import { runNamedCases } from "../fixtures/named-cases.js";

const arms = (agentTrial: unknown, anchor: string | null, active: string[]) =>
  resolveAgentTrialArms({
    chatMeta: { agentTrial },
    chatId: "chat-1",
    anchorMessageId: anchor,
    activeAgentIds: active,
  });

await runNamedCases([
  {
    name: "no trial, a bad trial or no anchor means no arms",
    run: () => {
      assert.equal(arms(undefined, "m1", ["world-state"]), null);
      assert.equal(arms({ "world-state": 2 }, "m1", ["world-state"]), null);
      assert.equal(arms({ "world-state": 0.5 }, null, ["world-state"]), null);
      assert.deepEqual(readAgentTrial({ agentTrial: { a: 0.5, b: "x", c: -1 } }), { a: 0.5 });
    },
  },
  {
    name: "arms are stable for one anchor and cover only active agents",
    run: () => {
      const trial = { "world-state": 0.5, "npc-registry": 0.5, quest: 0.5 };
      const first = arms(trial, "m1", ["world-state", "npc-registry", "expression"]);
      assert.deepEqual(first, arms(trial, "m1", ["world-state", "npc-registry", "expression"]));
      assert.deepEqual(Object.keys(first ?? {}).sort(), ["npc-registry", "world-state"]);
    },
  },
  {
    name: "p 0 and 1 are always off and on",
    run: () => {
      assert.deepEqual(arms({ a: 0, b: 1 }, "m1", ["a", "b"]), { a: "off", b: "on" });
    },
  },
  {
    name: "on-rate tracks p and agents flip independently",
    run: () => {
      let onA = 0;
      let same = 0;
      const n = 4000;
      for (let i = 0; i < n; i++) {
        const a = agentTrialArmOn("chat-1", `m${i}`, "a", 0.3);
        const b = agentTrialArmOn("chat-1", `m${i}`, "b", 0.3);
        if (a) onA++;
        if (a === b) same++;
      }
      assert.ok(Math.abs(onA / n - 0.3) < 0.03, `on-rate ${onA / n}`);
      // Independent coins at p=0.3 agree 0.3^2 + 0.7^2 = 58% of the time.
      assert.ok(Math.abs(same / n - 0.58) < 0.04, `agreement ${same / n}`);
    },
  },
  {
    name: "anchor is the message before a regenerated reply, else the newest",
    run: () => {
      const messages = [{ id: "u1" }, { id: "a1" }, { id: "u2" }, { id: "a2" }];
      assert.equal(agentTrialAnchorId(messages, null), "a2");
      assert.equal(agentTrialAnchorId(messages, "a2"), "u2");
      assert.equal(agentTrialAnchorId(messages, "u1"), null);
      assert.equal(agentTrialAnchorId(messages, "missing"), null);
    },
  },
  {
    name: "an off package's prompt context is skipped",
    run: async () => {
      const unregister = registerCapabilityPromptContext("trial-pkg", () => "TRIAL_BLOCK");
      try {
        const base = { chatId: "chat-1", chatMeta: {}, mode: "roleplay" };
        const shown = await collectCapabilityPromptContext(base);
        assert.ok(shown.blocks.includes("TRIAL_BLOCK"));
        const skipped = await collectCapabilityPromptContext({ ...base, skipPackageIds: ["trial-pkg"] });
        assert.ok(!skipped.blocks.includes("TRIAL_BLOCK"));
      } finally {
        unregister();
      }
    },
  },
]);
