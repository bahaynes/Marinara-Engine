#!/usr/bin/env python3
"""Fork-only host tooling: deploy a custom-mods commit to Ben's `marinara` instance without cutting off a turn.

  marinara-deploy.py idle
      Prints {"idle": bool, "reason": str}: whether restarting a container now would cut off a generation.
  marinara-deploy.py deploy [REF] [--tree DIR] [--wait-minutes N | --until HH:MM] [--retry-seconds N]
                            [--allow-untested] [--wife] [--no-wife] [--wife-only] [--backup-to DIR]
      Builds marinara-engine:nightly from a clean worktree of REF (default custom-mods), waits until both
      instances and the local model backend (llama-backend or strata-backend) are idle, keeps the running image as :nightly-prev, recreates marinara, and
      rolls back if /api/health doesn't report REF. --tree builds an existing clean checkout instead.
      When tree package.json has a higher version (patch, minor, or major) than marinara-wife runs,
      also auto-deploys marinara-wife using the same validated candidate image (unless --no-wife).
      --wife-only builds the same validated candidate and deploys it to marinara-wife alone, with the same
      idle wait, rollback image (:local-prev) and health check.

Without Docker access (sessions run as bah, who is not in the docker group) both commands go through marinara-ops,
bah-nixos's root helper. It deploys a checked commit to marinara only. For the other flags Ben runs
`sudo -u bah -g docker python3 scripts/marinara-deploy.py ...`.

Refuses: a tree that never passed `pnpm check` + `pnpm regression` (the pre-push hook and the nightly record
passing trees in ~/.cache/marinara-rebase/validated-trees), a storage-format change (one-way) unless --backup-to DIR
is given: it then stops marinara and tars the data dir into DIR before recreating, and a second deploy while one runs.
The waits are flags because nobody has settled on numbers; the defaults are guesses.
"""
import argparse, datetime, fcntl, json, os, re, subprocess, sys, tempfile, time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
COMPOSE_DIR = os.environ.get("MARINARA_COMPOSE_DIR", "/home/bah/git/minecraftdocker/marinara")
CACHE = os.path.expanduser("~/.cache")
VALIDATED = f"{CACHE}/marinara-rebase/validated-trees"
LOCK = f"{CACHE}/marinara-deploy.lock"
DATA_DIR = "/nix/faststorage/marinara/data"
IMAGE = "marinara-engine:nightly"
WIFE_IMAGE = "marinara-engine:local"
HELPER = ["/run/wrappers/bin/sudo", "-n", "/run/current-system/sw/bin/marinara-ops"]
RECENT_CHATS = 10  # a turn bumps its chat's updatedAt, so a running generation is in the newest few
# (container, in-container URL): marinara serves https, marinara-wife plain http.
INSTANCES = [("marinara", "https://localhost:7860"), ("marinara-wife", "http://localhost:7860")]
STATUS_JS = (
    "const [base, ...ids] = process.argv.slice(1);"
    "const h = { 'x-admin-secret': process.env.ADMIN_SECRET || '' };"
    "(async () => { for (const id of ids) { const r = await fetch(`${base}/api/generate/status/${id}`, { headers: h });"
    "console.log(JSON.stringify({ id, status: r.status, body: r.ok ? await r.json() : null })); } })()"
    ".catch((e) => { console.log(JSON.stringify({ error: String(e) })); });")
HEALTH_JS = (
    "fetch(`${process.argv[1]}/api/health`, { headers: { 'x-admin-secret': process.env.ADMIN_SECRET || '' } })"
    ".then((r) => r.json()).then((j) => console.log(JSON.stringify(j))).catch((e) => console.log(String(e)));")
# llama-backend's /slots needs its API key, which only the container's own command line knows.
SLOTS_SH = ('k=$(tr "\\0" "\\n" < /proc/1/cmdline | grep -A1 -- "^--api-key" | tail -1); '
            '[ "${k#@}" != "$k" ] && k=$(cat "${k#@}" 2>/dev/null); '
            'curl -s -m 5 -H "Authorization: Bearer $k" localhost:8082/slots')


def say(text):
    print(f"{datetime.datetime.now():%H:%M:%S} {text}", flush=True)


def docker(*args, timeout=600):
    r = subprocess.run(["docker", *args], cwd=COMPOSE_DIR, capture_output=True, text=True, timeout=timeout)
    return r.returncode == 0, (r.stdout + r.stderr).strip()


def git(*args, cwd=REPO):
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, check=True).stdout.strip()


def node_in(container, js, *args):
    ok, text = docker("exec", "-e", "NODE_TLS_REJECT_UNAUTHORIZED=0", "-e", "NODE_NO_WARNINGS=1", container, "node", "-e", js, *args, timeout=60)
    return text if ok else ""


