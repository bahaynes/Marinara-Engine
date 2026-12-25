#!/usr/bin/env node
// ──────────────────────────────────────────────
// Marinara Engine MCP Server (stdio JSON-RPC 2.0)
// Gives agy / Claude Code an explicit tool list for Marinara's mari-db APIs
// (/api/professor-mari/workspace/db/action and /api/professor-mari/workspace/db/command), plus safe
// idle checks and deploys (scripts/marinara-deploy.py). Erin's instance is read-only unless
// MARINARA_WIFE_WRITES=1 (scripts/mari-mcp-guard.mjs).
// ──────────────────────────────────────────────

import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connectionPatchProblem, dryUnlessApplied, guardInstanceCall, holdsSecret } from "./mari-mcp-guard.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DEPLOY_SCRIPT = join(SCRIPTS_DIR, "marinara-deploy.py");
const DEPLOY_LOG = join(homedir(), ".cache", "marinara-deploy.log");

// The privileged workspace routes answer loopback only, and a request from the host arrives through the
// Docker gateway. So each call runs inside the container, where `mari` itself runs, with the container's
// own server URL and admin secret.
const REQUEST_JS = `
let input = "";
process.stdin.on("data", (c) => (input += c)).on("end", async () => {
  const { method, path, body } = JSON.parse(input);
  const headers = { "x-marinara-csrf": "1", "X-Admin-Secret": process.env.ADMIN_SECRET || "" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch((process.env.MARI_SERVER_URL || "http://127.0.0.1:7860") + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  process.stdout.write(JSON.stringify({ status: res.status, text: await res.text() }));
});`;

// Sessions run as bah, who has no Docker access; bah-nixos's root helper runs mari's two workspace routes for them.
const HELPER = "/run/current-system/sw/bin/marinara-ops";
const WORKSPACE_ROUTE = /^\/api\/professor-mari\/workspace\/db\/(action|command)$/u;

function needsHelper() {
  try {
    accessSync("/var/run/docker.sock", constants.W_OK);
    return false;
  } catch {
    return existsSync(HELPER);
  }
}

function run(command, args, { input, timeoutMs = 120_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], timeout: timeoutMs });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", rejectPromise);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

async function postInContainer(instanceName, path, body) {
  return requestInContainer(instanceName, "POST", path, body);
}

/** Any method; `body` undefined sends no body (GET, DELETE). */
async function requestInContainer(instanceName, method, path, body, timeoutMs) {
  const container = instanceName === "marinara-wife" ? "marinara-wife" : "marinara";
  const helper = needsHelper();
  const endpoint = WORKSPACE_ROUTE.exec(path)?.[1];
  if (helper && !endpoint)
    throw new Error(`${method} ${path} needs Docker access: marinara-ops only runs mari, not other Engine routes.`);
  const { code, stdout, stderr } = helper
    ? await run("/run/wrappers/bin/sudo", ["-n", HELPER, "workspace", container], {
        input: JSON.stringify({ endpoint, body }),
        timeoutMs,
      })
    : await run(
        "docker",
        [
          "exec",
          "-i",
          "-e",
          "NODE_TLS_REJECT_UNAUTHORIZED=0",
          "-e",
          "NODE_NO_WARNINGS=1",
          container,
          "node",
          "-e",
          REQUEST_JS,
        ],
        { input: JSON.stringify({ method, path, body }), timeoutMs },
      );
  if (code !== 0)
    throw new Error(
      `${helper ? "marinara-ops" : "docker exec"} ${container} failed: ${(stderr || stdout).trim().slice(-500)}`,
    );
  const { status, text } = JSON.parse(stdout);
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // keep text
  }
  if (status >= 400) {
    const msg = (parsed && typeof parsed === "object" && (parsed.message || parsed.error)) || text;
    throw new Error(`Marinara API error (${status}): ${msg}`);
  }
  return parsed;
}

async function callAction(instanceName, payload) {
  return postInContainer(instanceName, "/api/professor-mari/workspace/db/action", {
    ...dryUnlessApplied(payload),
    sessionId: `mcp:${instanceName || "marinara"}`,
  });
}

async function callCommand(instanceName, argv) {
  const command = ["mari", ...argv].map((part) => (/\s/u.test(part) ? JSON.stringify(part) : part)).join(" ");
  return postInContainer(instanceName, "/api/professor-mari/workspace/db/command", {
    argv,
    command,
    cwd: "/app",
    sessionId: `mcp:${instanceName || "marinara"}`,
  });
}

/** Starts a deploy in the background (a build takes minutes); marinara_deploy_status reads its log. */
function startDeploy(ref) {
  const log = openSync(DEPLOY_LOG, "w");
  const child = spawn("python3", ["-I", DEPLOY_SCRIPT, "deploy", ...(ref ? [String(ref)] : [])], {
    detached: true,
    stdio: ["ignore", log, log],
  });
  child.unref();
  closeSync(log);
  return `Deploy started (pid ${child.pid}). It builds, waits for both instances to be idle, then recreates marinara. Check marinara_deploy_status.`;
}

const INSTANCE_PROP = {
  type: "string",
  enum: ["marinara", "marinara-wife"],
  description:
    'Target Marinara instance. Default is "marinara" (Ben / story.bahaynes.com). Only use "marinara-wife" when explicitly asked for Erin/wife.',
};

