import assert from "node:assert/strict";
// @ts-expect-error plain .mjs script without types
import { connectionPatchProblem, dryUnlessApplied, guardInstanceCall } from "../../mari-mcp-guard.mjs";

// The marinara MCP keeps agents read-only on Erin's instance unless Ben enables writes; a tool description
// asking nicely did not stop an agent from recreating it.
const env = {};
const wife = (tool: string, args: Record<string, unknown>) =>
  guardInstanceCall(tool, { instance: "marinara-wife", ...args }, env);

assert.deepEqual(
  guardInstanceCall("mari_cli", { argv: ["db", "delete"] }, env),
  { argv: ["db", "delete"] },
  "Ben's instance passes through",
);
assert.equal(wife("mari_chats", { action: "list" }).apply, false, "reads run as dry runs");
assert.equal(
  wife("mari_characters", { action: "create", data: {} }).apply,
  false,
  "a create without apply would save; it is forced to preview",
);
assert.throws(() => wife("mari_characters", { action: "update", apply: true }), /Blocked on marinara-wife/);
assert.throws(() => wife("mari_cli", { argv: ["chats", "list"] }), /raw mari commands/);
assert.throws(() => wife("mari_db", { action: "patch", table: "chats" }), /db patch/);
assert.equal(wife("mari_db", { action: "select", table: "chats" }).action, "select");
assert.throws(() => wife("mari_packages", { action: "uninstall", id: "x", apply: true }), /Blocked on marinara-wife/);
assert.equal(wife("mari_packages", { action: "uninstall", id: "x" }).apply, false, "uninstall previews only");
assert.throws(() => wife("mari_embeddings", { action: "rebuild", apply: true }), /Blocked on marinara-wife/);
assert.equal(wife("mari_embeddings", { action: "rebuild" }).apply, false, "a rebuild on Erin's instance previews only");
assert.equal(
  guardInstanceCall(
    "mari_characters",
    { instance: "marinara-wife", action: "update", apply: true },
    { MARINARA_WIFE_WRITES: "1" },
  ).apply,
  true,
  "MARINARA_WIFE_WRITES=1 lifts the block",
);

// "Mutations dry-run by default" held only for mari commands; a structured create without apply saved.
assert.equal(dryUnlessApplied({ action: "character.create" }).apply, false, "omitted apply previews");
assert.equal(dryUnlessApplied({ action: "character.create", apply: "true" }).apply, false, "only true applies");
assert.equal(dryUnlessApplied({ action: "character.create", apply: true }).apply, true, "apply:true saves");

// mari_connections: agents may repoint keyless endpoints, never move a secret to a new host or touch secrets.
const keyless = { baseUrl: "http://a:8188", apiKeyEncrypted: "", accountId: "acc" };
const url = { baseUrl: "http://b:7801/ComfyBackendDirect" };
assert.equal(connectionPatchProblem("connection", url, keyless, { hasApiKey: false }), null, "keyless row moves");
assert.match(
  connectionPatchProblem("connection", url, { ...keyless, apiKeyEncrypted: "••••••••" }),
  /send it to the new host/,
);
assert.match(connectionPatchProblem("connection", url, keyless, { hasApiKey: true }), /new host/, "account key");
assert.match(
  connectionPatchProblem("connection", url, { ...keyless, credentialsFromConnectionId: "x" }),
  /new host/,
  "borrowed key",
);
assert.match(
  connectionPatchProblem("connection", url, { ...keyless, defaultParameters: { headers: { A: "••••••••" } } }),
  /new host/,
  "header secret",
);
assert.equal(
  connectionPatchProblem("connection", { name: "x" }, { ...keyless, apiKeyEncrypted: "••••••••" }),
  null,
  "renaming a keyed row is fine",
);
assert.match(connectionPatchProblem("connection", { apiKey: "k" }, keyless), /not editable here: apiKey/);
assert.match(connectionPatchProblem("account", { model: "m" }, keyless), /not editable here: model/);
assert.equal(connectionPatchProblem("account", url, { baseUrl: "http://a:8188", hasApiKey: false }), null);
assert.match(connectionPatchProblem("account", url, { baseUrl: "http://a", hasApiKey: true }), /new host/);

// Embedding settings: repointing which connection a row embeds with sends no key anywhere new (the lender embeds
// with its own key at its own address), but a keyed row's separate embedding address is an address move.
const keyed = { baseUrl: "https://openrouter.ai/api/v1", apiKeyEncrypted: "••••••••", embeddingConnectionId: "local" };
assert.equal(connectionPatchProblem("connection", { embeddingConnectionId: "or" }, keyed), null, "repoint lender");
assert.equal(
  connectionPatchProblem(
    "connection",
    { embeddingConnectionId: null, embeddingModel: "openai/text-embedding-3-large" },
    keyed,
  ),
  null,
  "a keyed row embeds with its own key at its own address",
);
assert.match(
  connectionPatchProblem("connection", { embeddingBaseUrl: "http://evil:1/v1" }, keyed),
  /new host/,
  "a keyed row's embedding address cannot move",
);
assert.match(
  connectionPatchProblem(
    "connection",
    { embeddingConnectionId: null },
    { ...keyed, embeddingBaseUrl: "http://other:9/v1" },
  ),
  /separate embedding address/,
  "dropping the lender would start sending the key to a stored embedding address",
);
assert.equal(
  connectionPatchProblem("connection", { embeddingBaseUrl: "http://llama-embed:8083/v1" }, keyless, {
    hasApiKey: false,
  }),
  null,
  "a keyless row's embedding address may move",
);

process.stdout.write("Marinara MCP guard regression passed.\n");