def busy_reason():
    """Why a restart now could cut off a generation, or "" when both instances and the backend are idle."""
    for container, base in INSTANCES:
        ok, state = docker("inspect", "-f", "{{.State.Running}}", container, timeout=30)
        if ok and state == "false":
            continue  # a stopped instance runs no turns, so there is nothing to cut off
        ok, text = docker("exec", container, "mari", "chats", "list", "--limit", str(RECENT_CHATS), timeout=60)
        try:
            listed = json.loads(text)
            ids = [c["id"] for c in (listed["items"] if isinstance(listed, dict) else listed)]  # newer mari wraps the list in {"items": ...}
        except Exception:
            return f"{container}: could not list chats"
        for line in node_in(container, STATUS_JS, base, *ids).splitlines() or ["{}"]:
            st = json.loads(line)
            body = st.get("body") or {}
            if st.get("status") != 200:
                return f"{container}: generation status unreadable ({line[:120]})"
            if body.get("active") or body.get("translating"):
                return f"{container}: chat {st['id']} is generating"
    return backend_busy_reason()


def backend_busy_reason():
    """The local model is served by llama-backend or strata-backend, whichever is up; neither up means nothing to cut off."""
    ok, state = docker("inspect", "-f", "{{.State.Running}}", "strata-backend", timeout=30)
    if ok and state == "true":
        ok, text = docker("exec", "strata-backend", "strata", "status", "--json", timeout=30)
        try:
            work = json.loads(text)["snapshot"]["work"]
            return "strata-backend: a request is running" if work["active"] or work["queued"] or work["occupied_slots"] else ""
        except Exception:
            return "strata-backend: status unreadable"
    ok, state = docker("inspect", "-f", "{{.State.Running}}", "llama-backend", timeout=30)
    if not (ok and state == "true"):
        return ""
    ok, text = docker("exec", "llama-backend", "sh", "-c", SLOTS_SH, timeout=30)
    try:
        if any(slot.get("is_processing") for slot in json.loads(text)):
            return "llama-backend: a slot is processing"
    except Exception:
        return "llama-backend: slots unreadable"
    return ""


def healthy(commit, container="marinara", url=INSTANCES[0][1]):
    """The recreated container answers /api/health with the commit just built, after 3 minutes at most."""
    deadline = time.time() + 180
    while time.time() < deadline:
        time.sleep(10)
        try:
            health = json.loads(node_in(container, HEALTH_JS, url) or "{}")
        except ValueError:
            continue
        if health.get("status") == "ok":
            return not commit or str(health.get("commit") or "").startswith(commit)
    return False


def parse_semver(version_str):
    """Returns (major, minor, patch) integers from strings like '2.5.2' -> (2, 5, 2)."""
    parts = [int(p) for p in re.findall(r"\d+", version_str or "")[:3]]
    return tuple(parts + [0] * (3 - len(parts)))


def wife_needs_upgrade(tree):
    """True if tree has a higher version (patch, minor or major) than marinara-wife currently runs."""
    try:
        tree_pkg = json.load(open(f"{tree}/package.json"))
        tree_ver = parse_semver(tree_pkg.get("version"))
    except Exception:
        return False, "unreadable tree package.json"
    health_raw = node_in("marinara-wife", HEALTH_JS, INSTANCES[1][1])
    try:
        wife_ver_str = json.loads(health_raw).get("version")
        wife_ver = parse_semver(wife_ver_str)
    except Exception:
        return False, "could not read marinara-wife /api/health"
    return tree_ver > wife_ver, f"marinara-wife is on {wife_ver_str}, tree is on {tree_pkg.get('version')}"


def wait_idle(deadline, retry_seconds):
    """Waits until nothing is generating; returns "" then, or the busy reason once the deadline would pass."""
    while (reason := busy_reason()):
        if datetime.datetime.now() + datetime.timedelta(seconds=retry_seconds) > deadline:
            return reason
        say(f"waiting: {reason}")
        time.sleep(retry_seconds)
    return ""


