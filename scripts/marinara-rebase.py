#!/usr/bin/env python3
"""Nightly: rebase the Marinara custom-mods fork onto upstream/staging in a scratch clone, test it, report.

Started by the marinara-rebase (01:00) and marinara-agents-rebase (05:00) systemd units in bah-nixos
(hosts/homeserver/marinara-rebase.nix), which run this file straight from the main checkout: an edit here is live
on the next run, with no NixOS rebuild. The units hold only the schedule, user and PATH; settings are below.

Mostly deterministic: git rerere replays every conflict resolution Ben has already made, code upstream moved is
placed by text, and only what is left goes to the local model. The result is published to the dev repo as the
local branch nightly/rebased; this never pushes and never moves custom-mods.

When the tests pass it deploys to Ben's instance only, through the fork's own scripts/marinara-deploy.py (the
same path and lock as manual and agent deploys): it builds marinara-engine:nightly from the scratch clone,
recreates marinara once neither instance is generating (retrying until DEPLOY_CUTOFF), skips storage-format
changes and rolls back to :nightly-prev when the new container isn't healthy. marinara-wife is never touched.

The scratch clone gets a copy of the dev repo's rr-cache, so the model's guesses are never recorded where
Ben's own rebases would replay them.

For the Engine, a reviewed local branch at nightly/prepared/<fork SHA>/<upstream SHA> can supply the
rebase for that fork. If upstream advances, only the newer upstream commits need integrating.
The normal validation and deployment gates still run.

With --repo agents it does the same for the Marinara-Agents fork (npm, fork/tools/check.sh as the gate, its own
scratch clone, state and report). It never deploys or installs: a green result is instead pushed to
origin/custom-mods (force-with-lease) so the instance's package catalog shows the update; Ben installs it with
fork/tools/install.sh or the Engine's updater. A red result pushes nothing.

Usage: marinara-rebase.py [--repo engine|agents] [--no-discord] [--force] [--no-deploy] [--no-push]
"""
import collections, concurrent.futures, datetime, difflib, fcntl, json, os, re, shlex, shutil, signal, subprocess, sys, time, urllib.error, urllib.request

# The units set none of these; export one to override it for a run.
for _key, _value in {
    "COREPACK_ENABLE_DOWNLOAD_PROMPT": "0",
    "MARINARA_REBASE_MODEL": "llama-backend/local-model",
    # The default of one worker per core runs native-export-memory out of heap next to the local model.
    "MARINARA_REGRESSION_CONCURRENCY": "8",
    "OPENCODE_CONFIG_CONTENT": json.dumps({
        "provider": {"llama-backend": {"npm": "@ai-sdk/openai-compatible", "name": "Local LLM",
                                       "options": {"baseURL": "https://llm-proxy.bahaynes.com/v1",
                                                   "apiKey": "{env:LLAMA_API_KEY}"},
                                       "models": {"local-model": {"name": "Managed local model", "tool_call": True,
                                                                     "limit": {"context": 65536, "output": 16384}}}}},
        "permission": {"external_directory": "deny", "websearch": "deny", "codesearch": "deny", "execute": "deny"}}),
}.items():
    os.environ.setdefault(_key, _value)
# The units' PATH lists a few packages; the tests also run tools such as tar. Use what Ben's own pre-push runs have.
os.environ["PATH"] = os.environ.get("PATH", "") + ":/run/current-system/sw/bin"

# Per-repo settings. "deploy" is whether a green run goes on to marinara-deploy.py.
PROFILES = {
    "engine": {"repo": "/home/bah/git/marinara-engine", "cache": "/home/bah/.cache/marinara-rebase",
               "report": "/home/bah/.claude/handoffs/marinara-nightly-rebase.md", "deploy": True, "push": False,
               "label": "Marinara", "gates": "pnpm check and regression"},
    "agents": {"repo": "/home/bah/git/marinara-agents", "cache": "/home/bah/.cache/marinara-rebase-agents",
               "report": "/home/bah/.claude/handoffs/marinara-agents-nightly-rebase.md", "deploy": False, "push": True,
               "label": "Marinara-Agents", "gates": "fork/tools/check.sh"},
}
PROFILE = PROFILES[sys.argv[sys.argv.index("--repo") + 1] if "--repo" in sys.argv else "engine"]
REPO = PROFILE["repo"]
CACHE = PROFILE["cache"]
WORK = f"{CACHE}/repo"
STATE = f"{CACHE}/last-inputs"
REPORT = PROFILE["report"]
RANGE_DIFF = f"{CACHE}/range-diff.txt"
CLAUDE_LOG = f"{CACHE}/last-claude.jsonl"
VALIDATED = f"{CACHE}/validated-trees"  # trees that passed; the dev repo's pre-push hook skips these
DEPLOYED = f"{CACHE}/deployed-tree"  # the tree this script last deployed
NIGHTLY_RR_CACHE = f"{CACHE}/nightly-rr-cache"  # green nightly resolutions; never written back to the dev repo
ROOT_DIR = "/home/bah/git/minecraftdocker"
LLM_URL = os.environ.get("MARINARA_REBASE_LLM_URL", "https://llm-proxy.bahaynes.com/v1/chat/completions")
HUNK_TIMEOUT = int(os.environ.get("MARINARA_REBASE_HUNK_TIMEOUT", "180"))
HUNK_CONTEXT_LINES = 30
OPENCODE_BIN = os.environ.get("MARINARA_REBASE_OPENCODE_BIN", "/home/bah/.opencode/bin/opencode")
OPENCODE_MODEL = os.environ["MARINARA_REBASE_MODEL"]
STOP_TIMEOUT = int(os.environ.get("MARINARA_REBASE_STOP_TIMEOUT", "1500"))
# Generated files: a conflict takes upstream's copy, then the command rebuilds it after pnpm install (None: the
# install itself does). The schema is one 3 MB line, far past the model's context (2026-12-17 replay).
GENERATED = {"pnpm-lock.yaml": None, "docs/extending/ruleset.schema.json": ["pnpm", "ruleset:schema"]}
# Agents: files the package builder writes, next to catalog/ and artifacts/. A conflict takes upstream's copy, then rebuild_packages() builds the
# package again from the merged sources, one patch version above upstream's.
PACKAGE_BUILT = re.compile(r"packages/([^/]+)/(?:client\.js|server\.mjs|manifest\.json|CHANGELOG\.md)")
PACKAGE_BUILDER = "scripts/build-feature-packages.mjs"
RULESET_BUILDER = "scripts/build-ruleset-packages.mjs"  # rebuilds every ruleset package; they have no src folder
# Syntax only (no type check), with the dev repo's own TypeScript, because the scratch clone has no node_modules
# until after the rebase. A resolved hunk once repeated the JSX closers below the conflict (2026-12-17 replay).
TS_MODULE = f"{PROFILE['repo']}/node_modules/typescript"
TS_PARSE_CHECK = (
    "const ts = require(process.argv[1]); const f = process.argv[2];"
    "const s = ts.createSourceFile(f, require('fs').readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, false,"
    " /x$/.test(f) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);"
    "const d = s.parseDiagnostics[0];"
    "if (d) { console.error((s.getLineAndCharacterOfPosition(d.start).line + 1) + ': '"
    " + ts.flattenDiagnosticMessageText(d.messageText, ' ')); process.exit(1); }"
)
# Past this many model-resolved hunks the night's upstream change is too big for the local model; leave it to a
# person. Stepping through refactors resolves some fork commits more than once (2026-12-17 replay: 25 by step 11 of 18).
MAX_HUNKS = int(os.environ.get("MARINARA_REBASE_MAX_HUNKS", "40"))
FORK_LINES_LOST_SHARE = 0.25  # a resolution may reword at most this share of the lines either side added in a hunk
# Sorted path lists that only ever gain or lose whole lines: a conflict takes both sides' lines, sorted as the
# repo's checks want (C locale); entries for files that no longer need them are pruned after install.
UNION_LISTS = {"scripts/server-node-imports.txt", "scripts/helper-copies.txt"}
# pnpm put its store inside the scratch clone, so every night downloaded gigabytes again. The dev repo's already has them.
ENV = dict(os.environ, GIT_EDITOR="true", GIT_TERMINAL_PROMPT="0", pnpm_config_store_dir=f"{PROFILES['engine']['repo']}/.pnpm-store")
# Give up waiting for both instances to go idle at this local time; the unit must end before the 04:00 reboot.
# A daytime --force run therefore never deploys.
DEPLOY_CUTOFF = os.environ.get("MARINARA_DEPLOY_CUTOFF", "03:30")
DEPLOY_RETRY_SECONDS = os.environ.get("MARINARA_DEPLOY_RETRY_SECONDS", "300")


PROMPT = """A fork commit is being replayed onto a newer upstream in this repository, and the rebase stopped on conflicts.

Fork commit:
{commit}

Unmerged status (`git status --short`):
{status}
{locations}
Resolve every conflict: keep the fork commit's intent, applied on top of upstream's current code, and keep upstream's other changes.
- Run `git show REBASE_HEAD -- <path>` for each conflicted file to see what the fork commit changed in that file.
- For files with diff3 markers (`<<<<<<< HEAD` = upstream's current code, `|||||||` = common ancestor, `>>>>>>>` = fork commit): compare `HEAD` vs `|||||||` to preserve upstream renames/refactors (such as renamed helpers or removed wrapper elements), then edit the file to replace the entire `<<<<<<<` ... `>>>>>>>` block with the clean resolved code (no conflict markers left).
- For modify/delete or rename conflicts (no markers, e.g. `DU` or `UD`): check whether upstream renamed, moved, or deleted the file. If renamed or replaced, apply the fork's intent to the new location and `git rm -- <old_path>` if it should stay deleted; if the fork's file should stay, keep or update it in place.
- Do not modify files outside the conflict, do not stage files, and do not run `git rebase --continue`.
When done, reply with one line per conflict saying what you kept."""


def git(*args, cwd=WORK, check=True):
    # Hooks off on every call: pnpm install's prepare script points core.hooksPath back at .githooks, whose pre-commit
    # check then refused the script's own commit of half-finished type fixes, unseen (2026-12-21).
    r = subprocess.run(["git", "-c", "core.hooksPath=/dev/null", *args], cwd=cwd, env=ENV, capture_output=True, text=True,
                       errors="replace")
    if check and r.returncode:
        raise RuntimeError(f"git {' '.join(args)}: {r.stderr.strip()[-800:]}")
    return r


def out(*args, cwd=WORK):
    return git(*args, cwd=cwd).stdout.strip()


def commit_files(message, paths):
    """Commits paths in the scratch clone if they changed: what is tested must be what is recorded and deployed."""
    if git("diff", "--quiet", "HEAD", "--", *sorted(paths), check=False).returncode:
        git("commit", "-q", "-m", message, "--", *sorted(paths))


def prepared_rebase(up, fork):
    if PROFILE["label"] == "Marinara":
        prefix = f"refs/heads/nightly/prepared/{fork}"
        refs = out("for-each-ref", "--sort=-committerdate", "--format=%(refname:lstrip=5) %(objectname)",
                   prefix, cwd=REPO).splitlines()
        candidates = [tuple(line.split()) for line in refs]
        for base, candidate in sorted(candidates, key=lambda entry: entry[0] != up):
            if re.fullmatch(r"[0-9a-f]{40}", base) and git(
                "merge-base", "--is-ancestor", base, up, cwd=REPO, check=False
            ).returncode == 0:
                return base, candidate
    return None, None


def check_local_backend():
    """Verify the local LLM backend container behind llm-proxy is running and healthy before invoking OpenCode."""
    if not os.access("/var/run/docker.sock", os.W_OK):  # the units have no Docker access: ask bah-nixos's root helper
        r = subprocess.run(["/run/wrappers/bin/sudo", "-n", "/run/current-system/sw/bin/marinara-ops", "idle"],
                           capture_output=True, text=True)
        try:
            problem = json.loads(r.stdout)["backend"]
        except (ValueError, KeyError):
            problem = f"marinara-ops could not check the local LLM backend: {(r.stderr or r.stdout).strip()[-200:]}"
        return not problem, problem
    backend_names = ("styletune12-backend", "mileone-backend", "llama-backend", "strata-backend")
    running = []
    for name in backend_names:
        r = subprocess.run(["docker", "inspect", "-f", "{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}", name],
                           capture_output=True, text=True)
        if r.returncode == 0:
            parts = r.stdout.strip().split()
            if parts and parts[0] == "true":
                running.append((name, parts[1] if len(parts) > 1 else "none"))
    if not running:  # a GPU lease (mesh-avatar-studio's gpu-lease.sh) stops it between jobs: wait, don't fail
        return False, f"no local LLM backend container is running (checked {', '.join(backend_names)})"
    unhealthy = [f"{n} ({h})" for n, h in running if h not in ("healthy", "none")]
    if unhealthy:
        return False, f"local LLM backend not healthy yet: {', '.join(unhealthy)}"
    return True, ""


class Outage(RuntimeError):
    """The local model could not be reached. The inputs are not recorded, so the next run tries them again."""


BACKEND_WAIT_MINUTES = int(os.environ.get("MARINARA_REBASE_BACKEND_WAIT", "30"))


def wait_idle():
    """The local backend has one slot, shared with the live instances and GPU leases. Gives way to them, up to
    BACKEND_WAIT_MINUTES."""
    deploy_script = f"{PROFILES['engine']['repo']}/scripts/marinara-deploy.py"
    if not os.path.exists(deploy_script):
        return
    for _ in range(max(1, BACKEND_WAIT_MINUTES * 2)):
        r = subprocess.run(["python3", "-I", deploy_script, "idle"], capture_output=True, text=True)
        if r.returncode != 0:
            err = (r.stderr or r.stdout).strip()[-300:]
            print(f"wait_idle: marinara-deploy.py idle exited {r.returncode}: {err}", file=sys.stderr)
            break
        if '"idle": true' in r.stdout:
            ready, msg = check_local_backend()
            if ready:
                return
            print(f"wait_idle: {msg}", file=sys.stderr)
        time.sleep(30)
    ready, msg = check_local_backend()
    if not ready:
        raise Outage(msg)


def read_if_exists(path):
    full = os.path.join(WORK, path)
    return open(full, encoding="utf-8").read() if os.path.exists(full) else None


def conflict_markers(path):
    text = read_if_exists(path)
    return re.findall(r"^(?:<<<<<<<|\|\|\|\|\|\|\||>>>>>>>) ", text, re.M) if text is not None else []


HUNK_SYSTEM = """You resolve a single git diff3 merge conflict hunk during a rebase of a fork onto a newer upstream.

Rules:
1. Compare UPSTREAM (HEAD) vs COMMON ANCESTOR (BASE): preserve EVERY upstream addition, rename, refactor, or formatting change unless the fork commit explicitly replaces it.
2. Compare FORK (REBASE_HEAD) vs COMMON ANCESTOR (BASE): apply the fork commit's intent cleanly on top of UPSTREAM (HEAD).
   When upstream split or generalised the code the fork changed (one value became several, or a shared helper with parameters), apply the fork's change only where it covers what the old code covered, not to the shared part or the new variants.
3. Never duplicate an object key, import, or array/Set entry that already exists in CONTEXT BEFORE, CONTEXT AFTER, or UPSTREAM (HEAD).
4. Output ONLY the replacement lines for the conflict block itself (do NOT repeat CONTEXT BEFORE or CONTEXT AFTER, and leave ZERO conflict markers).
5. Use this exact output format:
SUMMARY: <one short sentence stating what you kept from upstream and from the fork>
<<<RESOLVED>>>
<exact replacement lines, preserving indentation; empty if the block should be deleted>
<<<END_RESOLVED>>>"""

HUNK_PROMPT = """File: {path} (hunk {idx} of {total})

Fork commit message:
{commit}

Fork commit diff for this file (`git show REBASE_HEAD -- {path}`):
```diff
{fork_diff}
```

CONTEXT BEFORE (do not repeat in output):
```
{before_ctx}
```

UPSTREAM (HEAD):
```
{head}
```

COMMON ANCESTOR (BASE):
```
{base}
```

FORK (REBASE_HEAD):
```
{fork}
```

CONTEXT AFTER (do not repeat in output):
```
{after_ctx}
```

Resolve this conflict hunk using the exact `SUMMARY:` + `<<<RESOLVED>>>` ... `<<<END_RESOLVED>>>` format."""


def get_llama_token():
    if os.environ.get("LLAMA_API_KEY"):
        return os.environ["LLAMA_API_KEY"].strip()
    tok_path = f"{ROOT_DIR}/monitoring/prometheus/llama_api_key.tok"
    if os.path.exists(tok_path):
        tok = open(tok_path, encoding="utf-8").read().strip()
        if tok:
            return tok
    for env_path in (f"{ROOT_DIR}/.env", f"{ROOT_DIR}/llm/.env"):
        if os.path.exists(env_path):
            for line in open(env_path, encoding="utf-8", errors="ignore"):
                if line.startswith("LLAMA_API_KEY="):
                    tok = line.split("=", 1)[1].strip()
                    if tok:
                        return tok
    return None


