// custom-mods: scripts/marinara-rebase.py places a fork hunk where upstream moved its code. Doing so must not undo
// what the same commit merged cleanly into other files, nor mark another conflicted file resolved. A conflict no
// model can settle costs only the upstream commits after it, and the fallback model steps in for the local one.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../marinara-rebase.py");
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "nightly-relocation-"));
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const write = (files) => {
  for (const [name, rows] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), `${rows.join("\n")}\n`);
};
const commit = (message) => {
  git("add", "-A");
  git("commit", "-qm", message);
  return git("rev-parse", "HEAD");
};
const body = [
  "function moved() {",
  "  const first = 'one';",
  "  const second = 'two';",
  "  return first + second;",
  "}",
];
const filler = Array.from({ length: 12 }, (_, i) => `const filler${i} = ${i};`);

try {
  git("init", "-q");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@localhost"],
    ["commit.gpgsign", "false"],
    ["merge.conflictStyle", "diff3"],
  ])
    git("config", key, value);
  write({ "old.ts": [...body, ...filler], "new.ts": ["// new"], "clean.ts": filler, "clash.ts": ["const a = 1;"] });
  const base = commit("base");
  const changed = body.with(2, "  const second = 'fork';");
  write({
    "old.ts": [...changed, ...filler],
    "clean.ts": [...filler, "const fork = true;"],
    "clash.ts": ["const a = 2;"],
  });
  const fork = commit("fork");
  git("checkout", "-q", base);
  // Upstream moves the function in one commit that also touches both other files.
  write({
    "old.ts": filler,
    "new.ts": ["// new", ...body],
    "clean.ts": ["// up", ...filler],
    "clash.ts": ["const a = 3;"],
  });
  const upstream = commit("upstream");
  assert.notEqual(spawnSync("git", ["rebase", "--onto", upstream, base, fork], { cwd: repo }).status, 0);

  const load = `
import importlib.util, sys
repo, script, base, up = sys.argv[1:]
sys.argv = ["marinara-rebase.py"]
spec = importlib.util.spec_from_file_location("nightly", script)
m = importlib.util.module_from_spec(spec); sys.dont_write_bytecode = True; spec.loader.exec_module(m)
m.WORK = m.git.__kwdefaults__["cwd"] = m.out.__kwdefaults__["cwd"] = repo
`;
  const python = `${load}
m.UPSTREAM_RANGE[:] = [base, up]
assert m.relocate_moved("old.ts"), "the moved hunk was not placed"
`;
  execFileSync("python3", ["-I", "-c", python, repo, script, base, upstream], {
    stdio: ["ignore", "inherit", "inherit"],
  });

  // Checks on a model's answer: upstream's additions may be reworded or joined, never dropped.
  const guards = `${load}
def verdict(base, head, fork, answer):
    h = {"base": base, "head": head, "fork": fork, "start": 0, "end": 0}
    return m.extract_resolved_hunk("SUMMARY: s\\n<<<RESOLVED>>>\\n" + answer + "<<<END_RESOLVED>>>", None, h)[2]
base = "const saved = await store.update(id, text);\\n"
checks = """const preset = PRESETS.find((entry) => entry === presetId);
if (presetId && !preset) return reply.status(400).send(unknownPreset);
if (preset && !requirePrivilegedAccess(req, reply)) return;
const chat = await store.getById(chatId);
"""
fork = "const before = await store.get(id);\\nconst saved = await store.update(id, text, before);\\n"
assert "UPSTREAM added" in verdict(base, checks + base, fork, fork)
assert verdict(base, checks + base, fork, checks + fork) is None
assert verdict("const docs = TOOLS.map(show);\\n", "const tools = allTools();\\nconst docs = tools.map(show);\\n",
               "const usable = sandbox.ok\\n  ? TOOLS\\n  : TOOLS.filter((tool) => tool.name !== bash);\\nconst docs = usable.map(show);\\n",
               "const tools = allTools();\\nconst usable = sandbox.ok ? tools : tools.filter((tool) => tool.name !== bash);\\nconst docs = usable.map(show);\\n") is None
# Imports merge by name; a name upstream moved out of the file stays out.
text = m.apply_import_changes('import { a } from "./x.js";\\nuse(a, b);\\n', 'import { a, c } from "./x.js";\\n',
                              'import { a, b, c, d } from "./x.js";\\n')
assert text.startswith('import { a, b } from "./x.js";'), text
# Code that moved and that upstream also edited merges where it went.
old = ["function go() {", "  const first = load(app.db);", "  const second = parse(first);", "  return finish(second);", "}"]
new = [*old[:3], "  return finish(second, extra);", old[4]]
spot = m.merge_near(old, new, {"far.ts": "// top\\n" + "\\n".join(old).replace("app.db", "db") + "\\n", "other.ts": "x\\n"})
assert spot and spot[0] == "far.ts" and "load(db)" in spot[1] and "finish(second, extra)" in spot[1], spot
# Upstream deleted a long block: a fork edit inside it goes too, one to a line upstream kept is applied. New fork
# code in the block, or a block that still stands in another upstream file (filler, in clean.ts), is a real conflict.
gone = [f"const removedLimit{n} = {n};" for n in range(30)]
kept = "export const keptLimitBytes = 512;"
def deleted(block, change):
    rows = [*block, kept]
    side = lambda lines: "".join(l + "\\n" for l in lines)
    return m.edits_in_deleted_code({"base": side(rows), "head": side(["// short now", kept]), "fork": side(change(rows))})
reword = lambda rows: [r.replace("15 = 15;", "15 = 99;").replace("512", "2048") for r in rows]
assert deleted(gone, reword) == ("// short now\\nexport const keptLimitBytes = 2048;\\n", ["const removedLimit15 = 99;"])
assert deleted(gone, lambda rows: [*rows[:15], "const forkFeature = start();", *rows[15:]]) is None
standing = [f"const filler{n} = {n};" for n in range(12)]
assert deleted([*gone[:15], *standing, *gone[15:]], lambda rows: [r.replace("filler5 = 5;", "filler5 = 9;") for r in rows]) is None
`;
  execFileSync("python3", ["-I", "-c", guards, repo, script, base, upstream], {
    stdio: ["ignore", "inherit", "inherit"],
  });

  const read = (name) => fs.readFileSync(path.join(repo, name), "utf8");
  assert.match(read("new.ts"), /second = 'fork'/, "the fork's change follows the moved code");
  assert.match(read("clean.ts"), /^\/\/ up[\s\S]*const fork = true;/, "a cleanly merged file keeps both sides");
  assert.equal(git("diff", "--name-only", "--diff-filter=U"), "clash.ts", "the other conflict is still unresolved");

  git("rebase", "--abort");
  git("checkout", "-q", base);
  const steps = [2, 3, 4, 5, 6, 7].map((n) => {
    write(n === 5 ? { "clash.ts": ["const a = 3;"] } : { "clean.ts": [`// up ${n}`, ...filler] });
    return commit(`upstream ${n}`);
  });
  git("checkout", "-q", fork);
  const advance = `${load}
m.CACHE = repo + "/.git"; m.CLAUDE_LOG = m.CACHE + "/log"; m.wait_idle = lambda: None; m.repair_key = lambda: "k"
answers = []
def outage(*_): raise m.Outage("gpu busy")
def fallback(messages): answers.append(1); return reply, {}, "stop"
m.call_local_llm, m.call_fallback_llm = outage, fallback
reply = "no block here"
log = []
reached, _, blocked, was_outage = m.advance(base, up, m.OPENCODE_MODEL, log)
assert reached == sys_steps[2], blocked
assert "Blocked by upstream commit" in blocked and "upstream 5" in blocked and "Stopped at fork commit" in blocked, blocked
assert not was_outage and answers and not log
assert m.out("merge-base", "HEAD", up) == reached and "const a = 2;" in m.read_if_exists("clash.ts")
reply = "SUMMARY: both\\n<<<RESOLVED>>>\\nconst a = 2; // 3\\n<<<END_RESOLVED>>>"
reached, _, blocked, _ = m.advance(reached, up, m.OPENCODE_MODEL, log)
assert reached == up and blocked is None and "const a = 2; // 3" in m.read_if_exists("clash.ts"), blocked
m.fork_file_broken = lambda path: False
conflict = "<<<<<<< HEAD\\n  a(1,\\n    2);\\n||||||| base\\n  if (x) {\\n  a(1,\\n  }\\n=======\\n  if (x) {\\n  a(1,\\n  fork();\\n  }\\n>>>>>>> fork\\n"
open(repo + "/clash.ts", "w").write(conflict)
m.validate_resolved_file = lambda path: "syntax error" if "a(1,\\n  fork();" in m.read_if_exists(path) else None
m.git("update-ref", "REBASE_HEAD", "HEAD")
import io
reply = "SUMMARY: moved\\n<<<RESOLVED>>>\\n  a(1,\\n    2);\\n  fork();\\n<<<END_RESOLVED>>>"
m.resolve_file("clash.ts", "fork", "x", fallback, io.StringIO())
assert "2);\\n  fork();" in m.read_if_exists("clash.ts"), "a line the text rule misplaced goes to the model"
h = {"base": '  app.get("/", async () => {\\n    return storage.list();\\n  });\\n',
     "head": '  app.get("/", async () =>\\n    (await storage.list()).map((conn) =>\\n      conn.provider === "image"\\n        ? { ...conn, takes: imageTakes(conn) }\\n        : conn,\\n    ),\\n  );\\n',
     "fork": '  app.get("/", async () => {\\n    const rows = await storage.list();\\n    return rows.map((row) =>\\n      row.provider === "image"\\n        ? { ...row, slots: pictureSlots(row) }\\n        : row,\\n    );\\n  });\\n'}
answer = lambda text: m.extract_resolved_hunk("SUMMARY: s\\n<<<RESOLVED>>>\\n" + text + "<<<END_RESOLVED>>>", None, h)[2]
assert answer(h["head"].replace("imageTakes(conn)", "imageTakes(conn), slots: pictureSlots(conn)")) is None, "upstream's variable names may stand"
assert "slots" in (answer(h["head"]) or ""), "a dropped fork edit is still refused"
assert answer(h["fork"]), "a dropped upstream edit is still refused"
mask = {"base": '  if (roll)\\n', "head": '  if (mask)\\n    lines.push(MASK_REMINDER);\\n  if (roll)\\n', "fork": '  if (roll && dice)\\n'}
assert m.extract_resolved_hunk("SUMMARY: s\\n<<<RESOLVED>>>\\n  if (roll && dice)\\n<<<END_RESOLVED>>>", None, mask)[2], "upstream's only addition may not vanish"
rows = lambda **texts: "".join(f'  "{k}": "{v}",\\n' for k, v in texts.items())
texts = {"base": rows(a="A", c="C", e="E", g="G"), "head": rows(a="A", b="up", c="C up", e="E", g="G up"), "fork": rows(a="A fork", c="C", d="fork", g="G fork")}
assert m.merge_json_rows(texts) == rows(a="A fork", b="up", c="C up", d="fork", g="G fork"), m.merge_json_rows(texts)
assert m.merge_json_rows({**texts, "fork": "const a = 1;\\n"}) is None
stuck = m.format_discord("GREEN: rebased, up to upstream abc (436 newer commits left out)\\nBlocked by upstream commit x", "", up, 610, [], [], "")
assert "STUCK" in stuck and "436" in stuck and "GREEN" not in stuck, stuck
`.replace("sys_steps", JSON.stringify(steps));
  execFileSync("python3", ["-I", "-c", advance, repo, script, base, steps.at(-1)], {
    stdio: ["ignore", "inherit", "inherit"],
  });
} finally {
  fs.rmSync(repo, { recursive: true, force: true });
}