const APPLY_PROP = {
  type: "boolean",
  description: "Set true to apply and save a mutation. Omit or set false for a safe dry-run preview.",
};

const REASON_PROP = {
  type: "string",
  description: "Audit reason describing why this mutation is being made.",
};

const TOOLS = [
  {
    name: "mari_chats",
    description:
      "Inspect, search, diagnose, or check prompt caching on Marinara chats. Use action='list' to find chats, 'get' for chat metadata, 'messages' (with last, afterPost, limit, offset) to read turns, 'search' to search message text, 'diagnose' for full chat diagnostics, 'cacheReport' or 'cacheCompare' for prompt-cache analysis, and 'updateMessage' to edit a message.",
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        action: {
          type: "string",
          enum: ["list", "get", "messages", "search", "diagnose", "cacheReport", "cacheCompare", "updateMessage"],
        },
        chatId: { type: "string", description: "Target chat ID." },
        id: { type: "string", description: "Message ID (for updateMessage) or chat ID." },
        query: { type: "string", description: "Search query for list or search." },
        last: { type: "integer", minimum: 1, maximum: 200, description: "Read the last N messages." },
        afterPost: { type: "integer", minimum: 0, description: "Read messages after post #N (1-indexed)." },
        limit: { type: "integer", minimum: 1 },
        offset: { type: "integer", minimum: 0 },
        tail: { type: "boolean" },
        field: { type: "string" },
        data: { type: "object" },
        patch: { type: "object" },
        apply: APPLY_PROP,
        reason: REASON_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "mari_characters",
    description:
      "Read, search, create, update, or delete Marinara character cards, onboarding flows, ruleset sheets, and character folders. Oversized fields in 'get' list their paths in truncation notes; pass field='<path>' to read a specific field in full.",
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        action: {
          type: "string",
          enum: [
            "list",
            "get",
            "search",
            "create",
            "update",
            "delete",
            "onboarding.get",
            "onboarding.update",
            "rulesetSheet.get",
            "rulesetSheet.update",
            "folder.list",
            "moveToFolder",
          ],
        },
        characterId: { type: "string", description: "Character ID." },
        id: { type: "string", description: "Alias for characterId." },
        query: { type: "string" },
        folderId: { type: "string" },
        rulesetId: { type: "string" },
        field: { type: "string", description: 'Dotted path to read in full, e.g. "data.extensions.backstory".' },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1 },
        data: {
          type: "object",
          description:
            "Character fields for create/update: name, description, personality, scenario, firstMes, mesExample, creatorNotes, backstory, appearance, systemPrompt, postHistoryInstructions, tags, summary, comment, alternateGreetings.",
        },
        patch: { type: "object", description: "Partial character fields to update." },
        apply: APPLY_PROP,
        reason: REASON_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "mari_personas",
    description: "List, get, search, create, update, or delete user personas and their ruleset sheets.",
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        action: {
          type: "string",
          enum: ["list", "get", "search", "create", "update", "delete", "rulesetSheet.get", "rulesetSheet.update"],
        },
        personaId: { type: "string", description: "Persona ID." },
        id: { type: "string", description: "Alias for personaId." },
        query: { type: "string" },
        rulesetId: { type: "string" },
        field: { type: "string" },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1 },
        data: {
          type: "object",
          description: "Persona fields: name, description, personality, backstory, appearance, aboutMe.",
        },
        patch: { type: "object" },
        apply: APPLY_PROP,
        reason: REASON_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "mari_lorebooks",
    description:
      "Inspect and manage lorebooks and lorebook entries: list, get, entries (paginated), getEntry, getEntries, batch, search, testScan, create, update, addEntry, updateEntry, deleteEntry, linkCharacter, unlinkCharacter, delete.",
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        action: {
          type: "string",
          enum: [
            "list",
            "get",
            "entries",
            "getEntry",
            "getEntries",
            "batch",
            "search",
            "testScan",
            "create",
            "update",
            "addEntry",
            "updateEntry",
            "deleteEntry",
            "linkCharacter",
            "unlinkCharacter",
            "delete",
            "folder.list",
            "folder.create",
            "libraryFolder.list",
            "libraryFolder.create",
          ],
        },
        lorebookId: { type: "string" },
        entryId: { type: "string" },
        characterId: { type: "string" },
        chatId: { type: "string" },
        id: { type: "string" },
        query: { type: "string" },
        folderId: { type: "string" },
        folderName: { type: "string" },
        parentFolderId: { type: "string" },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1 },
        field: { type: "string" },
        data: {
          type: "object",
          description:
            "Lorebook or entry fields. Entry fields: name, content, description, keys, secondaryKeys, tag, constant, selective, selectiveLogic, matchWholeWords, caseSensitive, useRegex, position, depth, order, role, group, decisionStatement, decisionMode, sticky, cooldown.",
        },
        patch: { type: "object" },
        apply: APPLY_PROP,
        reason: REASON_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "mari_presets",
    description: "Inspect and edit prompt presets, prompt sections, section groups, and choice blocks.",
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        action: {
          type: "string",
          enum: [
            "list",
            "get",
            "search",
            "create",
            "update",
            "sections",
            "getSection",
            "addSection",
            "updateSection",
            "deleteSection",
            "groups",
            "getGroup",
            "addGroup",
            "updateGroup",
            "deleteGroup",
            "choiceBlocks",
            "getChoiceBlock",
            "addChoiceBlock",
            "updateChoiceBlock",
            "deleteChoiceBlock",
          ],
        },
        presetId: { type: "string" },
        id: { type: "string", description: "Section, group, choice block, or preset ID." },
        query: { type: "string" },
        field: { type: "string" },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1 },
        data: { type: "object" },
        patch: { type: "object" },
        apply: APPLY_PROP,
        reason: REASON_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "mari_agents",
    description:
      "List, inspect, search, view recent runs (`runs`), create, or update Marinara capability/feature agents.",
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        action: {
          type: "string",
          enum: ["list", "get", "search", "runs", "create", "update"],
        },
        agentId: { type: "string" },
        chatId: { type: "string" },
        id: { type: "string" },
        query: { type: "string" },
        limit: { type: "integer", minimum: 1 },
        data: { type: "object" },
        patch: { type: "object" },
        apply: APPLY_PROP,
        reason: REASON_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "mari_themes_and_ui",
    description: "Manage custom CSS themes, Home-screen widgets, and Personal Extension drafts.",
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        action: {
          type: "string",
          enum: [
            "theme.list",
            "theme.active",
            "theme.get",
            "theme.create",
            "theme.update",
            "theme.setActive",
            "home_widget.list",
            "home_widget.get",
            "home_widget.create",
            "home_widget.update",
            "home_widget.delete",
            "personal_extension.list",
            "personal_extension.get",
            "personal_extension.search",
            "personal_extension.create",
            "personal_extension.update",
          ],
        },
        id: { type: "string" },
        widgetId: { type: "string" },
        extensionId: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        css: { type: "string" },
        js: { type: "string" },
        serverJs: { type: "string" },
        runtime: { type: "string", enum: ["client", "server"] },
        capabilities: {
          type: "array",
          items: { type: "string", enum: ["read_active_characters", "read_active_persona"] },
        },
        activate: { type: "boolean" },
        data: { type: "object" },
        patch: { type: "object" },
        apply: APPLY_PROP,
        reason: REASON_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "mari_handbooks",
    description:
      'Read Professor Mari built-in authoring handbooks (skill.list, skill.get with id such as "builtin-characters", "builtin-lorebook", "builtin-presets", "builtin-onboarding", "builtin-themes", "builtin-extensions", "builtin-home-widgets", "builtin-repair", "builtin-cache-check") and manage Mari memories (instruction.*).',
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        action: {
          type: "string",
          enum: [
            "skill.list",
            "skill.get",
            "instruction.list",
            "instruction.get",
            "instruction.remember",
            "instruction.update",
            "instruction.forget",
          ],
        },
        id: { type: "string", description: 'Handbook ID (e.g. "builtin-lorebook") or instruction ID.' },
        name: { type: "string" },
        description: { type: "string" },
        data: { type: "object" },
        patch: { type: "object" },
        apply: APPLY_PROP,
        reason: REASON_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "mari_db",
    description:
      "Run low-level Marinara file-backed database queries and mutations: status, tables, schema, validate, list, get, select (with safe JS --where expression like \"row.name.includes('Tora')\"), patch, insert, delete, rollback.",
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        action: {
          type: "string",
          enum: [
            "status",
            "tables",
            "schema",
            "validate",
            "list",
            "get",
            "select",
            "patch",
            "insert",
            "delete",
            "rollback",
          ],
        },
        table: {
          type: "string",
          description:
            "Table name (e.g. chats, characters, lorebooks, lorebook_entries, api_connections, app_settings).",
        },
        id: { type: "string", description: "Row ID." },
        where: { type: "string", description: "JS filter expression over `row`, e.g. \"row.chatId === 'abc'\"." },
        limit: { type: "integer", minimum: 1 },
        offset: { type: "integer", minimum: 0 },
        json: { type: "object", description: "Row data/patch object for insert or patch." },
        journalPath: { type: "string", description: "Journal path for rollback." },
        apply: APPLY_PROP,
        reason: REASON_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "mari_cli",
    description:
      'Execute any `mari` CLI subcommand directly (e.g. ["code", "health"], ["images", "--help"], ["wiki", "search", " Genshin"], ["themes", "list"]).',
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        argv: {
          type: "array",
          items: { type: "string" },
          description: 'Arguments after `mari`, e.g. ["code", "health"].',
        },
      },
      required: ["argv"],
    },
  },
  {
    name: "mari_connections",
    description:
      "Read and edit API connections and connection accounts without ever seeing keys (the server masks them; this tool reports only whether a key exists). Actions: list (summary of every connection), get (one connection, masked), accounts (masked account list with linked-model counts), models (a connection's model catalog ids), folders, update (a connection: name, baseUrl, model, comfyuiWorkflow, imagePromptInstructions, videoPromptInstructions, embeddingModel, embeddingBaseUrl, embeddingConnectionId: the connection whose key, address and embedding model this one embeds with, or null to embed with its own), embeddingDefault (no id: read the app-wide default embedding connection; id: set it, which re-indexes Long-term memory), testEmbedding (embed one fixed test sentence through a connection's embedding setup; reports success, dimensions, latency, model and endpoint), updateAccount (an account: name, baseUrl; an account's address is copied to its linked models of the same provider), pin (set the starred shortlist shown at the top of the model picker), createFolder, renameFolder, moveToFolder. Address changes are refused on anything that holds or borrows a key, a management token or a header secret, since moving it would send that secret to the new host: change those in Settings > Connections. Dry-runs by default.",
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        action: {
          type: "string",
          enum: [
            "list",
            "get",
            "accounts",
            "models",
            "folders",
            "update",
            "updateAccount",
            "embeddingDefault",
            "testEmbedding",
            "pin",
            "createFolder",
            "renameFolder",
            "moveToFolder",
          ],
        },
        id: {
          type: "string",
          description:
            "Connection id (get, models, update, pin, moveToFolder), account id (updateAccount) or folder id (renameFolder).",
        },
        models: {
          type: "array",
          items: { type: "string" },
          description:
            "pin: the exact shortlist of model ids to star in this connection's picker; others are unstarred.",
        },
        folderId: { type: ["string", "null"], description: "moveToFolder: target folder id, or null for no folder." },
        name: { type: "string", description: "createFolder / renameFolder: the folder name." },
        patch: { type: "object", description: "Fields to change (update, updateAccount)." },
        apply: APPLY_PROP,
        reason: REASON_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "mari_embeddings",
    description:
      "Re-embed stored vectors after the embedding source changes (Long-term memory chunks, Advanced memory records and lorebook entries do not all catch up on their own). action=status counts rows per embedding space; action=rebuild re-embeds, per chat and lorebook, only what was embedded before: chats that already have memory chunks (POST /api/chats/:id/memories/refresh), chats that already have Advanced memory records (POST /api/chats/:id/advanced-memory/reindex, waits for it) and lorebooks whose entries already had vectors (POST /api/lorebooks/:id/vectorize with the default embedding connection). These calls only embed saved text; none summarises or runs a chat model. Chats generating right now are skipped. Dry-runs by default with an estimated token count.",
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        action: { type: "string", enum: ["status", "rebuild"] },
        only: {
          type: "string",
          enum: ["memories", "advancedMemory", "lorebooks"],
          description: "rebuild: limit to one store.",
        },
        apply: APPLY_PROP,
        reason: REASON_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "mari_packages",
    description:
      "List installed capability packages (id, name, version, kind), install one from the instance's catalog, or uninstall one by id. Install dry-runs by default: it shows the catalog version and artifact hash it would install; with apply=true it installs that exact build (server packages then need a restart: marinara_idle, then marinara_deploy). Uninstall dry-runs by default: it shows the installed entry. With apply=true it deactivates the package, removes it, drops it from every chat's active agents and deletes its agent configs; packages with server or client code need a container restart (marinara_idle, then marinara_deploy) to unload fully.",
    inputSchema: {
      type: "object",
      properties: {
        instance: INSTANCE_PROP,
        action: { type: "string", enum: ["list", "install", "uninstall"] },
        id: { type: "string", description: "Package id, e.g. foreshadow-vault (install and uninstall)." },
        apply: APPLY_PROP,
        reason: REASON_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "marinara_idle",
    description:
      "Whether restarting a Marinara container now would cut off a generation on either instance or the local model. Check this before anything that restarts a container.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "marinara_deploy",
    description:
      "Deploy a committed, tested custom-mods commit to Ben's marinara instance (never Erin's): builds from a clean worktree, waits until nothing is generating, keeps a rollback image, and rolls back if the health check fails. Runs in the background; follow it with marinara_deploy_status. The commit must have passed the pre-push checks (push it first). Never run docker compose yourself.",
    inputSchema: {
      type: "object",
      properties: { ref: { type: "string", description: 'Commit or branch to deploy. Default "custom-mods".' } },
    },
  },
  {
    name: "marinara_deploy_status",
    description:
      "The log of the latest marinara_deploy run; its last line says DEPLOYED, NOT DEPLOYED or ROLLED BACK when it has finished.",
    inputSchema: { type: "object", properties: {} },
  },
];

/** mari_connections. The server masks every key in these responses; this adds only a yes/no `hasSecret`. */
async function connectionsTool(instance, { action, id, patch, apply, reason, models, folderId, name }) {
  const list = (path) => requestInContainer(instance, "GET", path).then((rows) => (Array.isArray(rows) ? rows : []));
  const accounts = new Map((await list("/api/connection-accounts")).map((account) => [account.id, account]));
  const summary = (row) => ({
    id: row.id,
    name: row.name,
    provider: row.provider,
    baseUrl: row.baseUrl,
    model: row.model,
    accountId: row.accountId ?? null,
    hasSecret: holdsSecret(row, accounts.get(row.accountId) ?? null),
  });
  if (action === "list") return (await list("/api/connections")).map(summary);
  if (action === "accounts") return [...accounts.values()];
  if (action === "folders") return list("/api/connection-folders");
  if (action === "embeddingDefault") {
    const settingPath = "/api/app-settings/default-embedding-connection";
    const current = await requestInContainer(instance, "GET", settingPath);
    if (!id) return current;
    const target = (await list("/api/connections")).find((conn) => conn.id === id);
    if (!target) throw new Error(`No connection ${id} on ${instance || "marinara"}`);
    const plan = { before: current?.connectionId ?? null, after: id, name: target.name };
    if (apply !== true) return { mode: "dry-run", ...plan };
    // The server checks the connection has an embedding source and re-indexes Long-term memory.
    const saved = await requestInContainer(instance, "PUT", settingPath, { connectionId: id });
    return { mode: "applied", reason: reason ?? null, ...plan, saved };
  }
  const preview = (plan) => (apply === true ? null : { mode: "dry-run", ...plan });
  if (action === "createFolder") {
    if (!name) throw new Error("createFolder needs a name");
    return preview({ create: name }) ?? requestInContainer(instance, "POST", "/api/connection-folders", { name });
  }
  if (!id) throw new Error(`${action} needs an id`);
  const connPath = `/api/connections/${encodeURIComponent(id)}`;
  if (action === "get") return requestInContainer(instance, "GET", connPath);
  if (action === "testEmbedding") return requestInContainer(instance, "POST", `${connPath}/test-embedding`);
  if (action === "models") {
    const catalog = await requestInContainer(instance, "GET", `${connPath}/models`);
    const rows = Array.isArray(catalog) ? catalog : (catalog?.models ?? catalog?.data ?? []);
    return rows.map((row) => (typeof row === "string" ? row : row.id));
  }
  if (action === "renameFolder") {
    if (!name) throw new Error("renameFolder needs a name");
    return (
      preview({ folder: id, rename: name }) ??
      requestInContainer(instance, "PATCH", `/api/connection-folders/${encodeURIComponent(id)}`, { name })
    );
  }
  if (action === "moveToFolder") {
    if (folderId === undefined) throw new Error("moveToFolder needs folderId (or null)");
    return (
      preview({ connection: id, folderId }) ??
      requestInContainer(instance, "POST", "/api/connection-folders/move-connection", { connectionId: id, folderId })
    );
  }
  if (action === "pin") {
    if (!Array.isArray(models)) throw new Error("pin needs models: the full shortlist");
    const current = await requestInContainer(instance, "GET", connPath);
    const pinned =
      typeof current.pinnedModels === "string" ? JSON.parse(current.pinnedModels) : (current.pinnedModels ?? []);
    const plan = {
      connection: id,
      star: models.filter((m) => !pinned.includes(m)),
      unstar: pinned.filter((m) => !models.includes(m)),
    };
    if (apply !== true) return { mode: "dry-run", ...plan };
    for (const model of plan.star)
      await requestInContainer(instance, "POST", `${connPath}/pinned-models`, { model, pinned: true });
    for (const model of plan.unstar)
      await requestInContainer(instance, "POST", `${connPath}/pinned-models`, { model, pinned: false });
    return { mode: "applied", ...plan };
  }

  const isAccount = action === "updateAccount";
  if (!isAccount && action !== "update") throw new Error(`Unknown mari_connections action: ${action}`);
  const row = isAccount
    ? accounts.get(id)
    : await requestInContainer(instance, "GET", `/api/connections/${encodeURIComponent(id)}`);
  if (!row) throw new Error(`No ${isAccount ? "account" : "connection"} ${id} on ${instance || "marinara"}`);
  const problem = connectionPatchProblem(
    isAccount ? "account" : "connection",
    patch,
    row,
    isAccount ? null : (accounts.get(row.accountId) ?? null),
  );
  if (problem) throw new Error(`Refused: ${problem}`);
  if (!isAccount && patch.embeddingConnectionId) {
    if (patch.embeddingConnectionId === id) throw new Error("Refused: a connection cannot borrow its own embeddings");
    const lender = await requestInContainer(
      instance,
      "GET",
      `/api/connections/${encodeURIComponent(patch.embeddingConnectionId)}`,
    ).catch(() => null);
    if (!lender?.id) throw new Error(`Refused: no connection ${patch.embeddingConnectionId} to embed with`);
  }
  const changes = Object.fromEntries(
    Object.keys(patch).map((field) => [field, { before: row[field], after: patch[field] }]),
  );
  // An account's address is copied onto its linked models of the same provider.
  const alsoMoves =
    isAccount && "baseUrl" in patch
      ? (await list("/api/connections"))
          .filter((conn) => conn.accountId === id && conn.provider === row.provider)
          .map((conn) => conn.name)
      : undefined;
  if (apply !== true) return { mode: "dry-run", id, changes, alsoMoves };
  const path = `/api/${isAccount ? "connection-accounts" : "connections"}/${encodeURIComponent(id)}`;
  await requestInContainer(instance, "PATCH", path, patch);
  const after = isAccount
    ? (await list("/api/connection-accounts")).find((account) => account.id === id)
    : await requestInContainer(instance, "GET", path);
  const mismatched = Object.keys(patch).filter(
    (field) => JSON.stringify(after?.[field]) !== JSON.stringify(patch[field]),
  );
  return {
    mode: "applied",
    id,
    reason: reason ?? null,
    changes,
    alsoMoves,
    readBack: mismatched.length ? { mismatched } : "verified",
  };
}

/** mari_embeddings: which stored vectors exist, and re-embedding them through the server's own rebuild routes. */
async function embeddingsTool(instance, { action, only, apply, reason }) {
  const select = async (table, where) => {
    const res = await callCommand(instance, [
      "db",
      "select",
      table,
      ...(where ? ["--where", where] : []),
      "--limit",
      "1000000",
    ]);
    return Array.isArray(res?.output) ? res.output : [];
  };
  const tokens = (rows) => Math.round(rows.reduce((n, row) => n + String(row.content ?? "").length, 0) / 4);
  const want = (store) => !only || only === store;
  const chunks = want("memories") ? await select("memory_chunks", "!row.sourceChatId") : [];
  const records = want("advancedMemory") ? await select("advanced_memory_records") : [];
  const entries = want("lorebooks") ? await select("lorebook_entries", "row.embeddingSpaceId") : [];
  const spaces = (rows) =>
    rows.reduce((acc, row) => {
      const key = String(row.embeddingSpaceId ?? "none").slice(0, 40);
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {});
  const byKey = (rows, key) => [...new Set(rows.map((row) => row[key]).filter(Boolean))];
  const plan = {
    memories: {
      chats: byKey(chunks, "chatId").length,
      rows: chunks.length,
      estTokens: tokens(chunks),
      spaces: spaces(chunks),
    },
    advancedMemory: {
      chats: byKey(records, "chatId").length,
      rows: records.length,
      estTokens: tokens(records),
      spaces: spaces(records),
    },
    lorebooks: {
      lorebooks: byKey(entries, "lorebookId").length,
      rows: entries.length,
      estTokens: tokens(entries),
      spaces: spaces(entries),
    },
  };
  if (action === "status") return plan;
  if (action !== "rebuild") throw new Error(`Unknown mari_embeddings action: ${action}`);
  const { connectionId } = await requestInContainer(instance, "GET", "/api/app-settings/default-embedding-connection");
  if (want("lorebooks") && entries.length && !connectionId)
    throw new Error("No default embedding connection to vectorize lorebooks with");
  if (apply !== true) return { mode: "dry-run", embeddingConnectionId: connectionId ?? null, ...plan };

  const busy = async (chatId) => {
    const status = await requestInContainer(
      instance,
      "GET",
      `/api/generate/status/${encodeURIComponent(chatId)}`,
    ).catch(() => null);
    return status?.active === true;
  };
  const results = { memories: [], advancedMemory: [], lorebooks: [], skippedBusy: [] };
  const attempt = async (list, label, call) => {
    try {
      list.push({ id: label, ok: true, result: await call() });
    } catch (error) {
      list.push({ id: label, ok: false, error: String(error?.message ?? error).slice(0, 300) });
    }
  };
  for (const chatId of byKey(chunks, "chatId")) {
    if (await busy(chatId)) {
      results.skippedBusy.push(chatId);
      continue;
    }
    await attempt(results.memories, chatId, () =>
      requestInContainer(instance, "POST", `/api/chats/${encodeURIComponent(chatId)}/memories/refresh`, {}, 900_000),
    );
  }
  for (const chatId of byKey(records, "chatId")) {
    if (await busy(chatId)) {
      results.skippedBusy.push(chatId);
      continue;
    }
    await attempt(results.advancedMemory, chatId, async () => {
      const path = `/api/chats/${encodeURIComponent(chatId)}/advanced-memory`;
      await requestInContainer(instance, "POST", `${path}/reindex`, {});
      // The route answers once the reindex starts; wait for it so chats run one at a time.
      for (let i = 0; i < 600; i++) {
        const state = await requestInContainer(instance, "GET", path);
        const status = state?.job?.status;
        if (status !== "running" && status !== "queued") return { status, error: state?.job?.error ?? null };
        await new Promise((resolveWait) => setTimeout(resolveWait, 2000));
      }
      return { status: "still running after 20 min" };
    });
  }
  for (const lorebookId of byKey(entries, "lorebookId")) {
    await attempt(results.lorebooks, lorebookId, () =>
      requestInContainer(
        instance,
        "POST",
        `/api/lorebooks/${encodeURIComponent(lorebookId)}/vectorize`,
        { connectionId, onlyMissing: false },
        900_000,
      ),
    );
  }
  // A lorebook with vectors switched off answers 409; its old vectors are unused leftovers, not a failure.
  const vectorsOff = (row) => !row.ok && /\(409\).*Enable Lorebook vectors/.test(row.error);
  const failed = (list) => list.filter((row) => !row.ok && !vectorsOff(row));
  return {
    mode: "applied",
    reason: reason ?? null,
    estimate: plan,
    done: {
      memories: results.memories.length - failed(results.memories).length,
      advancedMemory: results.advancedMemory.length - failed(results.advancedMemory).length,
      lorebooks: results.lorebooks.length - failed(results.lorebooks).length,
    },
    failed: [...failed(results.memories), ...failed(results.advancedMemory), ...failed(results.lorebooks)],
    skippedBusy: results.skippedBusy,
    skippedVectorsOff: results.lorebooks.filter(vectorsOff).map((row) => row.id),
    advancedMemoryEnded: results.advancedMemory.map((row) => row.result?.status ?? null),
  };
}

function stripInstance(args) {
  const { instance, ...rest } = args || {};
  return { instance, rest };
}

async function dispatchTool(name, rawArgs) {
  const { instance, rest } = stripInstance(guardInstanceCall(name, rawArgs ?? {}));

  switch (name) {
    case "marinara_idle": {
      const { code, stdout, stderr } = await run("python3", ["-I", DEPLOY_SCRIPT, "idle"], { timeoutMs: 300_000 });
      if (code !== 0) throw new Error(`idle check failed: ${(stderr || stdout).trim().slice(-500)}`);
      return JSON.parse(stdout);
    }
    case "marinara_deploy":
      return startDeploy(rest.ref);
    case "marinara_deploy_status":
      return existsSync(DEPLOY_LOG)
        ? readFileSync(DEPLOY_LOG, "utf8").split("\n").slice(-30).join("\n")
        : "No deploy has run yet.";
    case "mari_chats": {
      const { action, ...params } = rest;
      return callAction(instance, { ...params, action: `chat.${action}` });
    }
    case "mari_characters": {
      const { action, ...params } = rest;
      if (action === "delete") {
        const targetId = params.characterId || params.id;
        if (!targetId) throw new Error("characterId or id is required for delete");
        const argv = ["characters", "delete", String(targetId)];
        if (params.apply) argv.push("--apply");
        if (params.reason) argv.push("--reason", String(params.reason));
        return callCommand(instance, argv);
      }
      return callAction(instance, { ...params, action: `character.${action}` });
    }
    case "mari_personas": {
      const { action, ...params } = rest;
      if (action === "delete") {
        const targetId = params.personaId || params.id;
        if (!targetId) throw new Error("personaId or id is required for delete");
        const argv = ["personas", "delete", String(targetId)];
        if (params.apply) argv.push("--apply");
        if (params.reason) argv.push("--reason", String(params.reason));
        return callCommand(instance, argv);
      }
      return callAction(instance, { ...params, action: `persona.${action}` });
    }
    case "mari_lorebooks": {
      const { action, ...params } = rest;
      if (action === "delete") {
        const targetId = params.lorebookId || params.id;
        if (!targetId) throw new Error("lorebookId or id is required for delete");
        const argv = ["lorebooks", "delete", String(targetId)];
        if (params.apply) argv.push("--apply");
        if (params.reason) argv.push("--reason", String(params.reason));
        return callCommand(instance, argv);
      }
      return callAction(instance, { ...params, action: `lorebook.${action}` });
    }
    case "mari_presets": {
      const { action, ...params } = rest;
      return callAction(instance, { ...params, action: `preset.${action}` });
    }
    case "mari_agents": {
      const { action, ...params } = rest;
      return callAction(instance, { ...params, action: `agent.${action}` });
    }
    case "mari_themes_and_ui": {
      const { action, ...params } = rest;
      return callAction(instance, { ...params, action });
    }
    case "mari_handbooks": {
      const { action, ...params } = rest;
      return callAction(instance, { ...params, action });
    }
    case "mari_db": {
      const { action, table, id, where, limit, offset, json, journalPath, apply, reason } = rest;
      const argv = ["db", String(action)];
      if (action === "schema" || action === "list") {
        if (!table) throw new Error(`table is required for db ${action}`);
        argv.push(String(table));
      } else if (action === "validate") {
        if (table) argv.push("--table", String(table));
      } else if (action === "get" || action === "delete") {
        if (!table || !id) throw new Error(`table and id are required for db ${action}`);
        argv.push(String(table), String(id));
      } else if (action === "select") {
        if (!table) throw new Error("table is required for db select");
        argv.push(String(table));
        if (where) argv.push("--where", String(where));
      } else if (action === "patch") {
        if (!table || !id || !json) throw new Error("table, id, and json are required for db patch");
        argv.push(String(table), String(id), "--json", JSON.stringify(json));
      } else if (action === "insert") {
        if (!table || !json) throw new Error("table and json are required for db insert");
        argv.push(String(table), "--json", JSON.stringify(json));
      } else if (action === "rollback") {
        if (!journalPath) throw new Error("journalPath is required for db rollback");
        argv.push(String(journalPath));
      }
      if (limit !== undefined) argv.push("--limit", String(limit));
      if (offset !== undefined) argv.push("--offset", String(offset));
      if (apply) argv.push("--apply");
      if (reason) argv.push("--reason", String(reason));
      return callCommand(instance, argv);
    }
    case "mari_packages": {
      const installed = await requestInContainer(instance, "GET", "/api/capability-packages/installed");
      const list = Array.isArray(installed) ? installed : (installed?.packages ?? []);
      // Full manifests run to ~250k chars; the summary is what a caller needs to pick an id.
      if (rest.action === "list")
        return list.map((pkg) => ({
          id: pkg?.id ?? pkg?.manifest?.id,
          name: pkg?.manifest?.name,
          version: pkg?.version ?? pkg?.manifest?.version,
          kind: pkg?.manifest?.kind,
        }));
      const id = String(rest.id ?? "").trim();
      if (rest.action === "install") {
        if (!id) throw new Error("install needs an id");
        // The catalog entry carries the version and artifact hash the install route checks the download against.
        const catalog = await requestInContainer(instance, "GET", "/api/capability-packages/catalog");
        const packages = Array.isArray(catalog) ? catalog : (catalog?.packages ?? []);
        const pick = packages.find((pkg) => (pkg?.id ?? pkg?.manifest?.id) === id);
        if (!pick) throw new Error(`Package ${id} is not in ${instance || "marinara"}'s catalog`);
        const expectedVersion = pick.version ?? pick.manifest?.version;
        const expectedArtifactSha256 = pick.artifact?.sha256 ?? pick.artifactSha256;
        const current = list.find((pkg) => pkg?.id === id || pkg?.manifest?.id === id);
        const plan = { id, expectedVersion, expectedArtifactSha256, installedVersion: current?.version ?? null };
        if (rest.apply !== true) return { mode: "dry-run", wouldInstall: plan };
        const result = await requestInContainer(
          instance,
          "POST",
          `/api/capability-packages/${encodeURIComponent(id)}/install`,
          {
            expectedVersion,
            expectedArtifactSha256,
          },
        );
        return { mode: "applied", installed: plan, reason: rest.reason ?? null, status: result?.status ?? null };
      }
      if (rest.action !== "uninstall") throw new Error(`Unknown mari_packages action: ${rest.action}`);
      if (!id) throw new Error("uninstall needs an id");
      const entry = list.find((pkg) => pkg?.id === id || pkg?.manifest?.id === id);
      if (!entry) throw new Error(`Package ${id} is not installed on ${instance || "marinara"}`);
      if (rest.apply !== true) return { mode: "dry-run", wouldUninstall: entry };
      const result = await requestInContainer(instance, "DELETE", `/api/capability-packages/${encodeURIComponent(id)}`);
      return { mode: "applied", uninstalled: id, reason: rest.reason ?? null, ...result };
    }
    case "mari_connections":
      return connectionsTool(instance, rest);
    case "mari_embeddings":
      return embeddingsTool(instance, rest);
    case "mari_cli": {
      const argv = Array.isArray(rest.argv) ? rest.argv.map(String) : [];
      if (argv.length === 0) throw new Error("argv must be a non-empty array");
      return callCommand(instance, argv);
    }
    default:
      throw new Error(`Unknown Marinara MCP tool: ${name}`);
  }
}

// ── Stdio JSON-RPC 2.0 Framing (supports both newline-delimited JSON and Content-Length headers) ──

let useContentLengthFraming = false;

function sendMessage(msg) {
  const json = JSON.stringify(msg);
  if (useContentLengthFraming) {
    process.stdout.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  // Notifications have no id
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "marinara", version: "1.0.0" },
          instructions:
            "Marinara Engine MCP Server (Professor Mari workspace tools). Default instance is 'marinara' (Ben / story.bahaynes.com). 'marinara-wife' (Erin) is read-only unless Ben enabled writes. Mutations dry-run by default; pass apply=true and a reason to persist changes. Restart or deploy only through marinara_idle / marinara_deploy, never docker directly.",
        },
      });
      return;
    }

    if (method === "ping") {
      sendMessage({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};
      try {
        const result = await dispatchTool(toolName, toolArgs);
        const isErr = result && typeof result === "object" && result.ok === false;
        const formatted = typeof result === "string" ? result : JSON.stringify(result, null, 2);
        sendMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: formatted }],
            isError: Boolean(isErr),
          },
        });
      } catch (toolErr) {
        sendMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: toolErr instanceof Error ? toolErr.message : String(toolErr),
              },
            ],
            isError: true,
          },
        });
      }
      return;
    }

    sendMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    sendMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