def parse_conflict_hunks(text):
    """Parse diff3 (or 2-way) conflict blocks from text. Returns list of hunk dicts or None if malformed."""
    lines = text.splitlines(keepends=True)
    hunks, i, n = [], 0, len(lines)
    while i < n:
        if lines[i].startswith("<<<<<<< "):
            start = i
            i += 1
            head, base, fork = [], None, None
            state = "head"
            while i < n and not lines[i].startswith(">>>>>>> "):
                if lines[i].startswith("<<<<<<< "):
                    return None  # nested/malformed markers
                if state == "head" and lines[i].startswith("||||||| "):
                    base = []
                    state = "base"
                elif state in ("head", "base") and lines[i].rstrip("\r\n") == "=======":
                    fork = []
                    state = "fork"
                else:
                    if state == "head":
                        head.append(lines[i])
                    elif state == "base":
                        base.append(lines[i])
                    else:
                        fork.append(lines[i])
                i += 1
            if i >= n or fork is None:
                return None
            hunks.append({
                "start": start,
                "end": i + 1,
                "head": "".join(head),
                "base": "".join(base) if base is not None else "(no common ancestor section)",
                "fork": "".join(fork),
            })
        i += 1
    return hunks


def bracket_balance(code):
    """Net open {, ( and [ in code, skipping strings and // comments. ponytail: regex literals and block comments
    are not skipped; a bracket in one can make both sides disagree, and then no check is made."""
    code = re.sub(r'"(?:\\.|[^"\\\n])*"|\'(?:\\.|[^\'\\\n])*\'|`(?:\\.|[^`\\])*`|//[^\n]*', "", code)
    return tuple(code.count(o) - code.count(c) for o, c in ("{}", "()", "[]"))


