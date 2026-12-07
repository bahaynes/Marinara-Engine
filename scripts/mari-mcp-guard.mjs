// Fork-only: what the marinara MCP may do to Erin's instance. Reads only, unless the MCP was registered with
// MARINARA_WIFE_WRITES=1 (Ben sets that when Erin wants a change). Enforced here, not in a tool description.

const WIFE = "marinara-wife";
const READ_DB_ACTIONS = new Set(["status", "tables", "schema", "validate", "list", "get", "select"]);

/**
 * Returns the arguments to send, or throws when the call could write to marinara-wife. Structured app_data
 * calls are forced to a dry run (`apply: false`), because creates save when `apply` is left out.
 */
export function guardInstanceCall(toolName, args, env = process.env) {
  if (args?.instance !== WIFE || env.MARINARA_WIFE_WRITES === "1") return args;
  const refuse = (what) => {
    throw new Error(
      `Blocked on marinara-wife (${what}): Erin's instance is read-only to agents unless Ben confirms she wants the change.`,
    );
  };
  if (toolName === "mari_cli") refuse("raw mari commands");
  if (toolName === "mari_db" && !READ_DB_ACTIONS.has(String(args.action))) refuse(`db ${args.action}`);
  if (args.apply === true) refuse("saving changes");
  return { ...args, apply: false };
}

/**
 * Structured app_data actions save creates when `apply` is missing, so the MCP's "dry-run by default"
 * needs an explicit `apply: false` on the wire.
 */
export function dryUnlessApplied(payload) {
  return { ...payload, apply: payload?.apply === true };
}

const CONNECTION_FIELDS = new Set([
  "name",
  "baseUrl",
  "model",
  "comfyuiWorkflow",
  "imagePromptInstructions",
  "videoPromptInstructions",
  "embeddingModel",
  "embeddingBaseUrl",
  "embeddingConnectionId",
]);
const ACCOUNT_FIELDS = new Set(["name", "baseUrl"]);
const ADDRESS_FIELDS = new Set(["baseUrl", "embeddingBaseUrl"]);
const MASK = "••••";

/** Whether a masked connection or account row holds, borrows or inherits any secret (key, token, header secret). */
export function holdsSecret(row, account = null) {
  if (!row) return false;
  if (row.credentialsFromConnectionId || row.hasApiKey || row.hasManagementToken) return true;
  if (account && (account.hasApiKey || account.hasManagementToken)) return true;
  return JSON.stringify(row).includes(MASK);
}

/**
 * Why the marinara MCP refuses a connection or account patch, or null when it may go through. Secrets are
 * never writable here, and an address change on anything holding a secret would send that secret to the new host.
 */
export function connectionPatchProblem(kind, patch, row, account = null) {
  const allowed = kind === "account" ? ACCOUNT_FIELDS : CONNECTION_FIELDS;
  if (!patch || typeof patch !== "object" || Object.keys(patch).length === 0) return "patch is empty";
  const refused = Object.keys(patch).filter((field) => !allowed.has(field));
  if (refused.length) return `not editable here: ${refused.join(", ")} (allowed: ${[...allowed].join(", ")})`;
  const movesAddress = Object.keys(patch).some((field) => ADDRESS_FIELDS.has(field) && patch[field] !== row?.[field]);
  if (movesAddress && holdsSecret(row, account))
    return "this holds a key or secret, and moving its address would send it to the new host; change it in Settings > Connections";
  // Embedding with its own key (no borrowed embedding connection) sends that key to its embedding address. When
  // that address is set and differs from the row's own, starting to do so is a move too.
  const ownEmbeddingUrl = "embeddingBaseUrl" in patch ? patch.embeddingBaseUrl : row?.embeddingBaseUrl;
  const usesOwnKeyAfter = !("embeddingConnectionId" in patch
    ? patch.embeddingConnectionId
    : row?.embeddingConnectionId);
  const usedOwnKeyBefore = !row?.embeddingConnectionId;
  if (
    usesOwnKeyAfter &&
    !usedOwnKeyBefore &&
    ownEmbeddingUrl &&
    ownEmbeddingUrl !== row?.baseUrl &&
    holdsSecret(row, account)
  )
    return "this holds a key, and embedding with it would send the key to its separate embedding address; change it in Settings > Connections";
  return null;
}