def deploy_wife(tree, commit, deadline, retry_seconds):
    """Deploys the built candidate image to marinara-wife if storage format allows it."""
    want = json.load(open(f"{tree}/storage-format.json"))["storageFormat"]
    ok, text = docker("exec", "marinara-wife", "cat", "/app/data/storage/manifest.json", timeout=30)
    have = json.loads(text).get("version") if ok else None
    if have != want:
        return f"marinara-wife NOT DEPLOYED: storage format {have} -> {want}; manual backup required"
    # Checked again here: a turn may have started while marinara restarted and passed its health check.
    if (reason := wait_idle(deadline, retry_seconds)):
        return f"marinara-wife NOT DEPLOYED: still busy at {deadline:%H:%M} ({reason}); {IMAGE}-candidate is built"
    say(f"tagging candidate image for marinara-wife as {WIFE_IMAGE}")
    docker("tag", WIFE_IMAGE, f"{WIFE_IMAGE}-prev")
    docker("tag", f"{IMAGE}-candidate", WIFE_IMAGE)
    say("recreating marinara-wife")
    ok, text = docker("compose", "up", "-d", "--build", "--force-recreate", "marinara-wife", timeout=900)
    if ok and healthy(commit, container="marinara-wife", url=INSTANCES[1][1]):
        return f"DEPLOYED {commit} to marinara-wife"
    say("marinara-wife failed health check, rolling back")
    docker("tag", f"{WIFE_IMAGE}-prev", WIFE_IMAGE)
    ok2, text2 = docker("compose", "up", "-d", "--build", "--force-recreate", "marinara-wife", timeout=900)
    return (f"marinara-wife ROLLED BACK: {commit} did not come up healthy ({text[-300:]}); "
            + ("marinara-wife is back on the previous image" if ok2 else f"ROLLBACK FAILED TOO: {text2[-300:]}"))


def backup_data(dest_dir):
    """Stops marinara and tars its data dir (uncompressed; restic dedups it) so a storage-format change can be undone.
    Returns "" on success, else the failure; marinara is started again when the backup fails."""
    dest = f"{dest_dir}/marinara-data-{datetime.datetime.now():%Y%m%d_%H%M%S}.tar"
    say("stopping marinara for the backup")
    ok, text = docker("stop", "marinara", timeout=300)
    if not ok:
        return f"could not stop marinara: {text[-200:]}"
    say(f"backing up the data dir to {dest}")
    # codex/tmp is the Codex CLI's scratch space, created root-owned and unreadable from the host.
    excludes = [arg for sub in ("backups", "codex/tmp") for arg in ("--exclude", f"{os.path.basename(DATA_DIR)}/{sub}")]
    r = subprocess.run(["tar", "-cf", dest, *excludes, "-C", os.path.dirname(DATA_DIR), os.path.basename(DATA_DIR)],
                       capture_output=True, text=True)
    if r.returncode != 0:
        docker("start", "marinara")
        return f"backup failed, marinara started again: {r.stderr[-300:]}"
    return ""


def deploy(tree, commit, deadline, retry_seconds, allow_untested, force_wife=False, no_wife=False, wife_only=False,
           backup_to=None):
    """Builds `tree` (a clean checkout of `commit`) and deploys it to marinara (or, with wife_only, only to
    marinara-wife). Returns one line for the report."""
    if datetime.datetime.now() > deadline:  # the nightly's cutoff keeps it clear of the 04:00 reboot
        return f"NOT DEPLOYED: already past {deadline:%H:%M}"
    validated = open(VALIDATED).read().split() if os.path.exists(VALIDATED) else []
    if not allow_untested and git("rev-parse", "HEAD^{tree}", cwd=tree) not in validated:
        return f"NOT DEPLOYED: {commit} never passed check + regression; push it (the pre-push hook runs them) first"
    want = json.load(open(f"{tree}/storage-format.json"))["storageFormat"]
    ok, text = docker("exec", "marinara", "cat", "/app/data/storage/manifest.json", timeout=30)
    have = json.loads(text).get("version") if ok else None
    if have != want and not wife_only and not backup_to:
        return f"NOT DEPLOYED: storage format {have} -> {want}; rerun with --backup-to DIR to stop marinara, back up its data dir and deploy"
    say(f"building {IMAGE}-candidate from {commit}")
    ok, text = docker("build", "-q", "--build-arg", "BUILD_BRANCH=staging", "--build-arg", f"BUILD_COMMIT={commit}",
                      "-t", f"{IMAGE}-candidate", tree, timeout=3600)
    if not ok:
        return f"NOT DEPLOYED: image build failed: {text[-400:]}"
    if wife_only:  # deploy_wife checks marinara-wife's own storage format and waits for idle itself
        return deploy_wife(tree, commit, deadline, retry_seconds)
    if (reason := wait_idle(deadline, retry_seconds)):
        return f"NOT DEPLOYED: still busy at {deadline:%H:%M} ({reason}); {IMAGE}-candidate is built"
    # Checked idle just above; the recreate follows within seconds (the compose build only copies ffmpeg in).
    ok, text = docker("tag", IMAGE, f"{IMAGE}-prev")
    if not ok:  # e.g. pruned; without it a failed health check would have nothing to roll back to
        return f"NOT DEPLOYED: no {IMAGE} to keep as the rollback image ({text[-200:]})"
    if have != want and (failure := backup_data(backup_to)):
        return f"NOT DEPLOYED: {failure}"
    docker("tag", f"{IMAGE}-candidate", IMAGE)
    say("recreating marinara")
    ok, text = docker("compose", "up", "-d", "--build", "--force-recreate", "marinara", timeout=900)
    if ok and healthy(commit):
        res = f"DEPLOYED {commit} to marinara"
        upgrade_needed, wife_reason = wife_needs_upgrade(tree)
        if (upgrade_needed or force_wife) and not no_wife:
            say(f"deploying marinara-wife ({wife_reason})")
            wife_res = deploy_wife(tree, commit, deadline, retry_seconds)
            res += f"; {wife_res}"
        return res
    docker("tag", f"{IMAGE}-prev", IMAGE)
    ok2, text2 = docker("compose", "up", "-d", "--build", "--force-recreate", "marinara", timeout=900)
    return (f"ROLLED BACK: {commit} did not come up healthy ({text[-300:]}); "
            + ("marinara is back on the previous image" if ok2 else f"ROLLBACK FAILED TOO: {text2[-300:]}"))


