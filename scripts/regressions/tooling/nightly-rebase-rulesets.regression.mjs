// custom-mods: when upstream and the fork both release the same ruleset version, scripts/marinara-rebase.py keeps the
// fork's data on upstream's package and releases it one patch above upstream, without asking a model about the
// generated artifacts and catalogs (2026-12-30: an 8.5M token prompt stopped the nightly).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../marinara-rebase.py");
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "nightly-rulesets-"));
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const filler = Array.from({ length: 12 }, (_, i) => `row ${i}`);
const release = (version, cap, note, extra = []) => {
  const files = {
    "packages/rules/manifest.json": JSON.stringify({ id: "rules", version, kind: ["ruleset"] }, null, 2),
    "packages/rules/ruleset.json": [`cap ${cap}`, ...filler, ...extra].join("\n"),
    "packages/rules/CHANGELOG.md": `# Rules\n\n## ${version} - today\n\n- ${note}`,
    [`artifacts/rules-${version}.ruleset.json`]: `${version} ${cap} ${extra}`,
    "catalog/catalog.json": `${version} ${cap} ${extra}`,
  };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), `${text}\n`);
  }
  git("add", "-A");
  git("commit", "-qm", note);
  return git("rev-parse", "HEAD");
};

try {
  git("init", "-q");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@localhost"],
    ["commit.gpgsign", "false"],
    ["merge.conflictStyle", "diff3"],
  ])
    git("config", key, value);
  const base = release("1.0.3", 800, "Base note.");
  const upstream = release("1.0.4", 800, "Upstream note.", ["upstream row"]);
  git("checkout", "-q", base);
  const fork = release("1.0.4", 4000, "Fork note.");

  const run = `
import importlib.util, json, sys
repo, script, base, up, fork = sys.argv[1:6]
sys.argv = [script, "--repo", "agents"]
spec = importlib.util.spec_from_file_location("rebase", script)
m = importlib.util.module_from_spec(spec); sys.dont_write_bytecode = True; spec.loader.exec_module(m)
m.WORK = repo
m.git.__kwdefaults__["cwd"] = m.out.__kwdefaults__["cwd"] = repo
def no_model(paths, *_): raise AssertionError(f"asked a model about {paths}")
m.resolve_stop = no_model
lock = m.rebase(up, "none", [])
assert lock == {"packages/rules"}, lock
built = []
m.run = lambda cmd, timeout, cwd=None: (built.append(cmd) or True, "")
ok, tail = m.rebuild_rulesets({"rules"}, base, fork, up)
assert ok and built == [["node", m.RULESET_BUILDER]], (tail, built)
assert json.loads(m.read_if_exists("packages/rules/manifest.json"))["version"] == "1.0.5"
data = m.read_if_exists("packages/rules/ruleset.json")
assert "cap 4000" in data and "upstream row" in data, data
notes = m.read_if_exists("packages/rules/CHANGELOG.md")
assert notes.index("## 1.0.5") < notes.index("- Fork note.") < notes.index("- Upstream note."), notes
`;
  execFileSync("python3", ["-I", "-c", run, repo, script, base, upstream, fork], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  assert.equal(git("status", "--porcelain"), "", "the rebuilt package is committed");
} finally {
  fs.rmSync(repo, { recursive: true, force: true });
}