def upstream_deleted_lines(out, h):
    """Indexes of the lines in out that are the common ancestor's lines, kept as-is by the fork and removed by
    upstream, found by position (base <-> fork <-> out alignment), not by text, so a new fork line that happens to
    read like deleted code stays. Also names a new fork line whose innermost open bracket was opened by a deleted
    line: the fork changed code inside something upstream removed or rewrote. Nothing is dropped then; see REVIEW_MERGE."""
    s = lambda text: [l.strip() for l in text.splitlines()]
    base, fork, head = s(h["base"]), s(h["fork"]), s(h["head"])
    fork_base = same_lines(base, fork)
    base_kept = set(same_lines(base, head).values())
    gone = {f for f, b in fork_base.items() if b not in base_kept}
    if not gone:
        return set(), ""
    stack = []  # fork line index of each bracket still open
    for f, row in enumerate(fork):
        if f not in fork_base and row and stack and stack[-1] in gone and not renamed_in(fork[stack[-1]], head):
            return set(), repr(row)
        for ch in re.sub(r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|`(?:\\.|[^`\\])*`|//.*', "", row):
            if ch in "{([":
                stack.append(f)
            elif ch in "})]" and stack:
                stack.pop()
    out_fork = same_lines(fork, [l.strip() for l in out])
    return {o for o, f in out_fork.items() if f in gone}, ""


# The fork changed code inside a block upstream deleted or rewrote. These used to be refused whatever the answer was
# (2026-12-23: four right answers for security-headers.ts). Now the checks below and the suite judge the answer, and the
# report asks for a look.
REVIEW_MERGE = "CHECK THIS MERGE: the fork changed code inside a block upstream rewrote"


def fork_edit_lost(h, resolved):
    """A word the fork's side uses more often than the ancestor, and the resolution no more often than upstream: the
    fork's edit went missing. Counts, because an edit can be one word that also stands elsewhere (`blob:`)."""
    count = lambda text, word: len(re.findall(rf"(?<![\w$]){re.escape(word)}(?![\w$])", text))
    skip = local_names(h["fork"])
    for word in dict.fromkeys(re.findall(r"[\w$]+", h["fork"])):
        if word in skip or re.fullmatch(GENERIC_WORDS, word):
            continue
        base, head = count(h["base"], word), count(h["head"], word)
        if count(h["fork"], word) > base >= head and count(resolved, word) <= head:
            return word
    return None


# Keywords that alone do not make a line the fork's own (`import {`, `} from`, `return (`): not checked for revival.
GENERIC_WORDS = r"\b(import|export|from|type|const|let|return|async|await|default|else|if|for|of|in|new)\b"


def local_names(text):
    """Plain variables and arrow parameters text declares. When both sides rewrote one statement, the right merge uses
    one side's names, so a missing one is no lost edit (2026-12-30: `rows`/`row` against upstream's `conn` stopped the
    Engine nightly). A variable holding a function still counts: dropping it drops the function."""
    return (set(re.findall(r"\b(?:const|let)\s+([\w$]+)\s*=(?![^\n]*(?:=>|\bfunction\b))", text))
            | set(re.findall(r"\(([\w$]+)\)\s*=>", text)))


RENAMED_OPENER_RATIO = 0.6  # how alike a deleted bracket opener and an upstream line must read to be one block renamed


def renamed_in(row, head):
    """True when head has a line opening the same bracket that reads like row: upstream renamed the block's opener
    (2026-12-17 replay: `const updatedNewMeta = {` became `const sessionMeta = {`), it did not delete the block."""
    if len(row) > 8 and any(h.startswith(row) for h in head):  # or joined the call onto one line
        return True
    return any(h[-1:] == row[-1:] and difflib.SequenceMatcher(None, row, h).ratio() >= RENAMED_OPENER_RATIO for h in head)


def same_lines(a, b):
    """{index in b: index in a} for the lines git's histogram diff leaves unchanged. difflib matched the longest
    run instead, pairing an ancestor function's body with a new fork function that reads the same."""
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        for name, rows in (("a", a), ("b", b)):
            open(f"{d}/{name}", "w").write("".join(r + "\n" for r in rows))
        diff = subprocess.run(["git", "diff", "--no-index", "--histogram", "-U0", "--no-color", f"{d}/a", f"{d}/b"],
                              capture_output=True, text=True).stdout
    changed_a, changed_b = set(), set()
    for m in re.finditer(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", diff, re.M):
        a0, an, b0, bn = int(m[1]), int(m[2] or 1), int(m[3]), int(m[4] or 1)
        changed_a.update(range(a0 - 1 + (an == 0), a0 - 1 + (an == 0) + an))
        changed_b.update(range(b0 - 1 + (bn == 0), b0 - 1 + (bn == 0) + bn))
    keep_a = [i for i in range(len(a)) if i not in changed_a]
    keep_b = [i for i in range(len(b)) if i not in changed_b]
    return dict(zip(keep_b, keep_a))


def missing_lines(rows, resolved, ignore=frozenset()):
    """The rows whose content is gone from a resolution: under 80% of a row's own words appear in it. A line joined
    with the next or moved onto upstream's renamed helper is still there; a dropped function or check is not."""
    words = lambda text: set(re.findall(r"[A-Za-z_$][\w$]{2,}", re.sub(GENERIC_WORDS, "", text))) - ignore
    present, lines = words(resolved), {l.strip() for l in resolved.splitlines()}
    return [r for r in rows if r not in lines and len(words(r) & present) < 0.8 * len(words(r))]


def only_renamed(rows, resolved, h, side, other):
    """True when the rows of side read as missing only because the resolution uses the other side's variable names:
    without those names the lines are there, and so is every other word side adds (comments aside)."""
    code = lambda text: re.sub(r"(?m)(?<!:)//.*$", "", text)
    names = local_names(h[side])
    return bool(names) and len(missing_lines(rows, resolved, names)) <= max(2, FORK_LINES_LOST_SHARE * len(rows)) and not \
        fork_edit_lost({"base": code(h["base"]), "head": code(h[other]), "fork": code(h[side])}, code(resolved))


def extract_resolved_hunk(reply, lines=None, h=None):
    """Extract (summary, resolved_text) from a model reply using <<<RESOLVED>>> ... <<<END_RESOLVED>>>. Given the
    file's lines and the hunk, also drops lines that repeat the code just outside the conflict and refuses a block
    whose brackets disagree with what both sides leave open."""
    m = re.search(r"<<<RESOLVED>>>[ \t]*\r?\n?(.*?)<<<END_RESOLVED>>>", reply, re.S)
    if not m:
        return None, None, "reply missing <<<RESOLVED>>> ... <<<END_RESOLVED>>> block"
    resolved = m.group(1)
    if resolved.endswith("\r\n"):
        resolved = resolved[:-2]
    elif resolved.endswith("\n"):
        resolved = resolved[:-1]
    # Preserve trailing newline when non-empty so spliced lines stay properly terminated.
    if resolved:
        resolved += "\n"
    if re.search(r"^(?:<<<<<<<|\|\|\|\|\|\|\||>>>>>>>) ", resolved, re.M):
        return None, None, "resolved block still contains conflict markers"
    # The model sometimes restates the neighbouring context line inside the block: '"whisper",' above the
    # conflict came back as the block's first line too, a duplicate key the gates don't catch (2026-12-17).
    # A retry repeats the slip, so the script drops the repeated lines itself; the bracket check below and the
    # syntax check on the whole file still have to pass.
    repeated = 0
    if lines is not None and resolved.strip():
        above = [l.strip() for l in lines[max(0, h["start"] - 5):h["start"]]]
        below = [l.strip() for l in lines[h["end"]:h["end"] + 5]]
        out = resolved.splitlines(keepends=True)
        for k in range(min(5, len(out)), 0, -1):  # longest repeat first; short closers alone like "})" don't count
            got = [l.strip() for l in out[:k]]
            if got == above[-k:] and len("".join(got)) > 3:
                out, repeated = out[k:], repeated + k
                break
        for k in range(min(5, len(out)), 0, -1):
            got = [l.strip() for l in out[-k:]]
            if got == below[:k] and len("".join(got)) > 3:
                out, repeated = out[:-k], repeated + k
                break
        resolved = "".join(out)
    # Three-way rule per line: a line in BASE and FORK but gone from HEAD is an upstream deletion the fork left
    # alone, so it stays deleted. The model kept such lines (imports upstream had moved, 2026-12-17 replay).
    deleted, inside = 0, ""
    if h is not None and h.get("base"):
        out = resolved.splitlines(keepends=True)
        drop, inside = upstream_deleted_lines(out, h)
        if inside and (word := fork_edit_lost(h, resolved)):
            return None, None, (f"the fork's change is missing: FORK adds {word!r} (in or near {inside}) and the block does"
                                " not. Apply that change to upstream's current code, where it has the same effect")
        deleted = len(drop)
        resolved = "".join(l for i, l in enumerate(out) if i not in drop)
    # Both sides leave the same brackets open for the code after the block to close; a resolution that doesn't
    # broke the file twice in the 2026-12-17 replay (an extra "}" for a loop the next line already closed).
    trimmed = 0
    if h is not None:
        want = bracket_balance(h["head"])
        # Inkling's usual slip: it ends the block with closers the code after the block already has, and a retry
        # repeats it. Dropping trailing closer-only lines is kept only when it lands exactly on both sides' balance.
        out = resolved.splitlines(keepends=True)
        # Not after the three-way rule removed lines: then a mismatch means the fork changed code inside something
        # upstream deleted, a real conflict for a person, and trimming would leave the fork's lines orphaned.
        while not deleted and want == bracket_balance(h["fork"]) and bracket_balance("".join(out)) != want and out \
                and re.fullmatch(r"[\s)\]}]*[;,]?\s*", out[-1]) and out[-1].strip():
            out.pop(); trimmed += 1
        if trimmed and bracket_balance("".join(out)) == want:
            resolved = "".join(out)
        else:
            trimmed = 0
        if want == bracket_balance(h["fork"]) and bracket_balance(resolved) != want:
            got = bracket_balance(resolved)
            off = ", ".join(f"{abs(got[i] - want[i])} {'more' if got[i] < want[i] else 'fewer'} '{c}' closed"
                            for i, c in enumerate("{([") if got[i] != want[i])
            return None, None, (f"the block's brackets don't match both sides: it has {off} than UPSTREAM and FORK"
                                " each have, so the code after the block no longer closes what the block opens")
    # Every line the fork adds here must survive, unless upstream already has it: a resolution once dropped a
    # whole new fork function while its summary said it was kept (2026-12-17 replay). A merge may still reword a
    # few fork lines (upstream renamed a variable), hence the share.
    if h is not None and h.get("base"):
        st = lambda text: [l.strip() for l in text.splitlines()]
        fork_rows, keep = st(h["fork"]), set(st(h["head"]))
        unchanged = same_lines(st(h["base"]), fork_rows)
        added = [r for i, r in enumerate(fork_rows) if i not in unchanged and len(r) > 3
                 and not re.fullmatch(r"[\s)\]};,]*", r)]
        lost = missing_lines([r for r in added if r not in keep], resolved)
        if added and len(lost) > max(2, FORK_LINES_LOST_SHARE * len(added)) and not only_renamed(added, resolved, h, "fork", "head"):
            return None, None, (f"the block drops {len(lost)} of the {len(added)} lines the fork adds, e.g. {lost[0]!r}:"
                                " keep every fork addition, applied to upstream's current code")
        # Upstream's additions must survive the same way: a resolution once dropped a new permission check while its
        # summary said it was kept (2026-12-21, the message edit route in chats.routes.ts).
        head_rows = st(h["head"])
        standing = same_lines(st(h["base"]), head_rows)
        new_up = [r for i, r in enumerate(head_rows) if i not in standing and len(r) > 3 and not re.fullmatch(r"[\s)\]};,]*", r)]
        gone = missing_lines(new_up, resolved)
        # A few may be reworded, but not all of them (2026-12-29: the [mask] prompt line, two of two), nor a whole UI text.
        keys = [m[1] for m in map(JSON_ROW.fullmatch, gone) if m and m[1] not in resolved]
        if gone and (keys or len(gone) == len(new_up) or len(gone) > max(2, FORK_LINES_LOST_SHARE * len(new_up))) and not only_renamed(new_up, resolved, h, "head", "fork"):
            return None, None, (f"the block drops {len(gone)} of the {len(new_up)} lines UPSTREAM added since the ancestor, e.g."
                                f" {gone[0]!r}: keep upstream's additions and apply the fork's change to them")
        # The mirror: a line the fork deletes, and upstream left as it was, stays deleted (2026-12-18 replay: the
        # quest board commit's removed activeSkills parameter came back as "upstream's").
        base_rows = st(h["base"])
        head_kept = set(same_lines(base_rows, st(h["head"])).values())
        fork_kept = set(unchanged.values())
        out_rows = [l.strip() for l in resolved.splitlines()]
        revived = [base_rows[i] for i in head_kept - fork_kept if len(base_rows[i]) > 3 and base_rows[i] not in fork_rows
                   and re.search(r"[A-Za-z_$][\w$]*", re.sub(GENERIC_WORDS, "", base_rows[i])) and base_rows[i] in out_rows
                   # A line the fork only rewords may stand when the fork's other lines are there: upstream can have
                   # made the rewording moot (2026-12-21, a readFileSync call upstream had already replaced).
                   and not (len(lost) < len(added) and renamed_in(base_rows[i], added))]
        if revived:
            return None, None, (f"the block keeps {revived[0]!r}, a line the fork deletes and upstream did not change:"
                                " leave it out")
    sm = re.search(r"^SUMMARY:\s*(.+)$", reply[:m.start()], re.M)
    summary = sm.group(1).strip() if sm else ""
    if trimmed or repeated:
        summary += f" [script dropped {trimmed + repeated} line(s) that repeat the code next to the block]"
    if inside:
        summary = f"{REVIEW_MERGE}. {summary}"
    if deleted:
        summary += f" [script dropped {deleted} line(s) upstream deleted and the fork left unchanged]"
    return summary, resolved, None


def call_local_llm(messages, model, timeout=HUNK_TIMEOUT):
    """Single non-streaming chat completion against llm-proxy (0 tools, low temp)."""
    api_model = model.removeprefix("llama-backend/")
    headers = {"Content-Type": "application/json"}
    token = get_llama_token()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    payload = json.dumps({
        "model": api_model,
        "messages": messages,
        "temperature": 0.15,
        "max_tokens": 4096,
        "stream": False,
        # The proxy translates this for whatever model is loaded behind the alias; token ids here would be model-specific.
        "chat_template_kwargs": {"enable_thinking": False},
    }).encode("utf-8")
    # A 503 or dropped connection means something else holds the GPU (a job, or a Flit session pinning Inkling
    # through the GPU manager; one lease ran 22:55 to 08:40 on 2026-12-19). Keep asking, up to BACKEND_WAIT_MINUTES.
    give_up = time.time() + BACKEND_WAIT_MINUTES * 60
    while True:
        req = urllib.request.Request(LLM_URL, data=payload, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            choice = (data.get("choices") or [{}])[0]
            content = (choice.get("message") or {}).get("content") or ""
            return content, data.get("usage") or {}, choice.get("finish_reason") or ""
        except urllib.error.HTTPError as e:
            err = f"HTTP {e.code}: {e.read().decode('utf-8', errors='replace')[-300:]}"
            if e.code not in (502, 503, 504):
                raise RuntimeError(f"LLM request failed ({err})")
        except (OSError, ValueError) as e:  # refused, reset, timed out, or a reply cut off mid-JSON
            err = str(e)
        if time.time() >= give_up:
            raise Outage(f"local model unavailable for {BACKEND_WAIT_MINUTES} minutes ({err}); `gpuctl status` shows what holds the GPU")
        print(f"local model unavailable, retrying: {err}", file=sys.stderr)
        time.sleep(30)


def validate_resolved_file(path):
    """Fast syntax/marker check on a single resolved file. Returns error string or None."""
    if conflict_markers(path):
        return f"conflict markers left in {path}"
    if path.endswith((".js", ".mjs", ".cjs")):
        r = subprocess.run(["node", "--check", os.path.join(WORK, path)], capture_output=True, text=True, timeout=30)
        if r.returncode != 0:
            return f"node --check failed on {path}: {(r.stderr or r.stdout).strip()[-400:]}"
    if path.endswith((".ts", ".tsx", ".mts", ".cts")) and os.path.isdir(TS_MODULE):
        r = subprocess.run(["node", "-e", TS_PARSE_CHECK, TS_MODULE, os.path.join(WORK, path)],
                           capture_output=True, text=True, timeout=60)
        if r.returncode != 0:
            return f"TypeScript syntax error in {path} at line {(r.stderr or r.stdout).strip()[-400:]}"
    if path.endswith(".json"):
        try:
            json.loads(read_if_exists(path) or "")
        except ValueError as e:
            return f"invalid JSON in {path}: {e}"
    return None


IMPORT_STMT = re.compile(r'^import\s+(type\s+)?(?:\{([^}]*)\}|([^"{};]+?))\s+from\s+"([^"]+)";\n?', re.M)
IMPORT_ROW = re.compile(r"^\s*(?:import\b.*|export\b.*\bfrom\b.*|\}\s*from\s.*|(?:type\s+)?[\w$]+(?:\s+as\s+[\w$]+)?,?|\}?;?)$")


def import_statements(text):
    """{(module, is_type): names, or the raw default/namespace clause} for text's whole import statements."""
    stmts = {}
    for m in IMPORT_STMT.finditer(text):
        key = (m[4], bool(m[1]))
        if m[2] is None:
            stmts[key + (m[3].strip(),)] = m[3].strip()
        else:
            stmts.setdefault(key, []).extend(n.strip() for n in m[2].split(",") if n.strip())
    return stmts


def render_import(key, names):
    head = "import type" if key[1] else "import"
    if isinstance(names, str):
        return f'{head} {names} from "{key[0]}";\n'
    one = f'{head} {{ {", ".join(names)} }} from "{key[0]}";\n'
    return one if len(one) <= 121 else f"{head} {{\n" + "".join(f"  {n},\n" for n in names) + f'}} from "{key[0]}";\n'


def in_import_block(h, lines):
    """True when a hunk holds nothing but import lines, above the file's first statement of its own."""
    rows = [r for k in ("head", "base", "fork") for r in h[k].splitlines() if h[k] != "(no common ancestor section)"]
    return all(IMPORT_ROW.match(r) for r in rows) and not any(
        re.match(r"(export\s+)?(default|async|const|let|var|function|class|type|interface|enum)\b", l) for l in lines[:h["start"]])


def apply_import_changes(text, base, fork):
    """Repeats on text the import names the fork commit added to base and still uses, and takes out those it removed.
    A conflict in the import block then needs no model: git's hunks cut statements in half, and models broke or
    dropped them. The type check puts back what upstream's version still misses."""
    before, after = import_statements(base), import_statements(fork)
    for key in list(dict.fromkeys([*before, *after])):
        old, new = before.get(key), after.get(key)
        if old == new:
            continue
        body = IMPORT_STMT.sub("", text)
        used = lambda n: re.search(rf"(?<![\w$]){re.escape(re.sub(r'^type ', '', n).split(' as ')[-1].strip())}(?![\w$])", body)
        if isinstance(old or new, str):
            if new and used(new.split()[-1]) and key not in import_statements(text):
                ends = [m.end() for m in IMPORT_STMT.finditer(text)] or [0]
                text = text[:ends[-1]] + render_import(key[:2], new) + text[ends[-1]:]
            continue
        added = [n for n in new or [] if n not in (old or []) and used(n)]
        removed = [n for n in old or [] if n not in (new or [])]
        here = [m for m in IMPORT_STMT.finditer(text) if m[2] is not None and (m[4], bool(m[1])) == key]
        if here:
            names = [n.strip() for n in here[0][2].split(",") if n.strip()]
            wanted = [n for n in names if n not in removed or used(n)]
            wanted += [n for n in added if not any(n in [x.strip() for x in m[2].split(",")] for m in here)]
            if wanted != names:
                text = text[:here[0].start()] + (render_import(key, wanted) if wanted else "") + text[here[0].end():]
        elif added:
            ends = [m.end() for m in IMPORT_STMT.finditer(text)] or [0]
            text = text[:ends[-1]] + render_import(key, added) + text[ends[-1]:]
    return text


def replant_insertions(h):
    """When the fork only inserts lines into the base, puts each insertion after its anchor (the base line before
    it) in upstream's side: the same line, else the one line that reads like it (a renamed opener, see renamed_in).
    Returns the new text, or None when the fork also deletes or an anchor has no single match (2026-12-17 replay:
    `...newChatCacheDefaults("game"),` after `const updatedNewMeta = {`, which upstream renamed)."""
    if h["base"] == "(no common ancestor section)":
        return None
    base, fork, head = (h[k].splitlines(keepends=True) for k in ("base", "fork", "head"))
    plants, cut = {}, set()
    for op, b1, b2, f1, f2 in difflib.SequenceMatcher(None, base, fork, autojunk=False).get_opcodes():
        if op == "replace":
            return None
        if op == "delete":  # each deleted line must sit in upstream's side exactly once
            for row in base[b1:b2]:
                hits = [i for i, r in enumerate(head) if r == row]
                if len(hits) != 1 or hits[0] in cut:
                    return None
                cut.add(hits[0])
            continue
        if op != "insert":
            continue
        if b1 == 0:
            return None  # no anchor line inside the hunk
        anchor = base[b1 - 1].strip()
        hits = [i for i, row in enumerate(head) if row.strip() == anchor]
        if not hits:
            ratios = [(difflib.SequenceMatcher(None, anchor, row.strip()).ratio(), i) for i, row in enumerate(head)
                      if row.strip()[-1:] == anchor[-1:] and anchor]
            hits = [i for r, i in ratios if r >= RENAMED_OPENER_RATIO]
        if len(hits) != 1:
            return None
        plants.setdefault(hits[0], []).extend(fork[f1:f2])
    if not plants and not cut:
        return None
    return "".join(("" if i in cut else row) + "".join(plants.get(i, [])) for i, row in enumerate(head))


JSON_ROW = re.compile(r'\s*("(?:[^"\\]|\\.)+")\s*:\s*("(?:[^"\\]|\\.)*"),\s*')


def merge_json_rows(h):
    """Merges a hunk made only of `"key": "text",` rows (the UI texts) by key: upstream's rows, with the texts the fork
    added, changed or deleted. Where both changed one text the fork's stands. None when any line is something else."""
    sides = {}
    for side in ("base", "head", "fork"):
        text = "" if h[side] == "(no common ancestor section)" else h[side]
        rows = [(JSON_ROW.fullmatch(l), l) for l in text.splitlines(keepends=True) if l.strip()]
        if not all(m for m, _ in rows) or len({m[1] for m, _ in rows}) != len(rows):
            return None
        sides[side] = {m[1]: (m[2], l) for m, l in rows}
    base, head, fork = sides["base"], sides["head"], sides["fork"]
    value = lambda rows, key: rows[key][0] if key in rows else None
    merged = [(k, l) for k, (v, l) in head.items() if k in fork or k not in base or v != value(base, k)]
    before = None  # a new row goes after the one it follows on the fork's side
    for k, (v, l) in fork.items():
        at = next((i for i, (key, _) in enumerate(merged) if key == k), None)
        if v != value(base, k):
            if at is not None:
                merged[at] = (k, l)
            else:
                after = next((i for i, (key, _) in enumerate(merged) if key == before), -1 if before is None else len(merged) - 1)
                merged.insert(after + 1, (k, l))
        before = k
    if list(head) == sorted(head) and list(fork) == sorted(fork):
        merged.sort()
    return "".join(l for _, l in merged)


def fork_already_in_head(h):
    """True when the fork's side only adds lines to the base and HEAD already has every added line, in order: an
    earlier fork commit or upstream brought the same code in (2026-12-17 replay: game.routes.ts imports, which the
    model then broke). HEAD is then the whole answer, so no model call is made."""
    if h["base"] == "(no common ancestor section)":
        return False
    base, fork, head = (h[k].splitlines() for k in ("base", "fork", "head"))
    added = []
    for op, b1, b2, f1, f2 in difflib.SequenceMatcher(None, base, fork, autojunk=False).get_opcodes():
        if op in ("delete", "replace"):
            return False
        if op == "insert":
            added += [l for l in fork[f1:f2] if l.strip()]
    rows = iter(head)
    return bool(added) and all(any(l == r for r in rows) for l in added)


DELETED_AROUND = 20  # a fork edit is moot when upstream deleted 80% of this many lines on either side of it
DROPPED_EDIT = "upstream deleted the code this fork edit was in, so the edit is gone"


def edits_in_deleted_code(h):
    """(text, dropped fork lines) when every fork edit in the hunk either rewords lines inside a block upstream
    deleted, or changes lines upstream left as they were: upstream's side with only the latter applied. None when the
    fork adds code of its own there, or upstream moved the code instead (its lines still stand somewhere in its tree).
    2026-12-22: a fork limit inside 18,000 lines of checks upstream removed made an 85,000 token prompt."""
    if h["base"] == "(no common ancestor section)" or h["base"].count("\n") < DELETED_AROUND:
        return None
    base, fork, head = (h[k].splitlines(keepends=True) for k in ("base", "fork", "head"))
    plain = lambda rows: [r.strip() for r in rows]
    in_head = {b: i for i, b in same_lines(plain(base), plain(head)).items()}
    for b, row in enumerate(base):  # a line that stands once on both sides is the same line, wherever diff put it
        if b not in in_head and len(row.strip()) > 12 and base.count(row) == 1 and head.count(row) == 1:
            in_head[b] = head.index(row)
    alike = {b: f for f, b in same_lines(plain(base), plain(fork)).items()}
    # In upstream's tree, not HEAD: the fork's own notes may name what upstream deleted.
    upstream = UPSTREAM_RANGE[1] or "HEAD"
    stands = lambda text, *flags: git("grep", "-qF", *flags, "-e", text, upstream, check=False).returncode == 0
    text_rows = [b for b, row in enumerate(base) if len(row.strip()) > 12]
    edits, dropped, b, f = {}, [], 0, 0
    while b < len(base) or f < len(fork):
        if alike.get(b) == f and b < len(base):
            b, f = b + 1, f + 1
            continue
        b2 = next((i for i in range(b, len(base)) if i in alike), len(base))
        f2 = alike.get(b2, len(fork))
        if b == b2:
            return None  # new fork code
        if all(i in in_head for i in range(b, b2)):
            spots = [in_head[i] for i in range(b, b2)]
            if spots != list(range(spots[0], spots[0] + len(spots))):
                return None
            edits[spots[0]] = (len(spots), fork[f:f2])
        else:
            around = [i for i in text_rows if b - DELETED_AROUND <= i < b2 + DELETED_AROUND and not b <= i < b2]
            gone = [i for i in around if i not in in_head]
            if any(i in in_head for i in range(b, b2) if i in text_rows) or f2 - f > b2 - b \
                    or len(gone) < max(DELETED_AROUND / 2, 0.8 * len(around)):
                return None
            rows = [base[i].strip() for i in range(b, b2) if i in text_rows]
            names = re.findall(r"\b(?:const|let|var|function|class|type|interface|enum)\s+([\w$]+)", "".join(base[b:b2]))
            near = [base[i].strip() for i in sorted(gone, key=lambda i: abs(i - b))[:12]]
            if any(stands(r) for r in rows) or any(stands(n, "-w") for n in names) or sum(stands(r) for r in near) * 2 >= len(near):
                return None
            dropped += plain(fork[f:f2]) or [f"(deleted) {r}" for r in rows]
        b, f = b2, f2
    if not dropped:
        return None
    out, i = [], 0
    while i < len(head):
        count, new = edits.get(i, (1, [head[i]]))
        out += new
        i += count
    return "".join(out), dropped


def version_only(h):
    """Agents: upstream's side when the fork only bumped a package version there. rebuild_packages() bumps it again."""
    if PROFILE["label"] != "Marinara-Agents":
        return None
    blank = lambda text: re.sub(r'(version\S*\s*)"\d+\.\d+\.\d+"', r"\1", text)
    return h["head"] if h["base"] != h["fork"] and blank(h["base"]) == blank(h["fork"]) else None


RELOCATED_FROM = {}  # this stop's {file fork code moved into: [files the fork commit changed it in]}


def fork_file_broken(path):
    """True when the fork commit's own version of a TypeScript file has a syntax error."""
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=os.path.splitext(path)[1], encoding="utf-8") as f:
        f.write(git("show", f"REBASE_HEAD:{path}", check=False).stdout)
        f.flush()
        return subprocess.run(["node", "-e", TS_PARSE_CHECK, TS_MODULE, f.name], capture_output=True, timeout=60).returncode != 0


def resolve_file(path, commit, model, ask, logf, replant=True):
    """Resolves every conflict hunk of one file with the text rules, then ask(messages) for the rest, and writes it.
    Returns (summaries, model calls). Raises RuntimeError, with the file as it was, when a hunk can't be resolved."""
    full, original = os.path.join(WORK, path), read_if_exists(path)
    text, summaries, turns = original, [], 0
    fork_diff = git("show", "--format=", "REBASE_HEAD", "--", path, *RELOCATED_FROM.get(path, []), check=False).stdout
    if len(fork_diff) > 6000:
        fork_diff = fork_diff[:6000] + "\n... (diff truncated)"
    initial_hunks = parse_conflict_hunks(text)
    if not initial_hunks:
        raise RuntimeError(f"malformed or missing conflict markers in {path}")
    num_hunks = len(initial_hunks)
    last, imports, replanted = None, False, False

    def attempt(messages, label, idx, lines, h):
        reply, usage, finish = ask(messages)
        summary, candidate, err = extract_resolved_hunk(reply, lines, h)
        logf.write(json.dumps({"path": path, "hunk": idx, "model": model, "attempt": label, "finish": finish,
                               "usage": usage, "summary": summary, "error": err,
                               **({"reply": reply[-20000:]} if err else {})}) + "\n")
        logf.flush()
        return reply, summary, candidate, err, finish

    for idx in range(1, num_hunks + 1):
        h = parse_conflict_hunks(text)[0]
        lines = text.splitlines(keepends=True)
        moot = edits_in_deleted_code(h)
        for rule, why in ((merge_json_rows, "texts merged by key"),
                          (lambda x: moot and moot[0], f"{DROPPED_EDIT}: {'; '.join(moot[1])[:600] if moot else ''}"),
                          (version_only, "upstream's version number kept; the package is rebuilt above it"),
                          (lambda x: x["head"] if fork_already_in_head(x) else None,
                           "upstream side kept; it already has the fork's lines"),
                          (lambda x: x["head"] if in_import_block(x, lines) else None, "imports merged by name"),
                          (replant_insertions if replant else lambda x: None, "fork's inserted and deleted lines applied to upstream's version")):
            settled = rule(h)
            if settled is not None:
                break
        if settled is not None:
            imports = imports or why == "imports merged by name"
            replanted = replanted or rule is replant_insertions
            text = "".join(lines[:h["start"]]) + settled + "".join(lines[h["end"]:])
            summaries.append(f"- {path} (hunk {idx}): {why}")
            logf.write(json.dumps({"path": path, "hunk": idx, "settled": why}) + "\n")
            continue
        messages = [
            {"role": "system", "content": HUNK_SYSTEM},
            {"role": "user", "content": HUNK_PROMPT.format(
                path=path, idx=idx, total=num_hunks,
                commit=commit.strip(), fork_diff=fork_diff.strip() or "(empty)",
                before_ctx="".join(lines[max(0, h["start"] - HUNK_CONTEXT_LINES):h["start"]]).rstrip("\n"),
                head=h["head"].rstrip("\n"), base=h["base"].rstrip("\n"), fork=h["fork"].rstrip("\n"),
                after_ctx="".join(lines[h["end"]:h["end"] + HUNK_CONTEXT_LINES]).rstrip("\n"))},
        ]
        for n in (1, 2):
            turns += 1
            reply, summary, resolved, err, finish = attempt(messages, n, idx, lines, h)
            if err is None:
                break
            if n == 2 or finish == "length":  # a reply that ran out of room runs out again
                raise RuntimeError(f"Hunk resolver failed on {path} hunk {idx}: {err} (finish: {finish}, {model})")
            messages += [{"role": "assistant", "content": reply},
                         {"role": "user", "content": f"Your previous output could not be applied: {err}. Reply again using the exact SUMMARY: + <<<RESOLVED>>> ... <<<END_RESOLVED>>> format with NO conflict markers."}]
        text = "".join(lines[:h["start"]] + ([resolved] if resolved else []) + lines[h["end"]:])
        last = (messages, reply, lines, h)
        if summary:
            summaries.append(f"- {path} (hunk {idx}, {model}): {summary}")
    if imports:
        text = apply_import_changes(text, *(git("show", f"{rev}:{path}", check=False).stdout for rev in ("REBASE_HEAD^", "REBASE_HEAD")))
    open(full, "w", encoding="utf-8").write(text)
    err = validate_resolved_file(path)
    if err and "syntax error" in err and fork_file_broken(path):
        err = None  # the fork commit itself doesn't parse and a later one repairs it; the type check judges the result
    if err and replanted:  # the text rule put a line in the wrong place, and would again for the fallback: ask the model
        open(full, "w", encoding="utf-8").write(original)
        logf.write(json.dumps({"path": path, "replant_undone": err}) + "\n")
        done, calls = resolve_file(path, commit, model, ask, logf, replant=False)
        return done, turns + calls
    if err and num_hunks == 1 and last is not None:
        messages, reply, lines, h = last
        messages += [{"role": "assistant", "content": reply},
                     {"role": "user", "content": f"The resolved file failed validation: {err}\nFix the conflict hunk and reply again using the exact SUMMARY: + <<<RESOLVED>>> ... <<<END_RESOLVED>>> format."}]
        turns += 1
        _, summary, resolved, parse_err, _ = attempt(messages, "validation-retry", 1, lines, h)
        if parse_err is None:
            open(full, "w", encoding="utf-8").write(
                "".join(lines[:h["start"]] + ([resolved] if resolved else []) + lines[h["end"]:]))
            summaries = [f"- {path} (hunk 1, {model}, retried): {summary}"]
            err = validate_resolved_file(path)
    if err:
        open(full, "w", encoding="utf-8").write(original)
        raise RuntimeError(f"{err} ({model})")
    return summaries, turns


LOCAL_OUTAGE = []  # why the local model was given up on; the rest of the run then uses the fallback at once


def resolve_text_stop(paths, commit, model, log, before, total_hunks):
    """Direct hunk-scoped single-shot resolver for diff3 text conflicts (no OpenCode tool loop). A file the local
    model can't resolve, or can't be asked about, goes to the fallback model."""
    started, summaries, turns = time.time(), [], 0
    os.makedirs(CACHE, exist_ok=True)
    with open(CLAUDE_LOG, "a", encoding="utf-8") as logf:
        logf.write(json.dumps({"resolver": "hunk-direct", "stop": commit.splitlines()[0], "paths": paths, "hunks": total_hunks, "model": model}) + "\n")
        for path in paths:
            askers = [] if LOCAL_OUTAGE else [(model, lambda m: call_local_llm(m, model))]
            if fallback_ready():
                askers.append((FALLBACK_MODEL, call_fallback_llm))
            if not askers:
                raise Outage(LOCAL_OUTAGE[0])
            for n, (name, ask) in enumerate(askers, 1):
                try:
                    done, calls = resolve_file(path, commit, name, ask, logf)
                    break
                except (RuntimeError, OSError) as e:
                    if isinstance(e, Outage) and name == model:
                        LOCAL_OUTAGE.append(str(e))
                    if n == len(askers):
                        raise
                    logf.write(json.dumps({"path": path, "fallback": FALLBACK_MODEL, "because": str(e)}) + "\n")
            summaries += done
            turns += calls
    diff = "".join("".join(difflib.unified_diff((before.get(path) or "").splitlines(keepends=True),
                                                (read_if_exists(path) or "").splitlines(keepends=True),
                                                path, path, n=2)) for path in paths)
    log.append({"files": paths, "commit": commit.splitlines()[0], "hunks": total_hunks, "secs": round(time.time() - started),
                "turns": turns, "summary": "\n".join(summaries).strip(), "diff": diff})
    return False


# Git subcommands the OpenCode agent may run. Told not to touch the rebase, Inkling still ran `git rebase --abort`
# and cherry-picked the commit onto the un-rebased fork (2026-12-20).
AGENT_GIT = "status|show|diff|log|grep|ls-files|ls-tree|cat-file|blame|rev-parse|merge-base|rm"


def agent_env():
    """OpenCode's environment: its own config, data and state homes, so Ben's MCP servers (live instance writes and
    deploys) are not there and a killed run leaves no session for his OpenCode to resume, and a git on PATH that
    refuses everything outside AGENT_GIT."""
    home, real = f"{CACHE}/agent", shutil.which("git")
    os.makedirs(f"{home}/bin", exist_ok=True)
    with open(f"{home}/bin/git", "w", encoding="utf-8") as f:
        f.write(f'''#!/bin/sh
for a in "$@"; do case "$a" in {AGENT_GIT}) exec {shlex.quote(real)} "$@";; -*) ;; *) break;; esac; done
echo "git $*: not allowed here; only edit the conflicted files, the rebase is continued for you" >&2
exit 1
''')
    os.chmod(f"{home}/bin/git", 0o755)
    return dict(ENV, PATH=f"{home}/bin:{ENV['PATH']}", XDG_CONFIG_HOME=f"{home}/config",
                XDG_DATA_HOME=f"{home}/data", XDG_STATE_HOME=f"{home}/state", LLAMA_API_KEY=get_llama_token() or "")


def resolve_stop(paths, commit, model, log):
    """Resolves one rebase stop's files (direct hunk resolver for diff3 text conflicts; OpenCode for tree conflicts)."""
    before, hunks, has_tree_conflict, loc_lines = {}, 0, False, []
    for path in paths:
        text = read_if_exists(path)
        before[path] = text
        parsed = parse_conflict_hunks(text) if text is not None else None
        if parsed:
            hunks += sum(merge_json_rows(h) is None for h in parsed)  # the others never reach a model
            ranges = ", ".join(f"{h['start'] + 1}-{h['end']}" for h in parsed)
            loc_lines.append(f"- {path}: conflict markers at lines {ranges}")
        else:
            has_tree_conflict = True
            hunks += 1
    if sum(h["hunks"] for h in log) + hunks > MAX_HUNKS:
        raise RuntimeError(f"more than {MAX_HUNKS} unresolved hunks")
    if model.startswith("llama-backend/") and not LOCAL_OUTAGE:
        try:
            wait_idle()
        except Outage as e:
            if has_tree_conflict or not fallback_ready():
                raise
            LOCAL_OUTAGE.append(str(e))
    if not has_tree_conflict and model.startswith("llama-backend/") and os.environ.get("MARINARA_REBASE_USE_OPENCODE") != "1":
        return resolve_text_stop(paths, commit, model, log, before, hunks)
    status_short = out("status", "--short", "--", *paths)
    locations = ("\nConflict locations:\n" + "\n".join(loc_lines) + "\n") if loc_lines else "\n"
    prompt = PROMPT.format(commit=commit, status=status_short, locations=locations)
    started, summary_parts, turns = time.time(), [], 0
    os.makedirs(CACHE, exist_ok=True)
    # OpenCode can use the shell's PWD for tool calls. Set it by entering the scratch clone.
    cmd = [
        "bash", "-c", 'cd -- "$1" && shift && exec "$@"', "marinara-rebase", WORK,
        OPENCODE_BIN, "run",
        "--standalone",
        "--archived",
        "--auto",
        "--format", "json",
        "--model", model,
        "--title", f"rebase: {commit.splitlines()[0][:60]}",
        prompt,
    ]
    stopped_at = (out("rev-parse", "HEAD"), out("rev-parse", "REBASE_HEAD"))
    try:
        r = subprocess.run(cmd, cwd=WORK, env=agent_env(), capture_output=True, text=True, timeout=STOP_TIMEOUT)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"OpenCode timed out after {STOP_TIMEOUT}s on {', '.join(paths)}")
    with open(CLAUDE_LOG, "a", encoding="utf-8") as logf:
        logf.write(json.dumps({"stop": commit.splitlines()[0], "paths": paths, "hunks": hunks, "model": model}) + "\n")
        for line in r.stdout.splitlines():
            if not line.strip():
                continue
            logf.write(line + "\n")
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            ev_type = ev.get("type")
            if ev_type == "step_finish":
                turns += 1
            elif ev_type == "text":
                text = (ev.get("part") or {}).get("text") or ev.get("text") or ""
                if text:
                    summary_parts.append(text)
        if r.stderr.strip():
            logf.write(json.dumps({"stderr": r.stderr.strip()[-2000:]}) + "\n")
    if r.returncode != 0:
        raise RuntimeError(f"OpenCode exited {r.returncode} on {', '.join(paths)}: {(r.stderr or r.stdout).strip()[-400:]}")
    if not os.path.isdir(os.path.join(WORK, ".git/rebase-merge")) or stopped_at != (
            out("rev-parse", "HEAD"), git("rev-parse", "REBASE_HEAD", check=False).stdout.strip()):
        raise RuntimeError("the agent moved or ended the rebase instead of resolving the conflict")
    summary = "\n".join(summary_parts).strip()
    porcelain = out("status", "--porcelain", "--untracked-files=all").splitlines()
    changed_paths = [l[3:].split(" -> ")[-1] for l in porcelain if l[1] != " " or l[0] in ("M", "A", "D", "R")]
    check_paths = list(dict.fromkeys(paths + (changed_paths if has_tree_conflict else [])))
    left = [path for path in check_paths if conflict_markers(path)]
    if left:
        raise RuntimeError(f"conflict markers left in {', '.join(left)}")
    if has_tree_conflict:
        untracked = [l[3:] for l in porcelain if l.startswith("?? ")]
        if untracked:
            raise RuntimeError(f"Model left untracked files: {', '.join(untracked)}")
    else:
        stray = [l[3:] for l in porcelain if l[1] != " " and l[3:] not in paths]
        if stray:
            raise RuntimeError(f"Model changed files outside the conflict: {', '.join(stray)}")
    diff = "".join("".join(difflib.unified_diff((before.get(path) or "").splitlines(keepends=True),
                                                (read_if_exists(path) or "").splitlines(keepends=True),
                                                path, path, n=2)) for path in check_paths)
    log.append({"files": check_paths, "commit": commit.splitlines()[0], "hunks": hunks, "secs": round(time.time() - started),
                "turns": turns, "summary": summary, "diff": diff})
    return has_tree_conflict


# --- Code upstream moved (2026-12-17 hand rebase: about half the conflicts were fork hunks whose code an upstream
# refactor had moved into a new service file). Relocation applies each fork hunk where its exact text now lives;
# what it can't place goes to the hunk resolver as before. Imports and renamed names are left to the type check.
RELOCATE_SHIFTS = (0, -2, -4, 2, 4)  # a block moved out of a route handler loses one or two indent levels
# Upstream commits that delete at least this many lines from files the fork changes are rebased onto one at a time,
# so each refactor's moves are placed on their own (0 turns stepping off). Past MAX_STEPS, the largest are kept.
STEP_LINES = int(os.environ.get("MARINARA_REBASE_STEP_LINES", "150"))
MAX_STEPS = int(os.environ.get("MARINARA_REBASE_MAX_STEPS", "10"))
STEPS_TAKEN = []  # upstream targets rebased onto, for the report
UPSTREAM_RANGE = [None, None]  # (from, to) of the upstream step being rebased onto; relocation searches its files


def fork_hunks(path):
    """The fork commit's hunks for path as (old lines, new lines, git's section header), context included."""
    diff = git("show", "--format=", "-U3", "--no-color", "REBASE_HEAD", "--", path, check=False).stdout
    hunks = []
    parts = re.split(r"(?m)^@@[^@\n]*@@ ?([^\n]*)\n", diff)
    for header, body in zip(parts[1::2], parts[2::2]):
        old, new = [], []
        for row in body.split("\n"):
            if row.startswith("\\"):
                continue
            if row == "":
                continue  # the split's tail; a blank context line is " "
            if row.startswith(" "):
                old.append(row[1:]); new.append(row[1:])
            elif row.startswith("-"):
                old.append(row[1:])
            elif row.startswith("+"):
                new.append(row[1:])
        hunks.append((old, new, header))
    return hunks


def shifted(rows, k):
    if k < 0 and any(r.strip() and not r.startswith(" " * -k) for r in rows):
        return None
    return [(r[-k:] if k < 0 else " " * k + r) if r.strip() else r for r in rows]


def fuzzed(old, new):
    """The hunk, then with 1, 2 and 3 context lines trimmed from each edge (never a changed line), like patch's
    fuzz: upstream sometimes edits a line next to the fork's change in the same move. What is left must still
    hold a line worth matching; every placement still has to be the only one."""
    lead = next((i for i, (a, b) in enumerate(zip(old, new)) if a != b), min(len(old), len(new)))
    tail = next((i for i, (a, b) in enumerate(zip(reversed(old), reversed(new))) if a != b), min(len(old), len(new)))
    for t in range(0, 4):
        cl, cr = min(t, lead), min(t, tail)
        o, n = old[cl:len(old) - cr], new[cl:len(new) - cr]
        if t and (cl, cr) == (min(t - 1, lead), min(t - 1, tail)):
            continue  # nothing more to trim
        if any(len(r.strip()) > 8 and not re.fullmatch(r"[\s)\]};,]*", r) for r in o):
            yield o, n


def import_only(old, new, header=""):
    """A hunk inside an import block: its imports point at files the code may have left. The type check sorts them.
    A hunk in the middle of a long name list has no import line of its own; git's section header (the last
    unindented line above it) then says it sits in an `import {` (2026-12-17 replay, dry-run-route.ts)."""
    rows = set(old) | set(new)
    return all(IMPORT_ROW.match(r) for r in rows) and (
        any(re.match(r"^\s*(import\b|\}\s*from\s)", r) for r in rows) or bool(re.match(r"^import (type )?\{\s*$", header)))


def relocation_candidates(path):
    """Files the upstream step's commits that touched path also touched: where its code may have gone."""
    start, end = UPSTREAM_RANGE
    if not start:
        return []
    files = set()
    for c in out("log", "--format=%H", f"{start}..{end}", "--", path).split():
        files.update(out("show", "--format=", "--name-only", c).splitlines())
    return sorted(f for f in files if f != path and re.search(r"\.(m?[jt]sx?|json|css|md)$", f))


NEAR_SHARE = 0.6  # share of a fork hunk's old lines that must still stand, in order, where the code moved to


def near_window(old, texts):
    """Where a fork hunk's code went when upstream also edited it: (file, first line, end line, indent shift), or None
    when no single place holds NEAR_SHARE of its lines. Votes on the offset each distinctive line suggests."""
    wanted = [(i, r.strip()) for i, r in enumerate(old) if len(r.strip()) > 8 and not re.fullmatch(r"[\s)\]};,]*", r)]
    if len(wanted) < 3:
        return None
    spots = []
    for f, text in texts.items():
        rows = (text or "").split("\n")
        where = {}
        for n, row in enumerate(rows):
            where.setdefault(row.strip(), []).append(n)
        votes = {}
        for i, row in wanted:
            for n in where.get(row, []) if len(where.get(row, [])) <= 20 else []:
                votes[n - i] = votes.get(n - i, 0) + 1
        for off in sorted(votes, key=votes.get, reverse=True)[:3]:
            lo, hi = max(0, off - 10), min(len(rows), off + len(old) + 10)  # upstream may have added lines inside
            pairs = [(b.a + k, lo + b.b + k) for b in difflib.SequenceMatcher(
                None, [r.strip() for r in old], [r.strip() for r in rows[lo:hi]], autojunk=False).get_matching_blocks()
                for k in range(b.size)]
            held = {a for a, _ in pairs}
            share = sum(i in held for i, _ in wanted) / len(wanted)
            if share < NEAR_SHARE or not pairs or pairs[0][0] > 3 or pairs[-1][0] < len(old) - 4:
                continue
            lead = [len(rows[n]) - len(rows[n].lstrip()) - (len(old[a]) - len(old[a].lstrip())) for a, n in pairs if old[a].strip()]
            first, end = pairs[0][1] - pairs[0][0], pairs[-1][1] + len(old) - pairs[-1][0]
            if lead and first >= 0:
                spots.append((share, f, first, end, max(set(lead), key=lead.count)))
    spots = sorted(set(spots), reverse=True)
    if not spots or any(s[0] > spots[0][0] - 0.15 and (s[1] != spots[0][1] or abs(s[2] - spots[0][2]) > len(old)) for s in spots[1:]):
        return None
    return spots[0][1:]


def merge_near(old, new, texts):
    """Three-way merges a fork hunk into the place near_window finds. Returns (file, its new text), conflict markers
    included when both sides changed the same lines, or None."""
    import tempfile
    spot = near_window(old, texts)
    if not spot:
        return None
    f, first, end, shift = spot
    rows = texts[f].split("\n")
    base, fork = shifted(old, shift), shifted(new, shift)
    if base is None or fork is None or any(re.match(r"(<<<<<<<|=======|>>>>>>>)( |$)", r) for r in rows[first:end]):
        return None
    with tempfile.TemporaryDirectory() as d:
        for name, part in (("head", rows[first:end]), ("base", base), ("fork", fork)):
            open(f"{d}/{name}", "w", encoding="utf-8").write("".join(r + "\n" for r in part))
        merged = subprocess.run(["git", "merge-file", "-p", "--diff3", "-L", "HEAD", "-L", "parent of fork commit", "-L",
                                 "fork commit", f"{d}/head", f"{d}/base", f"{d}/fork"], capture_output=True, text=True)
    if merged.returncode < 0 or merged.returncode > 127:
        return None
    return f, "\n".join(rows[:first] + merged.stdout.split("\n")[:-1] + rows[end:])


def relocate_moved(path):
    """Applies the fork commit's change to path on upstream's code, at whatever file now holds each hunk's text.
    A hunk whose code upstream also edited is merged there, which can leave conflict markers in that file (listed
    under "conflicts"). Returns a log entry, or None (nothing written) when any hunk has no single place, or its
    place is another file that is itself still in conflict."""
    head = git("show", f"HEAD:{path}", check=False)
    texts = {path: head.stdout if head.returncode == 0 else None}
    conflicted = set(out("diff", "--name-only", "--diff-filter=U").splitlines())
    for f in relocation_candidates(path):
        # The index, not HEAD: it already holds what this commit merged cleanly into f. Taking HEAD's copy undid
        # that (2026-12-20: 15 fork lines in openai.provider.ts) and marked other conflicted files resolved.
        r = git("show", f"HEAD:{f}" if f in conflicted else f":{f}", check=False)
        if r.returncode == 0 and not re.search("[\0\ufffd]", r.stdout):  # not a zip or an image
            texts[f] = r.stdout
    original = dict(texts)
    placed, deferred, moved_to, near = 0, 0, set(), []
    for old, new, header in fork_hunks(path):
        if old == new:
            continue
        if import_only(old, new, header):
            deferred += 1
            continue
        hit = None
        for o2, n2 in fuzzed(old, new):
            for k in RELOCATE_SHIFTS:
                so, sn = shifted(o2, k), shifted(n2, k)
                if so is None:
                    continue
                needle = "\n".join(so) + "\n"
                found = [(f, t.count(needle)) for f, t in texts.items() if t and needle in t]
                if found:
                    if len(found) == 1 and found[0][1] == 1:
                        hit = (found[0][0], needle, "\n".join(sn) + "\n")
                    break
            if hit:
                break
        if not hit:
            near.append((old, new))
            continue
        f, needle, repl = hit
        if f != path and f in conflicted:
            return None
        texts[f] = texts[f].replace(needle, repl)
        placed += 1
        if f != path:
            moved_to.add(f)
    for old, new in near:  # last: conflict markers would break the exact matches
        merged = merge_near(old, new, texts)
        if not merged or merged[0] != path and merged[0] in conflicted:
            return None
        texts[merged[0]] = merged[1]
        placed += 1
        if merged[0] != path:
            moved_to.add(merged[0])
    if not moved_to:
        return None  # nothing moved: an ordinary conflict, for the hunk resolver
    for f, t in texts.items():
        if t is None or (f != path and t == original[f]):
            continue
        open(os.path.join(WORK, f), "w", encoding="utf-8").write(t)
        git("add", "--", f)
    if texts[path] is None:
        git("rm", "-q", "--cached", "--ignore-unmatch", "--", path)
        try:
            os.remove(os.path.join(WORK, path))
        except FileNotFoundError:
            pass
    return {"files": [path, *sorted(moved_to)], "placed": placed, "deferred": deferred,
            "conflicts": sorted(f for f in {path, *moved_to} if texts[f] and conflict_markers(f))}


def refactor_steps(old_base, up, fork):
    """Upstream targets to rebase onto in order: just before and at each refactor commit, then upstream's tip."""
    if STEP_LINES <= 0:
        return [up]
    fork_files = set(out("diff", "--name-only", old_base, fork).splitlines())
    big = []
    for i, c in enumerate(out("rev-list", "--reverse", "--first-parent", f"{old_base}..{up}").split()):
        gone = 0
        for row in out("show", "--format=", "--numstat", "--first-parent", c).splitlines():
            add, dele, f = (row.split("\t") + ["", "", ""])[:3]
            if f in fork_files and dele.isdigit():
                gone += int(dele)
        if gone >= STEP_LINES:
            big.append((gone, i, c))
    big = sorted(sorted(big, reverse=True)[:MAX_STEPS], key=lambda b: b[1])
    steps = []
    for _, _, c in big:
        for target in (out("rev-parse", f"{c}^"), c):
            if target != old_base and target not in steps:
                steps.append(target)
    return steps + ([up] if up not in steps else [])


# --- Type check after the rebase: moved code leaves imports pointing at old files and names upstream renamed.
# Unknown names with exactly one export in the repo get their import added in code; the rest go to the repair
# model, one file at a time, for at most REPAIR_ROUNDS rounds. pnpm check and the regression suite still gate it.
REPAIR_ROUNDS = int(os.environ.get("MARINARA_REBASE_REPAIR_ROUNDS", "3"))
REPAIR_MAX_FILES = int(os.environ.get("MARINARA_REBASE_REPAIR_MAX_FILES", "8"))  # per round
# What the local model can't settle goes to Claude on Ben's subscription, never to NanoGPT: coding burned the weekly
# tokens Erin's agents run on (2026-12-23). An alias, so it follows the newest Sonnet. Empty turns the fallback off.
FALLBACK_MODEL = os.environ.get("MARINARA_REBASE_FALLBACK_MODEL", "sonnet")
FALLBACK_TIMEOUT = int(os.environ.get("MARINARA_REBASE_FALLBACK_TIMEOUT", "300"))
CLAUDE_BIN = os.environ.get("MARINARA_REBASE_CLAUDE_BIN", "/home/bah/.npm-global/bin/claude")
TYPECHECK = {
    "engine": [["pnpm", "build:shared"], ["pnpm", "--filter", "@marinara-engine/server", "exec", "tsc", "--noEmit"],
               ["pnpm", "--filter", "@marinara-engine/client", "exec", "tsc", "--noEmit"]],
}
TS_ERROR = re.compile(r"^(?:\S+\s+)?(\S+?\.[cm]?tsx?)\((\d+),(\d+)\): error (TS\d+): (.*)$")
REPAIR_SYSTEM = """You fix TypeScript errors left in a repository after a fork's commits were rebased onto a newer upstream.
Upstream moved code between files and renamed things; the fork's changes were carried over, but imports and names may still point at the old places.
Fix only the listed errors, with the smallest edits. Keep both upstream's code and the fork's changes. Never delete fork behaviour to silence an error.
Reply with edits only, each in this exact form (SEARCH must match the file exactly, once):
<<<EDIT>>>
<<<SEARCH>>>
exact existing lines
<<<REPLACE>>>
replacement lines
<<<END>>>"""


def fallback_ready():
    return bool(FALLBACK_MODEL) and os.path.exists(CLAUDE_BIN)


def claude_command(*args):
    """Claude Code without Ben's settings, hooks, CLAUDE.md or MCP servers, and an environment that can't switch it
    from his subscription to an API key."""
    return ([CLAUDE_BIN, "-p", "--model", FALLBACK_MODEL, "--setting-sources", "", "--strict-mcp-config",
             "--no-session-persistence", *args],
            {k: v for k, v in ENV.items() if not k.startswith(("ANTHROPIC_", "CLAUDE"))})


def call_fallback_llm(messages):
    """One Claude reply without tools. Returns (content, usage, finish reason), like call_local_llm."""
    system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
    turns = [m for m in messages if m["role"] != "system"]
    prompt = turns[0]["content"] if len(turns) == 1 else "\n\n".join(
        f"<{m['role']}_turn>\n{m['content']}\n</{m['role']}_turn>" for m in turns) + "\n\nAnswer the last user turn."
    cmd, env = claude_command("--tools", "", "--system-prompt", system, "--output-format", "json")
    try:
        r = subprocess.run(cmd, cwd=CACHE, env=env, input=prompt, capture_output=True, text=True, timeout=FALLBACK_TIMEOUT)
        data = json.loads(r.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired) as e:
        raise Outage(f"Claude ({FALLBACK_MODEL}) gave no answer: {str(e)[-300:]}")
    if data.get("is_error"):  # a used-up limit or an expired login: the next run tries the same inputs again
        raise Outage(f"Claude ({FALLBACK_MODEL}): {str(data.get('result'))[-300:]}")
    return data.get("result") or "", data.get("usage") or {}, data.get("stop_reason") or ""


def fix_import_paths(errors):
    """Deterministic fixes for imports that point at the old place: a name a module no longer exports moves to the
    one file in the same package (or shared) that does; a module path that no longer exists is repointed to the
    one file with that basename. Returns the files changed."""
    changed = set()
    for f, line, code, msg in errors:
        text = read_if_exists(f) if f else None
        if text is None:
            continue
        m = re.match(r"Module '\"([^\"]+)\"' has no exported member '([\w$]+)'", msg) if code in ("TS2305", "TS2724") else None
        if m:
            spec, name = m[1], m[2]
            pkg = "/".join(f.split("/")[:2])
            sites = [x for x in export_sites(name) if x[0].startswith((pkg + "/", "packages/shared/")) and x[0] != f]
            stmt = re.search(r'import\s+(type\s+)?\{([^}]*)\}\s*from\s*"' + re.escape(spec) + r'";\n?', text)
            if len(sites) != 1 or not stmt or import_spec(f, sites[0][0]) == spec:
                continue
            names = [n.strip() for n in stmt[2].split(",") if n.strip()]
            kept = [n for n in names if re.sub(r"^type\s+", "", n).split(" as ")[0].strip() != name]
            if len(kept) == len(names):
                continue
            new = render_import((spec, bool(stmt[1])), kept) if kept else ""
            new += render_import((import_spec(f, sites[0][0]), sites[0][1]), [name])
            text = text[:stmt.start()] + new + text[stmt.end():]
        elif code == "TS6133" and re.match(r"'([\w$]+)' is declared but its value is never read", msg):
            name = re.match(r"'([\w$]+)'", msg)[1]  # an import left over from moved code
            for stmt in IMPORT_STMT.finditer(text):  # by name: earlier fixes to the file have moved the reported lines
                names = [n.strip() for n in (stmt[2] or "").split(",") if n.strip()]
                kept = [n for n in names if re.sub(r"^type\s+", "", n).split(" as ")[-1].strip() != name]
                if len(kept) == len(names):
                    continue
                text = text[:stmt.start()] + (render_import((stmt[4], bool(stmt[1])), kept) if kept else "") + text[stmt.end():]
                break
            else:
                continue
        else:
            m = re.match(r"Cannot find module '([^']+)'", msg) if code == "TS2307" else None
            if not m or not m[1].startswith("."):
                continue
            base = os.path.basename(re.sub(r"\.(js|ts|tsx)$", "", m[1]))
            pkg = "/".join(f.split("/")[:2])
            hits = [x for x in out("ls-files", "--", f"{pkg}/src").splitlines()
                    if re.search(rf"/{re.escape(base)}\.tsx?$", x)] if base != "index" else []
            if len(hits) != 1:
                continue
            new_spec = import_spec(f, hits[0])
            new_text = text.replace(f'"{m[1]}"', f'"{new_spec}"')
            if new_text == text:
                continue
            text = new_text
        open(os.path.join(WORK, f), "w", encoding="utf-8").write(text)
        changed.add(f)
    return changed


def type_errors():
    """[(file relative to WORK, line, code, message)] from every type-check command; [] when all pass."""
    errors = []
    cmds = TYPECHECK.get("engine" if PROFILE["label"] == "Marinara" else "", [])
    check = lambda cmd: subprocess.run(cmd, cwd=WORK, env=ENV, capture_output=True, text=True, timeout=1800)
    with concurrent.futures.ThreadPoolExecutor() as pool:  # the shared build first; server and client only read it
        results = [check(c) for c in cmds[:1]] + list(pool.map(check, cmds[1:]))
    for cmd, r in zip(cmds, results):
        if r.returncode == 0:
            continue
        pkg = cmd[cmd.index("--filter") + 1].split("/")[-1] if "--filter" in cmd else ""
        found = len(errors)
        for row in (r.stdout + r.stderr).splitlines():
            m = TS_ERROR.match(row.strip())
            if not m:
                continue
            f = m[1]
            if not os.path.exists(os.path.join(WORK, f)) and pkg:
                f = os.path.normpath(os.path.join("packages", pkg, f))
            errors.append((f, int(m[2]), m[4], m[5]))
        if len(errors) == found:
            errors.append(("", 0, "CMD", f"{' '.join(cmd)} failed: {(r.stdout + r.stderr).strip()[-600:]}"))
    return list(dict.fromkeys(errors))


def export_sites(name):
    """Files that export name: (file, is_type)."""
    pat = rf"export\s+(declare\s+)?(async\s+)?(function\*?|const|let|class|type|interface|enum|abstract class)\s+{re.escape(name)}\b"
    r = git("grep", "-l", "-E", pat, "--", "packages/*/src/*", check=False)
    sites = []
    for f in r.stdout.split():
        text = read_if_exists(f) or ""
        is_type = bool(re.search(rf"export\s+(?:declare\s+)?(?:type|interface)\s+{re.escape(name)}\b", text))
        sites.append((f, is_type))
    return sites


def import_spec(importer, target):
    if target.startswith("packages/shared/"):
        return "@marinara-engine/shared"
    rel = os.path.relpath(re.sub(r"\.tsx?$", ".js", target), os.path.dirname(importer))
    return rel if rel.startswith(".") else "./" + rel


def add_missing_imports(errors):
    """Adds `import { X }` where X is unknown in a file and exactly one file in the same package (or shared)
    exports it. Returns the files changed."""
    changed = set()
    for f, _, code, msg in errors:
        m = re.match(r"Cannot find name '([\w$]+)'", msg) if code in ("TS2304", "TS2552") else None
        if not m or not f:
            continue
        pkg = "/".join(f.split("/")[:2])
        sites = [s for s in export_sites(m[1]) if s[0].startswith((pkg + "/", "packages/shared/")) and s[0] != f]
        if not sites:  # moved into a file that keeps it to itself: export it, when only one file can be meant
            private = rf"^(async function|function|const|class|type|interface) {re.escape(m[1])}\b"
            holders = [h for h in git("grep", "-l", "-E", private, "--", f"{pkg}/src/*", check=False).stdout.split() if h != f]
            if len(holders) == 1:
                held = re.sub(private, lambda d: "export " + d[0], read_if_exists(holders[0]) or "", count=1, flags=re.M)
                open(os.path.join(WORK, holders[0]), "w", encoding="utf-8").write(held)
                changed.add(holders[0])
                sites = export_sites(m[1])
        if len(sites) != 1:
            continue
        target, is_type = sites[0]
        text = read_if_exists(f)
        spec = import_spec(f, target)
        if text is None or re.search(rf"\b{re.escape(m[1])}\b[^\n]*\n?[^\n]*from \"{re.escape(spec)}\"", text):
            continue
        same = re.search(r'import\s+' + ("type\\s+" if is_type else "") + r'\{([^}]*)\}\s*from\s*"' + re.escape(spec) + r'";\n?', text)
        if same:  # one statement per module: add the name to the one already there
            names = [n.strip() for n in same[1].split(",") if n.strip()] + [m[1]]
            text = text[:same.start()] + render_import((spec, is_type), names) + text[same.end():]
            open(os.path.join(WORK, f), "w", encoding="utf-8").write(text)
            changed.add(f)
            continue
        rows = text.splitlines(keepends=True)
        last = max([i for i, row in enumerate(rows) if re.match(r'^(import\b|\}\s*from\s|} from )', row) or
                    re.search(r'from "[^"]+";\s*$', row) and not row.startswith(" ")] or [-1])
        rows.insert(last + 1, f'import {"type " if is_type else ""}{{ {m[1]} }} from "{spec}";\n')
        open(os.path.join(WORK, f), "w", encoding="utf-8").write("".join(rows))
        changed.add(f)
    return changed


def apply_edits(f, reply):
    text = read_if_exists(f) or ""
    edits = re.findall(r"<<<SEARCH>>>\n(.*?)<<<REPLACE>>>\n(.*?)<<<END>>>", reply, re.S)
    for search, replace in edits:
        if text.count(search) != 1:
            return 0
        text = text.replace(search, replace)
    if edits:
        open(os.path.join(WORK, f), "w", encoding="utf-8").write(text)
    return len(edits)


def fit_node_import_list():
    """Fits the list to upstream's node-imports check: drops entries for files that moved or stopped importing Node,
    and adds files whose fork code needs it. Returns the files changed."""
    path = "scripts/server-node-imports.txt"
    if not os.path.exists(os.path.join(WORK, "scripts/check-node-imports.mjs")) or not os.path.exists(os.path.join(WORK, path)):
        return set()
    r = subprocess.run(["node", "scripts/check-node-imports.mjs"], cwd=WORK, env=ENV, capture_output=True, text=True, timeout=600)
    gone = set(re.findall(r'"([^"]+)" is gone or no longer imports', r.stdout + r.stderr))
    new = set(re.findall(r"^(\S+): imports \S+ but is not in", r.stdout + r.stderr, re.M))
    if not gone and not new:
        return set()
    rows = sorted((set((read_if_exists(path) or "").splitlines()) - gone) | new, key=lambda row: row.encode())
    open(os.path.join(WORK, path), "w", encoding="utf-8").write("".join(row + "\n" for row in rows))
    return {path}


def format_fork_files(base):
    """Runs Prettier over the source files the fork changes, as each repo's check wants it. Returns the files changed."""
    agents = PROFILE["label"] == "Marinara-Agents"
    wanted = re.compile(r"(packages/.+/src|scripts|tests)/.+\.(js|mjs|tsx?)" if agents else r"packages/.+\.tsx?")
    files = [f for f in out("diff", "--name-only", "--diff-filter=d", base).splitlines() if wanted.fullmatch(f)]
    if not files:
        return set()
    before = {f: read_if_exists(f) for f in files}
    subprocess.run([*(["npx"] if agents else ["pnpm", "exec"]), "prettier", "--write", *files], cwd=WORK, env=ENV, capture_output=True, timeout=600)
    return {f for f in files if read_if_exists(f) != before[f]}


def repair_types(log):
    """Runs the type check and fixes what it finds. Returns the errors left ([] when clean) and the files changed."""
    changed, started, turns = set(), time.time(), 0
    errors = type_errors()
    model_rounds, rounds, seen = 0, 0, []
    while model_rounds < REPAIR_ROUNDS and rounds < REPAIR_ROUNDS + 10:  # + 10: import-only rounds, bounded
        rounds += 1
        if not errors or any(code == "CMD" for _, _, code, _ in errors):
            break
        seen.append(set(errors))
        # Import fixes that bring back an error set already seen are going in circles: the model's turn.
        fixed = add_missing_imports(errors) | fix_import_paths(errors) if seen.count(seen[-1]) == 1 else set()
        if not fixed:
            model_rounds += 1
            by_file = {}
            for e in errors:
                by_file.setdefault(e[0], []).append(e)
            for f, errs in list(by_file.items())[:REPAIR_MAX_FILES]:
                rows = (read_if_exists(f) or "").splitlines()
                shown = sorted({n for _, line, _, _ in errs for n in range(max(1, line - 25), min(len(rows), line + 25) + 1)})
                excerpt, prev = [], 0
                for n in shown:
                    if n != prev + 1:
                        excerpt.append("...")
                    excerpt.append(f"{n:>5} | {rows[n - 1]}"); prev = n
                hints = []
                for _, _, code, msg in errs:
                    m = re.search(r"'([\w$]+)'", msg)
                    if m and code in ("TS2304", "TS2552", "TS2305", "TS2724", "TS2614"):
                        sites = export_sites(m[1])[:5]
                        if sites:
                            hints.append(f"- {m[1]} is exported by: " + ", ".join(f"{s} (import as \"{import_spec(f, s)}\")" for s, _ in sites))
                fork_diff = git("diff", f"{UPSTREAM_RANGE[1] or 'HEAD'}", "HEAD", "--", f, check=False).stdout[:5000]
                prompt = "\n".join([f"File: {f}", "", "Errors:", *[f"- line {line}: {code} {msg}" for _, line, code, msg in errs],
                                    "", "Where the unknown names are exported:" if hints else "", *hints, "",
                                    "The fork's changes to this file relative to upstream (unified diff):", fork_diff or "(none)",
                                    "", "File excerpt (line numbers are not part of the file):", *excerpt])
                before = read_if_exists(f)
                # The local model has the first round; errors its edits leave, or that it can't edit, go to Claude.
                askers = [(OPENCODE_MODEL, lambda m: call_local_llm(m, OPENCODE_MODEL))] if model_rounds == 1 and not LOCAL_OUTAGE else []
                for name, ask in askers + ([(FALLBACK_MODEL, call_fallback_llm)] if fallback_ready() else []):
                    turns += 1
                    try:
                        reply, usage, _ = ask([{"role": "system", "content": REPAIR_SYSTEM}, {"role": "user", "content": prompt}])
                    except Exception as e:
                        reply, usage = "", {"error": str(e)}
                        if name == OPENCODE_MODEL and isinstance(e, Outage):
                            LOCAL_OUTAGE.append(str(e))
                    with open(CLAUDE_LOG, "a", encoding="utf-8") as logf:
                        logf.write(json.dumps({"repair": f, "model": name, "errors": len(errs), "usage": usage, "reply": reply[-3000:]}) + "\n")
                    if apply_edits(f, reply) and not validate_resolved_file(f):
                        fixed.add(f)
                        break
                    if before is not None:  # an edit that broke the syntax must not stand
                        open(os.path.join(WORK, f), "w", encoding="utf-8").write(before)
        if not fixed:
            break
        changed |= fixed
        errors = type_errors()
    if changed:
        subprocess.run(["pnpm", "exec", "prettier", "--write", *sorted(changed)], cwd=WORK, env=ENV, capture_output=True, timeout=600)
        log.append({"files": sorted(changed), "commit": "type check after the rebase", "hunks": 0,
                    "secs": round(time.time() - started), "turns": turns,
                    "summary": f"Fixed type errors in {len(changed)} file(s) ({OPENCODE_MODEL}, then Claude, for what imports alone did not fix)."
                               + (f" {len(errors)} error(s) left." if errors else ""),
                    "diff": git("diff", "--", *sorted(changed), check=False).stdout[-20000:]})
    return errors, changed


# --- Test repair: when only a few regressions fail after the rebase, the local model in an OpenCode sandbox, then
# Claude with the same limits, finds out why and fixes them. pnpm check and the whole suite then run again; test edits are a commit of their own, shown in the report.
TEST_REPAIR_MAX = int(os.environ.get("MARINARA_REBASE_TEST_REPAIR_MAX", "0"))  # most failing files it takes on; 0: off
TEST_REPAIR_STEPS = int(os.environ.get("MARINARA_REBASE_TEST_REPAIR_STEPS", "40"))
TEST_REPAIR_TIMEOUT = int(os.environ.get("MARINARA_REBASE_TEST_REPAIR_TIMEOUT", "1200"))
TEST_REPAIRED = "TEST REPAIR"
TEST_DIR = "scripts/regressions/"
REPAIRABLE = re.compile(r"packages/[^/]+/src/.+|scripts/regressions/.+")
TEST_REPAIR_RULES = [("*", "*", "deny"), ("read", "*", "allow"), ("glob", "*", "allow"), ("grep", "*", "allow"),
                     ("read", "*.env*", "deny"), ("edit", "packages/*/src/*", "allow"), ("edit", f"{TEST_DIR}*", "allow"),
                     *(("shell", f"git {c} *", "allow") for c in ("status", "diff", "log", "show", "grep", "blame")),
                     ("shell", f"node scripts/run-regressions.mjs --filter {TEST_DIR}*", "allow"),
                     ("shell", "pnpm build:shared", "allow"), ("external_directory", "*", "deny")]
TEST_REPAIR_PROMPT = """This repository is a fork whose commits were just rebased onto a newer upstream. The build and type check pass, but these regression files fail:
{files}

Find the cause, then fix it with the smallest edit.
- Upstream is commit {upstream}. `git diff {upstream} HEAD -- <path>` shows what the fork changes in a file; `git log {old}..{upstream} -- <path>` shows what upstream did since the last rebase.
- First work out which side is wrong. If the fork's code broke, or upstream changed something the fork's code relied on, fix the code under packages/*/src. If the fork changes a behaviour or default on purpose and the test assumes upstream's, set up that one test so it checks the same thing as before under the fork's behaviour.
- Never weaken a test: no removed or loosened assertions, no skipped cases, no longer timeouts to hide a failure. Never remove or disable a fork feature.
- You can edit only packages/*/src and {tests}. Shell commands are limited to git status/diff/log/show/grep/blame, `pnpm build:shared` (needed after an edit in packages/shared), and one plain command per call, no pipes:
  node scripts/run-regressions.mjs --filter <test file>
- You have {steps} steps, and each tool call takes one. Make your edit within the first {half}: once you can name the cause, stop reading and fix it.
- Run each failing file again after your edit. If you can't find a proper fix, undo your edits and say what you found.
Finish with two or three plain sentences: the cause, and what you changed.

Test output (the end of each file's run):
{output}"""


def failed_regressions(tail):
    """The failing files named at the end of a suite's output, or [] when it names fewer than it counts."""
    files = re.findall(r"^Regression not passed \([^)]*\): (\S+)$", tail, re.M)
    count = re.search(r"^Regression summary: .*?(\d+) failed", tail, re.M)
    return files if count and int(count[1]) == len(files) else []


def assertions(code):
    """Every assert call in code with its arguments, whitespace aside. ponytail: a bracket inside a string can end a
    call early or late; the text still has to match, so a changed one shows. Loosened helpers and setup do not."""
    found = collections.Counter()
    for m in re.finditer(r"\bassert\b(?:\.\w+)*\s*\(", code):
        depth, end = 1, m.end()
        while depth and end < len(code):
            depth += {"(": 1, ")": -1}.get(code[end], 0)
            end += 1
        found[re.sub(r",(?=\))", "", re.sub(r"\s+", "", code[m.start():end]))] += 1
    return found


def refused_test_edits(paths):
    """Why the model's edits can't be taken, or None."""
    outside = [p for p in paths if not REPAIRABLE.fullmatch(p)]
    if outside:
        return f"it changed files it may not touch: {', '.join(outside)}"
    for p in paths:
        old, new = git("show", f"HEAD:{p}", check=False).stdout, read_if_exists(p)
        if new is None:
            return f"it deleted {p}"
        if p.startswith(TEST_DIR):
            # The local model made a case pass by turning "done is the last event" into "there is a done" (2026-12-23).
            lost = assertions(old) - assertions(new)
            if lost:
                return f"it removed or changed an assertion in {p}: {next(iter(lost))[:200]}"
            if len(re.findall(r"\bskip\b", new)) > len(re.findall(r"\bskip\b", old)):
                return f"it added a skip in {p}"
    return None


def repair_tests(files, old_base, upstream, log):
    """Lets a model fix a few failing regressions. True when they pass and the edits are committed; otherwise the tree
    is as it was. The second value says what happened, for the report."""
    started = time.time()
    rerun = lambda f: run(["node", "scripts/run-regressions.mjs", "--isolated", "--filter", f], 900)
    with concurrent.futures.ThreadPoolExecutor() as pool:
        first = dict(zip(files, pool.map(rerun, files)))
    failing = {f: tail for f, (ok, tail) in first.items() if not ok}
    if not failing:
        return False, f"{TEST_REPAIRED} not needed: {', '.join(files)} passed when run again, so the failure is not a steady one."
    # The local provider is the one every other agent run uses; only the permissions and the step limit differ.
    local = json.loads(os.environ["OPENCODE_CONFIG_CONTENT"])["provider"]["llama-backend"]
    config = {"providers": {"llama-backend": {"name": local["name"], "package": "@opencode/ai/providers/openai-compatible",
                                              "settings": local["options"],
                                              "models": {k: {"name": v["name"], "limit": v["limit"]} for k, v in local["models"].items()}}},
              "permissions": [{"action": a, "resource": r, "effect": e} for a, r, e in TEST_REPAIR_RULES],
              "agents": {"build": {"steps": TEST_REPAIR_STEPS}}}
    opencode = ([OPENCODE_BIN, "run", "--standalone", "--archived", "--auto", "--format", "json", "--model", OPENCODE_MODEL,
                 "--title", "nightly test repair"], dict(agent_env(), OPENCODE_CONFIG_CONTENT=json.dumps(config)))
    claude = claude_command("--output-format", "stream-json", "--verbose", "--max-turns", str(TEST_REPAIR_STEPS), "--permission-mode", "dontAsk",
                            "--tools", "Read,Grep,Glob,Edit,Bash", "--allowedTools", "Read(./**)", "Grep", "Glob", "Edit(packages/*/src/**)",
                            f"Edit({TEST_DIR}**)", *(f"Bash({r})" for a, r, _ in TEST_REPAIR_RULES if a == "shell"),
                            "--disallowedTools", "Read(**/.env*)")
    tries = ([] if LOCAL_OUTAGE else [(OPENCODE_MODEL, *opencode)]) + ([("Claude " + FALLBACK_MODEL, *claude)] if fallback_ready() else [])
    prompt = TEST_REPAIR_PROMPT.format(files="\n".join(f"- {f}" for f in failing), upstream=upstream[:12], old=old_base[:12],
                                       tests=TEST_DIR, steps=TEST_REPAIR_STEPS, half=TEST_REPAIR_STEPS // 2, output="\n\n".join(f"{f}:\n{t}" for f, t in failing.items()))
    head, turns, used, said, changed, why, name = out("rev-parse", "HEAD"), 0, 0, "", set(), "no model is available", ""
    for name, cmd, env in tries:
        git("reset", "-q", "--hard", head)  # the second model starts clean, not from the first one's wrong turn
        git("clean", "-fdq")
        turns, used, said, why = 0, 0, "", None
        p = subprocess.Popen(["bash", "-c", 'cd -- "$1" && shift && exec "$@"', "marinara-rebase", WORK, *cmd], cwd=WORK, env=env,
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
        try:
            events = p.communicate(prompt, timeout=TEST_REPAIR_TIMEOUT)[0]
        except subprocess.TimeoutExpired:
            os.killpg(p.pid, signal.SIGKILL)
            events, why = p.communicate()[0], f"it did not finish within {TEST_REPAIR_TIMEOUT // 60} minutes"
        with open(CLAUDE_LOG, "a", encoding="utf-8") as logf:
            logf.write(json.dumps({"test_repair": list(failing), "model": name}) + "\n" + events)
        for line in events.splitlines():
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if not isinstance(ev, dict):
                continue
            part = ev.get("part") or {}
            if ev.get("type") == "text":
                said = part.get("text") or said
            elif ev.get("type") == "step_finish":
                turns += 1
                tokens = part.get("tokens") or {}
                used += (tokens.get("input") or 0) + ((tokens.get("cache") or {}).get("read") or 0)
            elif ev.get("type") == "result":  # Claude Code's last line
                said, turns, usage = ev.get("result") or said, ev.get("num_turns") or 0, ev.get("usage") or {}
                used = sum(usage.get(k) or 0 for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
        changed = set(filter(None, git("diff", "--name-only", "HEAD").stdout.splitlines()
                             + git("ls-files", "--others", "--exclude-standard").stdout.splitlines()))
        why = why or (None if changed else "it changed nothing") or refused_test_edits(sorted(changed))
        if not why:
            subprocess.run(["pnpm", "exec", "prettier", "--write", *sorted(changed)], cwd=WORK, env=ENV, capture_output=True, timeout=600)
            if any(f.startswith("packages/shared/") for f in changed):
                run(["pnpm", "build:shared"], 900)
            with concurrent.futures.ThreadPoolExecutor() as pool:
                still = [f for f, (ok, _) in zip(failing, pool.map(rerun, failing)) if not ok]
            why = f"{', '.join(still)} still fail(s)" if still else None
        if not why:
            break
    diff = git("diff", "HEAD", check=False).stdout[-20000:]
    summary = (f"{TEST_REPAIRED} by {name} ({turns} turns, {used:,} input tokens): " + (f"not used, {why}." if why else "used.")
               + f" It said:\n\n{said.strip() or '(nothing)'}")
    log.append({"files": sorted(changed) or list(failing), "commit": "test repair after the rebase", "hunks": 0,
                "secs": round(time.time() - started), "turns": turns, "summary": summary, "diff": diff})
    if why:
        git("reset", "-q", "--hard", head)
        git("clean", "-fdq")
        return False, f"{TEST_REPAIRED} not used: {why}."
    git("add", "-A")
    tests = {f for f in changed if f.startswith(TEST_DIR)}
    for what, paths in (("app code", changed - tests), ("TEST EDITS", tests)):
        if paths:
            commit_files(f"nightly: {what} from the test repair after the rebase\n\n{said.strip()}", paths)
    return True, f"{TEST_REPAIRED}: {', '.join(failing)} fixed by {name}, see the report"


UPSTREAM_CHECK_MAX = int(os.environ.get("MARINARA_REBASE_UPSTREAM_CHECK_MAX", "5"))  # most failing files compared; 0: off
UPSTREAM_CHECK_RUNS = int(os.environ.get("MARINARA_REBASE_UPSTREAM_CHECK_RUNS", "3"))


def compare_with_upstream(files, upstream):
    """Runs failing regressions a few times here and on plain upstream, to tell a break the fork causes from upstream's
    own and from a flaky test. Returns (the files only the fork breaks, lines for the report)."""
    plain = f"{CACHE}/upstream"
    shutil.rmtree(plain, ignore_errors=True)
    try:
        git("clone", "-q", "--local", "--no-checkout", WORK, plain, cwd=CACHE)
        git("checkout", "-q", "--detach", upstream, cwd=plain)
        for cmd in (["pnpm", "install", "--prefer-offline", "--frozen-lockfile"], ["pnpm", "build:shared"]):
            ok, tail = run(cmd, 1800, plain)
            if not ok:
                return files, [f"Plain upstream could not be built to compare with: {tail.strip()[-300:]}"]
        broken, lines = [], []
        passes = lambda f, where: sum(run(["node", "scripts/run-regressions.mjs", "--filter", f], 900, where)[0]
                                      for _ in range(UPSTREAM_CHECK_RUNS))
        for f in files:
            ours = passes(f, WORK)
            theirs = passes(f, plain) if os.path.exists(f"{plain}/{f}") else None
            if ours:
                what = "flaky"
            elif theirs is None:
                what = "the fork's own test"
            elif theirs == 0:
                what = "broken in upstream itself"
            else:
                what = "the fork breaks it" if theirs == UPSTREAM_CHECK_RUNS else "flaky in upstream, and the fork may break it too"
            if what in ("the fork's own test", "the fork breaks it"):
                broken.append(f)
            lines.append(f"{f}: {what} (passed {ours} of {UPSTREAM_CHECK_RUNS} here, "
                         + ("not in upstream)" if theirs is None else f"{theirs} of {UPSTREAM_CHECK_RUNS} on plain upstream)"))
        return broken, lines
    finally:
        shutil.rmtree(plain, ignore_errors=True)


def engine_gates():
    """pnpm check, then the full regression suite. Returns (passed, output tail, whether the suite is what failed)."""
    ok, tail = run(["pnpm", "check"], 3600)
    if not ok:
        return False, tail, False
    # Upstream runs its regressions with no client build; with one, unknown API routes answer differently.
    if os.path.exists(f"{WORK}/packages/client/dist/index.html"):
        os.remove(f"{WORK}/packages/client/dist/index.html")
    workers = os.environ.get("MARINARA_REGRESSION_CONCURRENCY")  # caps the workers to run cooler
    # --isolated: pushes share processes between files, so a file that only passes after another shows up here.
    ok, tail = run(["pnpm", "regression", "--", "--isolated"] + (["--concurrency", workers] if workers else []), 3600)
    return ok, tail, not ok


def rebase(onto, model, log):
    lock = set()  # generated files hit by a conflict: upstream's copy now, regenerated after pnpm install
    r = git("rebase", "--empty=drop", onto, check=False)
    for _ in range(1000):  # one pass per stop; a rebase that never advances must not spin all night
        if not os.path.isdir(os.path.join(WORK, ".git/rebase-merge")):
            break
        commit = out("log", "-1", "--format=%s%n%n%b", "REBASE_HEAD")
        RELOCATED_FROM.clear()
        paths = list(filter(None, out("diff", "--name-only", "--diff-filter=U").splitlines()))
        for path in [p for p in paths if p in UNION_LISTS]:
            text = read_if_exists(path) or ""
            rows = [r for r in text.splitlines() if not re.match(r"^(<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>)( |$)", r)]
            rows = sorted(set(r for r in rows if r.strip()), key=lambda r: r.encode())
            open(os.path.join(WORK, path), "w", encoding="utf-8").write("".join(r + "\n" for r in rows))
            git("add", "--", path); paths.remove(path)
        for path in [p for p in paths if p in GENERATED]:  # regenerated afterwards, never by a model
            git("checkout", "--ours", "--", path); git("add", "--", path); lock.add(path)
            paths.remove(path)
        if PROFILE["label"] == "Marinara-Agents":
            touched = {m[1] for m in map(PACKAGE_BUILT.match, out("show", "--format=", "--name-only", "REBASE_HEAD").splitlines()) if m}
            built = {p for p in touched if out("ls-tree", "HEAD", f"packages/{p}/src") or is_ruleset("REBASE_HEAD", p)}  # the others are written by hand
            for path in list(paths):
                m = PACKAGE_BUILT.fullmatch(path)
                if built and path.startswith(("catalog/", "artifacts/")) or m and m[1] in built:
                    git("checkout", "--ours", "--", path); git("add", "--", path); paths.remove(path)
                    lock |= {f"packages/{p}" for p in ([m[1]] if m else built)}
        for path in list(paths):  # code upstream moved: placed by text, never by a model
            started = time.time()
            moved = relocate_moved(path)
            if moved:
                paths.remove(path)
                paths += [f for f in moved["conflicts"] if f not in paths]
                for f in moved["conflicts"]:
                    RELOCATED_FROM.setdefault(f, []).append(path)
                log.append({"files": moved["files"], "commit": commit.splitlines()[0], "hunks": 0,
                            "secs": round(time.time() - started), "turns": 0,
                            "summary": f"Relocated: {moved['placed']} fork hunk(s) placed where upstream moved the code"
                                       + (f"; {moved['deferred']} import hunk(s) left to the type check." if moved["deferred"] else "."),
                            "diff": git("diff", "--cached", "--", *moved["files"], check=False).stdout[-20000:]})
                if moved["conflicts"]:
                    log[-1]["summary"] += f" Upstream edited some of it too: resolved below in {', '.join(moved['conflicts'])}."
        if paths:
            if resolve_stop(paths, commit, model, log):
                git("add", "-u")
            else:
                git("add", "--", *paths)
        r = git("rebase", "--continue", check=False)
    else:
        raise RuntimeError("rebase did not finish after 1000 steps")
    if r.returncode:
        raise RuntimeError(f"rebase failed: {(r.stdout + r.stderr).strip()[-800:]}")
    return lock


# Stop trying newer upstream commits after this long, so the tests and the deploy still fit in the night.
REBASE_MINUTES = int(os.environ.get("MARINARA_REBASE_MINUTES", "60"))
BISECT_TRIES = int(os.environ.get("MARINARA_REBASE_BISECT_TRIES", "6"))


def advance(start, up, model, log):
    """Rebases HEAD from upstream commit start as far towards up as it goes. When a target can't be resolved, HEAD
    returns to the last good one and the commits between the two are bisected, so one conflict only a person can
    settle costs the upstream commits after it, not the night. Returns (upstream commit reached, generated files to
    rebuild, None or what blocked the next commit, whether a model outage was the reason)."""
    lock, reached, give_up = set(), start, time.time() + REBASE_MINUTES * 60

    def attempt(target):
        kept = len(log)
        UPSTREAM_RANGE[:] = [reached, target]
        try:
            lock.update(rebase(target, model, log))
        except Exception as e:
            why = str(e)
            stopped = git("log", "-1", "--format=%h %s", "REBASE_HEAD", check=False).stdout.strip()
            if stopped:
                why += f"\nStopped at fork commit {stopped}"
            git("rebase", "--abort", check=False)
            git("clean", "-fdq")
            del log[kept:]
            return why, isinstance(e, Outage)
        STEPS_TAKEN.append(target)
        return None

    for target in refactor_steps(start, up, "HEAD") if start != up else []:
        if time.time() > give_up:
            return reached, lock, f"ran out of time ({REBASE_MINUTES} minutes) before upstream {target[:9]}", False
        failed = attempt(target)
        if failed is None:
            reached = target
            continue
        between = out("rev-list", "--reverse", "--first-parent", f"{reached}..{target}").split()
        good, bad = -1, len(between) - 1
        for _ in range(BISECT_TRIES):
            if bad - good < 2 or failed[1] or time.time() > give_up:
                break
            mid = (good + bad) // 2
            result = attempt(between[mid])
            if result is None:
                good, reached = mid, between[mid]
            else:
                bad, failed = mid, result
        culprit = out("log", "-1", "--format=%h %s", between[bad])
        where = "Blocked by upstream commit" if bad - good < 2 else f"Blocked by one of {bad - good} upstream commits up to"
        return reached, lock, f"{failed[0]}\n{where} {culprit}", failed[1]
    return reached, lock, None, False


def run(cmd, timeout, cwd=None):
    # Its own process group: corepack runs pnpm as a child that would outlive a timeout and hold the pipe open.
    p = subprocess.Popen(cmd, cwd=cwd or WORK, env=ENV, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
    try:
        text = p.communicate(timeout=timeout)[0]
        return p.returncode == 0, text[-3000:]
    except subprocess.TimeoutExpired:  # it used to escape main() and leave no report at all
        os.killpg(p.pid, signal.SIGKILL)
        return False, f"{' '.join(cmd)} did not finish within {timeout // 60} minutes\n{p.communicate()[0][-2000:]}"


def is_ruleset(rev, package):
    text = git("show", f"{rev}:packages/{package}/manifest.json", check=False).stdout
    return bool(text) and "ruleset" in json.loads(text).get("kind", [])


def write_release_notes(i, new, old_base, fork, upstream):
    """Upstream's changelog with the fork's own release notes on top, under the new version."""
    show = lambda rev, path: git("show", f"{rev}:{path}", check=False).stdout
    notes = f"packages/{i}/CHANGELOG.md"
    known = set((show(upstream, notes) + show(old_base, notes)).splitlines())
    own = [l for l in show(fork, notes).splitlines() if l.startswith("- ") and l not in known]
    title, _, rest = show(upstream, notes).partition("\n## ")
    open(f"{WORK}/{notes}", "w", encoding="utf-8").write(
        f"{title}\n## {new} — {datetime.date.today()}\n\n" + "\n".join(own or ["- Fork changes on top of the upstream release."])
        + (f"\n\n## {rest}" if rest else "\n"))


def rebuild_rulesets(ids, old_base, fork, upstream):
    """Like rebuild_packages, for rulesets: their data files are the source and the manifest holds the version. One
    upstream doesn't have keeps the fork's version; its catalog entry may still have been dropped at a conflict."""
    for i in sorted(ids):
        theirs = git("show", f"{upstream}:packages/{i}/manifest.json", check=False).stdout
        data = [f"packages/{i}/{name}" for name in ("ruleset.json", "catalogs", "locales")]
        if not theirs or not git("diff", "--quiet", upstream, "HEAD", "--", *data, check=False).returncode:
            continue
        path = f"packages/{i}/manifest.json"
        text = read_if_exists(path)
        major, minor, patch = max([int(n) for n in json.loads(t)["version"].split(".")] for t in (theirs, text))
        new = f"{major}.{minor}.{patch + 1}"
        open(f"{WORK}/{path}", "w", encoding="utf-8").write(re.sub(r'(\n  "version": ")[^"]+"', rf'\g<1>{new}"', text, count=1))
        write_release_notes(i, new, old_base, fork, upstream)
    ok, tail = run(["node", RULESET_BUILDER], 900)
    if ok:
        git("add", "-A", "--", "packages", "catalog", "artifacts")
        git("commit", "-q", "-m", f"nightly: {', '.join(sorted(ids))} rebuilt after the rebase", check=False)
    return ok, tail


def rebuild_packages(ids, old_base, fork, upstream):
    """Builds these Agents packages again from the merged sources. A package whose sources now equal upstream's keeps
    upstream's build; the others go out one patch above upstream's version, with the fork's release notes, or the
    instance would see no update and the artifact would share upstream's file name."""
    engine = next((r for r in (f"{PROFILES['engine']['cache']}/repo", PROFILES["engine"]["repo"])  # tonight's rebased one first
                   if os.path.isdir(f"{r}/node_modules") and os.path.exists(f"{r}/packages/client/src/lib/marinara-host-contract.ts")), None)
    show = lambda rev, path: git("show", f"{rev}:{path}", check=False).stdout
    ids = [i for i in sorted(ids) if git("diff", "--quiet", upstream, "HEAD", "--", f"packages/{i}/src", check=False).returncode]
    if not ids:
        return True, ""
    if not engine:
        return False, f"no Engine checkout to build {', '.join(ids)} with"
    changed_tests = [t for t in out("diff", "--name-only", "--diff-filter=AM", upstream, "HEAD", "--", "tests").splitlines()
                     if re.search(r"\.regression\.(ts|mjs)$", t) and any(i in (read_if_exists(t) or "") for i in ids)]
    for i in ids:
        code = read_if_exists(PACKAGE_BUILDER)
        entry = re.compile(r'(\n    id: "' + re.escape(i) + r'",\n(?:    .*\n)*?    version: ")(\d+\.\d+\.\d+)"')
        theirs, ours = entry.search(show(upstream, PACKAGE_BUILDER)), entry.search(code)
        if not theirs or not ours:
            return False, f"{PACKAGE_BUILDER} has no version for {i}"
        number = lambda v: [int(n) for n in v.split(".")]
        major, minor, patch = max(number(theirs[2]), number(ours[2]))
        new = f"{major}.{minor}.{patch + 1}"
        open(f"{WORK}/{PACKAGE_BUILDER}", "w", encoding="utf-8").write(entry.sub(lambda m: f'{m[1]}{new}"', code, count=1))
        write_release_notes(i, new, old_base, fork, upstream)
        for t in changed_tests:
            text = read_if_exists(t)
            open(f"{WORK}/{t}", "w", encoding="utf-8").write(re.sub(r'(manifest\.version, ")' + re.escape(theirs[2]) + '"', rf'\g<1>{new}"', text))
    # The builder deletes zips origin/main no longer lists, and here that is the dev repo's old main. Without the ref
    # it deletes nothing.
    git("update-ref", "-d", "refs/remotes/origin/main")
    build_env = ["env", f"MARINARA_ENGINE_ROOT={engine}", "TZ=Europe/Warsaw"]  # upstream's zone: it dates the zip entries
    ok, tail = run([*build_env, "node", PACKAGE_BUILDER, *ids], 900)
    if ok: ok, tail = run([*build_env, "node", "scripts/typecheck-packages.mjs", *ids], 900)
    for t in changed_tests:
        if ok: ok, tail = run([*build_env, "npx", "tsx", "--tsconfig", "tests/tsconfig.regressions.json", t], 300)
    if ok:
        git("add", "-A", "--", "packages", "catalog", "artifacts", "scripts", "tests")
        git("commit", "-q", "-m", f"nightly: {', '.join(ids)} rebuilt after the rebase", check=False)
    return ok, tail


def deploy():
    """Deploys the scratch clone's HEAD to marinara with the fork's own scripts/marinara-deploy.py, the same path (and
    lock) a manual or agent deploy takes. By commit, not --tree: marinara-ops builds from the dev repo, which has it
    as nightly/rebased by now. Returns one line for the report."""
    script = f"{WORK}/scripts/marinara-deploy.py"
    if not os.path.exists(script):
        return "NOT DEPLOYED: this custom-mods has no scripts/marinara-deploy.py"
    r = subprocess.run(["python3", "-I", script, "deploy", "HEAD", "--until", DEPLOY_CUTOFF,
                        "--retry-seconds", DEPLOY_RETRY_SECONDS], capture_output=True, text=True, timeout=10800)
    lines = (r.stdout + r.stderr).strip().splitlines() or ["NOT DEPLOYED: marinara-deploy.py printed nothing"]
    return lines[-1].split(" ", 1)[-1]  # drop the HH:MM:SS stamp


def publish(fork):
    """Pushes the green scratch clone to origin/custom-mods and moves the dev repo's custom-mods onto it. The push
    is force-with-lease on the origin tip seen now, so a commit pushed meanwhile is never overwritten. Skips (and
    says why) when origin has commits the fork branch lacks or the dev repo's custom-mods moved during the run."""
    git("fetch", "-q", "origin", "custom-mods", cwd=REPO)
    origin = out("rev-parse", "refs/remotes/origin/custom-mods", cwd=REPO)
    if out("rev-parse", "custom-mods", cwd=REPO) != fork:
        return "NOT PUSHED: custom-mods moved while the run was going"
    if git("merge-base", "--is-ancestor", origin, fork, cwd=REPO, check=False).returncode:
        return "NOT PUSHED: origin/custom-mods has commits the local custom-mods lacks"
    new = out("rev-parse", "HEAD")
    url = out("remote", "get-url", "origin", cwd=REPO)
    git("push", "-q", f"--force-with-lease=custom-mods:{origin}", url, f"{new}:refs/heads/custom-mods")
    git("fetch", "-q", "origin", "custom-mods", cwd=REPO)
    # Move the dev repo's branch too, unless that would touch uncommitted edits.
    if out("branch", "--show-current", cwd=REPO) == "custom-mods":
        # --keep carries uncommitted edits along, and refuses when the new commits touch the same files.
        if git("reset", "-q", "--keep", new, cwd=REPO, check=False).returncode:
            return (f"PUSHED {new[:9]} to origin/custom-mods; local custom-mods NOT moved, uncommitted edits are in the way:"
                    " commit or stash them, then run git reset --keep origin/custom-mods")
    else:
        git("branch", "-f", "custom-mods", new, cwd=REPO)
    return f"PUSHED {new[:9]} to origin/custom-mods; not installed, the catalog now offers it"


def format_discord(status, deployed, up, new_up, log, changed, tests):
    lines = status.splitlines()
    first = lines[0] if lines else status
    stopped = next((l.removeprefix("Stopped at fork commit ").strip()
                    for l in lines[1:] if l.startswith("Stopped at fork commit ")), "")

    if first.startswith("REBASE FAILED"):
        emoji, headline = "❌", "REBASE FAILED"
    elif first.startswith("GREEN") and "left out" not in first and not deployed.startswith(("ROLLED", "NOT DEPLOYED", "PUSH FAILED")):
        emoji, headline = "✅", first
    elif first.startswith("GREEN") and "left out" in first:  # "GREEN" hid that the Engine stood still for nights (2026-12-30)
        left = re.search(r"\((\d+) newer commits left out\)", first)
        emoji, headline = "🛑", f"STUCK, needs a fix: {left[1] if left else 'some'} upstream commits not merged"
    else:
        emoji, headline = "⚠️", first

    hunks = sum(h["hunks"] for h in log)
    hunk_str = f"{hunks} hunk(s)" + (f" across {len(log)} commit(s)" if log else "")

    bullets = [
        f"• **Upstream:** {new_up} new commits (`upstream/staging` @ `{up[:9]}`)",
        f"• **Model-resolved:** {hunk_str}",
        f"• **Fork commits changed:** {len(changed)}",
    ]
    dropped = [l[2:] for h in log for l in h["summary"].splitlines() if DROPPED_EDIT in l]
    if dropped:
        bullets.append(f"• **Fork edits dropped with upstream's deleted code:** {len(dropped)}, listed in the report")
    review = sum(REVIEW_MERGE in l for h in log for l in h["summary"].splitlines())
    if review:
        bullets.append(f"• **Merges to check:** {review}, marked CHECK THIS MERGE in the report")
    bullets += [f"• **{h['summary'].splitlines()[0].split(' It said:')[0]}** The edits are in the report"
                for h in log if h["summary"].startswith(TEST_REPAIRED)]
    if deployed:
        bullets.append(f"• **Deploy:** {deployed}")
    if stopped:
        bullets.append(f"• **Stopped at:** `{stopped}`")
    bullets += [f"• **{l}**" for l in lines[1:] if l.startswith("Blocked by ")]

    parts = [f"{emoji} **{PROFILE['label']}: Nightly Rebase — {headline}**", "", "\n".join(bullets)]

    if first.startswith("REBASE FAILED:"):
        detail = first.removeprefix("REBASE FAILED:").strip()
        if " on " in detail and ", " in detail.split(" on ", 1)[1]:
            prefix, files = detail.split(" on ", 1)
            detail = f"{prefix} on:\n" + "\n".join(f"  {f.strip()}" for f in files.split(",") if f.strip())
        parts += ["", "📄 **Failure Details:**", f"```\n{detail}\n```"]
    elif tests and ("TESTS FAIL" in first or "INSTALL FAILED" in first):
        tail_lines = [l for l in tests.strip().splitlines() if l.strip()][-10:]
        snippet = "\n".join(tail_lines)
        if len(snippet) > 600:
            snippet = "…\n" + snippet[-600:]
        parts += ["", "🧪 **Test Output (tail):**", f"```\n{snippet}\n```"]

    parts += ["", f"*(Report: `{REPORT}`)*"]
    msg = "\n".join(parts)
    if len(msg) > 1950:
        msg = msg[:1940] + ("\n```" if msg[:1940].count("```") % 2 else "") + "\n…"
    return msg


def discord(text):
    try:
        hook = next((l.split("=", 1)[1].strip() for l in open(f"{ROOT_DIR}/.env", errors="ignore")
                     if l.startswith("DISCORD_WEBHOOK_URL=")), None)
        if hook:
            urllib.request.urlopen(urllib.request.Request(hook, data=json.dumps({"content": text}).encode(),
                                   headers={"Content-Type": "application/json", "User-Agent": "DiscordBot (https://gitlab.com/bah-infra/bah-nixos, 1.0)"}), timeout=20)
    except Exception as e:  # the report file is the record; a missed ping isn't worth failing the unit
        print(f"discord: {e}", file=sys.stderr)


def main():
    git("fetch", "-q", "upstream", "staging", cwd=REPO)
    up, fork = out("rev-parse", "upstream/staging", cwd=REPO), out("rev-parse", "custom-mods", cwd=REPO)
    prepared_base, prepared = prepared_rebase(up, fork)
    inputs = " ".join([up, fork] + ([prepared] if prepared else []))
    if "--force" not in sys.argv and os.path.exists(STATE) and open(STATE).read().strip() == inputs:
        print("upstream/staging and custom-mods unchanged since the last run"); return 0
    new_up = int(out("rev-list", "--count", f"{fork}..{up}", cwd=REPO))
    if not new_up:
        print("custom-mods already contains upstream/staging"); open(STATE, "w").write(inputs); return 0

    shutil.rmtree(WORK, ignore_errors=True)
    os.makedirs(CACHE, exist_ok=True)
    git("clone", "-q", "--local", "--no-checkout", REPO, WORK, cwd=CACHE)
    if os.path.isdir(NIGHTLY_RR_CACHE):
        shutil.copytree(NIGHTLY_RR_CACHE, f"{WORK}/.git/rr-cache", dirs_exist_ok=True)
    if os.path.isdir(f"{REPO}/.git/rr-cache"):
        shutil.copytree(f"{REPO}/.git/rr-cache", f"{WORK}/.git/rr-cache", dirs_exist_ok=True)
    for k, v in {"rerere.enabled": "true", "rerere.autoupdate": "true", "merge.conflictStyle": "diff3",
                 "core.hooksPath": "/dev/null", "user.name": "nightly-rebase", "user.email": "nightly-rebase@localhost"}.items():
        git("config", k, v)
    git("fetch", "-q", REPO, "+refs/remotes/upstream/staging:refs/remotes/upstream/staging")  # not in a --local clone
    git("checkout", "-q", "--detach", fork)
    old_base = out("merge-base", fork, up)

    open(CLAUDE_LOG, "w", encoding="utf-8").close()
    log, status, tests, deployed, model = [], "", "", "", OPENCODE_MODEL
    outage, reached, blocked = False, old_base, None
    try:
        if prepared:
            git("fetch", "-q", REPO, prepared)
            git("merge-base", "--is-ancestor", prepared_base, prepared)
            git("checkout", "-q", "--detach", prepared)
        reached, lock, blocked, outage = advance(prepared_base or old_base, up, model, log)
        if reached == old_base:
            status = f"REBASE FAILED: {blocked}"
    except Exception as e:
        status = f"REBASE FAILED: {e}"
    if not status:
        if PROFILE["label"] == "Marinara-Agents":
            ok, tail = run(["npm", "ci", "--prefer-offline"], 1800)
        else:
            ok, tail = run(["pnpm", "install", "--prefer-offline"] + ([] if "pnpm-lock.yaml" in lock else ["--frozen-lockfile"]), 1800)
        installed = ok
        packages = {p for p in lock if p.startswith("packages/")}
        lock -= packages
        if ok and PROFILE["label"] == "Marinara-Agents" and (fixed := format_fork_files(reached)):
            commit_files("nightly: format fixes after the rebase", fixed)
        if ok and packages:
            ids = {p.split("/")[1] for p in packages}
            rulesets = {i for i in ids if is_ruleset("HEAD", i)}
            if rulesets:  # first: the feature builder refuses a catalog whose ruleset entries are behind their changelogs
                ok, tail = rebuild_rulesets(rulesets, old_base, fork, reached)
            if ok:
                ok, tail = rebuild_packages(ids - rulesets, old_base, fork, reached)
        if PROFILE["label"] == "Marinara":  # also when merged without a conflict: two sides' edits can still be stale
            lock |= {p for p, cmd in GENERATED.items() if cmd and os.path.exists(os.path.join(WORK, p))}
        for path in sorted(lock):
            if ok and GENERATED[path]:
                ok, tail = run(GENERATED[path], 1800)
        if ok and lock:  # commit them, so the tree that's tested is the one that gets recorded and deployed
            commit_files(f"nightly: {', '.join(sorted(lock))} regenerated after the rebase", lock)
        if ok and PROFILE["label"] == "Marinara":
            UPSTREAM_RANGE[:] = [old_base, reached]
            left, fixed = repair_types(log)
            fixed |= fit_node_import_list()  # after the repairs, which add imports
            fixed |= format_fork_files(reached)
            if fixed:
                commit_files("nightly: type and format fixes after the rebase", fixed)
            if left:
                ok, tail = False, "Type errors left after the repair pass:\n" + "\n".join(
                    f"{f}:{line} {code} {msg}" for f, line, code, msg in left[:40])
        if PROFILE["label"] == "Marinara-Agents":  # builds the catalog, then every gate in AGENTS.md plus the fork tests
            if ok: ok, tail = run(["bash", "fork/tools/check.sh", CACHE], 3600)
            if ok:  # check.sh rebuilt the catalog; commit it so what is tested and pushed is not stale
                git("add", "-A", "--", "fork/catalog", "fork/artifacts")
                git("commit", "-q", "-m", "nightly: fork catalog rebuilt after the rebase", check=False)
        else:
            # One suite at a time: the pre-push hook and a bare `pnpm regression` take the same lock.
            suite_lock = open(f"{CACHE}/suite.lock", "w")
            fcntl.flock(suite_lock, fcntl.LOCK_EX)
            ENV["MARINARA_SUITE_LOCKED"] = "1"
            try:  # a stray empty one (left by a sandbox) makes the tests' temp folders look like a Git checkout
                os.rmdir("/tmp/.git")
            except OSError:
                pass  # none there, or not empty: not ours to remove
            if ok:
                ok, tail, suite_failed = engine_gates()
                failed = failed_regressions(tail) if suite_failed else []
                if 0 < len(failed) <= UPSTREAM_CHECK_MAX:
                    try:
                        failed, compared = compare_with_upstream(failed, reached)
                    except Exception as e:
                        compared = [f"Not compared with plain upstream: {e}"]
                    tail += "\n" + "\n".join(compared)
                if 0 < len(failed) <= TEST_REPAIR_MAX:
                    try:
                        repaired, note = repair_tests(failed, old_base, reached, log)
                    except Exception as e:
                        repaired, note = False, f"{TEST_REPAIRED} failed: {e}"
                        git("reset", "-q", "--hard")
                        git("clean", "-fdq")
                    if repaired:
                        ok, tail, _ = engine_gates()
                    else:
                        tail += f"\n{note}"
            suite_lock.close()
        if ok:
            open(VALIDATED, "a").write(out("rev-parse", "HEAD^{tree}") + "\n")
            if os.path.isdir(f"{WORK}/.git/rr-cache"):
                shutil.copytree(f"{WORK}/.git/rr-cache", NIGHTLY_RR_CACHE, dirs_exist_ok=True)
        status = f"GREEN: rebased, {PROFILE['gates']} pass" if ok else "REBASED, TESTS FAIL" if installed else "REBASED, INSTALL FAILED"
        outage = outage or not installed  # a slow or dead connection, most often: try the same inputs again
        tests = "" if ok else tail
        if blocked:
            status += (f", up to upstream {reached[:9]} ({out('rev-list', '--count', f'{reached}..{up}')} newer commits left out)"
                       f"\n{blocked}")
        if lock: status += f" ({', '.join(sorted(lock))} regenerated and committed on top of nightly/rebased)"
        git("fetch", "-q", "-f", WORK, "HEAD:refs/heads/nightly/rebased", cwd=REPO)
        tree = out("rev-parse", "HEAD^{tree}")
        if ok and PROFILE["deploy"] and "--no-deploy" not in sys.argv:
            try:  # a blocked rebase gives the same tree every night: don't restart the instance for it
                same = os.path.exists(DEPLOYED) and open(DEPLOYED).read().strip() == tree
                deployed = "Already deployed by an earlier night" if same else deploy()
                if deployed.startswith("DEPLOYED"):
                    open(DEPLOYED, "w").write(tree)
            except Exception as e:
                deployed = f"NOT DEPLOYED: {e}"
        if ok and PROFILE["push"] and "--no-push" not in sys.argv:
            try:
                deployed = publish(fork)
            except Exception as e:
                deployed = f"PUSH FAILED: {e}"

    rd = git("range-diff", "--no-color", f"{old_base}..{fork}", f"{reached}..HEAD", check=False).stdout
    open(RANGE_DIFF, "w").write(rd)
    summary = [l for l in rd.splitlines() if re.match(r"^\s*(\d+|-):\s+\w+ [<>!=] ", l)]
    changed = [l for l in summary if re.search(r" [<>!] ", l)]
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    rep = [f"# {PROFILE['label']} nightly rebase, {now}", "", f"**{status}**", "", f"**{deployed}**" if deployed else None, "",
           f"- upstream/staging {up[:9]}: {new_up} new commits since the fork's base",
           f"- custom-mods {fork[:9]}: {int(out('rev-list', '--count', f'{old_base}..{fork}'))} fork commits",
           f"- Reviewed rebase used as a starting point: `{prepared[:12]}` on `{prepared_base[:12]}`" if prepared else None,
           (f"- Result branch in the dev repo: `nightly/rebased` ({'pushed to origin/custom-mods when green' if PROFILE['push'] else 'local only, never pushed'})") if "REBASE FAILED" not in status else "",
           f"- Resolver on {model} resolved {sum(h['hunks'] for h in log)} hunk(s); relocation placed moved code at "
           f"{sum(h['summary'].startswith('Relocated') for h in log)} stop(s); rerere and git resolved the rest",
           f"- Upstream steps: {len(STEPS_TAKEN)} ({', '.join(t[:9] for t in STEPS_TAKEN)})" if len(STEPS_TAKEN) > 1 else None,
           f"- Agent log: {CLAUDE_LOG}" if os.path.getsize(CLAUDE_LOG) else None,
           f"- Full range-diff: {RANGE_DIFF}", "",
           "## Commits that changed, shrank or were dropped (range-diff `<`, `>`, `!`)", "",
           "Dropped or shrunken commits may now be upstream: candidates to drop from custom-mods.", "",
           "```", *(changed or ["(none: every fork commit applied unchanged)"]), "```"]
    for h in log:
        rep += ["", f"## {', '.join(h['files'])} ({h['commit']})", "",
                f"{h['hunks']} hunk(s), {h['secs']} s, {h['turns']} turns.", "", h["summary"].strip(), "",
                "```diff", h["diff"].rstrip(), "```"]
    if tests:
        rep += ["", "## Test output (tail)", "", "```", tests.rstrip(), "```"]
    os.makedirs(os.path.dirname(REPORT), exist_ok=True)
    open(REPORT, "w").write("\n".join(l for l in rep if l is not None) + "\n")
    if not outage:
        open(STATE, "w").write(inputs)
    print(open(REPORT).read())
    if "--no-discord" not in sys.argv:
        discord(format_discord(status, deployed, up, new_up, log, changed, tests))
    return 0 if status.startswith("GREEN") and not deployed.startswith(("ROLLED", "NOT DEPLOYED: image", "PUSH FAILED")) else 1


if __name__ == "__main__":
    sys.exit(main())