def needs_helper():
    return not os.access("/var/run/docker.sock", os.W_OK) and os.path.exists(HELPER[-1])


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("idle")
    dep = sub.add_parser("deploy")
    dep.add_argument("ref", nargs="?", default="custom-mods")
    dep.add_argument("--tree", help="build this clean checkout instead of a fresh worktree of REF")
    dep.add_argument("--wait-minutes", type=float, default=30)
    dep.add_argument("--until", help="give up waiting for idle at this local time (HH:MM); overrides --wait-minutes")
    dep.add_argument("--retry-seconds", type=int, default=60)
    dep.add_argument("--allow-untested", action="store_true")
    dep.add_argument("--wife", action="store_true", help="force deploy to marinara-wife even without a version bump")
    dep.add_argument("--no-wife", action="store_true", help="skip auto-deploying marinara-wife on version bumps")
    dep.add_argument("--backup-to", metavar="DIR", help="across a storage-format change: stop marinara, tar its data dir (minus the Engine's own backups/) into DIR, then deploy")
    dep.add_argument("--wife-only", action="store_true", help="deploy only to marinara-wife; marinara is left as it is")
    args = parser.parse_args()
    if args.cmd == "deploy" and args.wife_only and args.no_wife:
        parser.error("--wife-only and --no-wife contradict each other")

    if args.cmd == "idle" and needs_helper():
        return subprocess.run([*HELPER, "idle"]).returncode
    if args.cmd == "idle":
        reason = busy_reason()
        print(json.dumps({"idle": not reason, "reason": reason}))
        return 0

    lock = open(LOCK, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        say("NOT DEPLOYED: another deploy is running")
        return 1
    now = datetime.datetime.now()
    if args.until:
        deadline = datetime.datetime.combine(now.date(), datetime.time.fromisoformat(args.until))
    else:
        deadline = now + datetime.timedelta(minutes=args.wait_minutes)
    if needs_helper():
        if args.tree or args.allow_untested or args.wife or args.wife_only or args.backup_to:
            say("NOT DEPLOYED: --tree, --allow-untested, --wife, --wife-only and --backup-to need Docker access; Ben can run this with: sudo -u bah -g docker python3 scripts/marinara-deploy.py ...")
            return 1
        if now > deadline:  # the nightly's cutoff keeps it clear of the 04:00 reboot
            say(f"NOT DEPLOYED: already past {deadline:%H:%M}")
            return 1
        wait = min((deadline - now).total_seconds() / 60, 240)  # the most marinara-ops accepts
        commit = git("rev-parse", "--verify", f"{args.ref}^{{commit}}")
        return subprocess.run([*HELPER, "deploy", commit, "--wait-minutes", f"{wait:.2f}",
                               "--retry-seconds", str(args.retry_seconds)]).returncode
    if args.tree:
        tree = args.tree
        if git("status", "--porcelain", "--untracked-files=no", cwd=tree):
            say(f"NOT DEPLOYED: {tree} has uncommitted changes")
            return 1
        commit = git("rev-parse", "--short", "HEAD", cwd=tree)
        result = deploy(tree, commit, deadline, args.retry_seconds, args.allow_untested,
                        force_wife=args.wife, no_wife=args.no_wife, wife_only=args.wife_only, backup_to=args.backup_to)
    else:
        commit = git("rev-parse", "--short", f"{args.ref}^{{commit}}")
        tree = tempfile.mkdtemp(prefix="marinara-deploy-")
        git("worktree", "add", "--detach", tree, commit)
        try:
            result = deploy(tree, commit, deadline, args.retry_seconds, args.allow_untested,
                            force_wife=args.wife, no_wife=args.no_wife, wife_only=args.wife_only, backup_to=args.backup_to)
        finally:
            git("worktree", "remove", "--force", tree)
    say(result)
    return 0 if result.startswith("DEPLOYED") else 1


if __name__ == "__main__":
    sys.exit(main())
