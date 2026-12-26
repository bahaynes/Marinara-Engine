// custom-mods: Professor Mari can search the public web and read a page.
import assert from "node:assert/strict";
import { inferToolPresentation } from "../../../packages/client/src/components/chat/mari/mari-tool-presentation.js";
import { isLookStep } from "../../../packages/client/src/lib/mari-work-timeline.js";
import {
  isReadOnlyWorkspaceCommand,
  workspaceCommandValidationIssue,
} from "../../../packages/server/src/services/professor-mari/workspace-agent.service.js";

for (const [name, args] of [
  ["web_search", { query: "minotaur folklore" }],
  ["web_fetch", { url: "https://example.com/" }],
] as const) {
  const call = { id: name, name, arguments: args };
  assert.equal(isReadOnlyWorkspaceCommand(call), true, `${name} never waits for approval`);
  assert.equal(workspaceCommandValidationIssue(call), null);
  assert.ok(workspaceCommandValidationIssue({ ...call, arguments: {} }), `${name} needs its argument`);
  const step = inferToolPresentation({ id: name, name, status: "error", input: args, detail: null, output: null });
  assert.equal(step.eyebrow, "Web");
  assert.equal(isLookStep(step.title), true, `a failed ${name} does not fail the run`);
}