let inputBuffer = Buffer.alloc(0);

process.stdin.on("data", (chunk) => {
  inputBuffer = Buffer.concat([inputBuffer, chunk]);

  while (inputBuffer.length > 0) {
    // Check for Content-Length header framing
    const headerCheck = inputBuffer.subarray(0, Math.min(inputBuffer.length, 32)).toString("utf8");
    if (/^Content-Length:/iu.test(headerCheck)) {
      useContentLengthFraming = true;
      const headerEnd = inputBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const headerText = inputBuffer.subarray(0, headerEnd).toString("utf8");
      const match = /Content-Length:\s*(\d+)/iu.exec(headerText);
      if (!match) {
        inputBuffer = inputBuffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      if (inputBuffer.length < bodyStart + length) break;
      const bodyText = inputBuffer.subarray(bodyStart, bodyStart + length).toString("utf8");
      inputBuffer = inputBuffer.subarray(bodyStart + length);
      try {
        void handleRpcMessage(JSON.parse(bodyText));
      } catch {
        // ignore malformed JSON
      }
      continue;
    }

    // Newline-delimited JSON framing
    const nlIndex = inputBuffer.indexOf(0x0a);
    if (nlIndex === -1) break;
    const line = inputBuffer.subarray(0, nlIndex).toString("utf8").trim();
    inputBuffer = inputBuffer.subarray(nlIndex + 1);
    if (!line) continue;
    try {
      void handleRpcMessage(JSON.parse(line));
    } catch {
      // ignore malformed line
    }
  }
});
