#!/bin/sh
# Exercise install.sh's cold-install gate end to end in a throwaway sandbox.
#
# Offline by construction: HOME, DSH_HOME, SPV_BIN_DIR and SPV_QUEUE_DIR all point inside the sandbox, a
# fake `dsh-tui` satisfies the prerequisite, and a fake probe replaces the /proc scan. The fake probe is
# the seam install.sh documents (`SPV_INSTALL_PROBE`): it prints the same key=value lines as
# `commands/superagent-service.py probe`, so the test states "the service/SPV session is running" as a
# fixture instead of depending on what happens to run on the machine. No real service or dsh is
# touched; case 17 briefly edits the checkout's source preset under a cross-process lock and restores
# it (also on INT/TERM);
# case 18 installs with --project, which records a deployment in the sandbox registry; case 19 covers
# the required/inferred --project; case 26 covers the vendored dsh-superagent build, which install.sh owns
# (the harness points the internal seam at a tiny fixture vendor and a fake pnpm, so no dependency tree is
# ever fetched).
#
# What it proves:
#   - a refusal exits 3, explains what is in use, and creates nothing under any install target (a virgin
#     refusal leaves the preset directory and the bin directory absent);
#   - exactly one outbox notice is written, and a repeated refusal does not add a second one;
#   - a missing queue is reported in one line, is not created, and still exits 3;
#   - the cold path installs, a second run is the idempotent "up to date", and --check then exits 0;
#   - --check is read-only while it reports an in-use holder, and the refused install leaves the
#     installed tree byte-identical;
#   - a service owned by another install's home is named as such, is never handed a `service stop`
#     command, and the refusal points at an isolated-home install on a free port (`--port`).
#
# Usage: sh tests/test-install.sh [--keep]
#   --keep   leave the sandbox in place and print its path
# Exit status: 0 when every case passes, 1 otherwise.
set -u

SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
REPO=$(CDPATH= cd -- "$SELF_DIR/.." && pwd -P)
INSTALL=$REPO/install.sh
PANEL_ARTIFACT=$REPO/build/artifacts/wheelchair-agent-panel-linux-x64
WCA_TOOLS_ARTIFACT=$REPO/build/artifacts/wca-tools-linux-x64
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1

SB=$(mktemp -d "${TMPDIR:-/tmp}/spv-install-test.XXXXXX") || exit 1
PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n      %s\n' "$1" "$2"; }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected '$3', got '$2'"; fi; }

SRC_BACKUP=
# Case 17 edits the checkout shared by every concurrent suite, so it holds a cross-process lock while the
# edit exists. The lock records the shell pid and its start time; a waiter is bounded and is told who
# holds it instead of hanging or turning a later suite red.
CHECKOUT_LOCK_TOKEN=$SB/checkout-preset.lock
CHECKOUT_LOCKED=0
release_checkout_lock() {
  [ "$CHECKOUT_LOCKED" = 1 ] || return 0
  node "$REPO/tests/lib/test-resources.mjs" release checkout-preset \
    --root "${WCA_TEST_SYSTEM_TMP:-${TMPDIR:-/tmp}}" --token-file "$CHECKOUT_LOCK_TOKEN" >/dev/null 2>&1 || true
  CHECKOUT_LOCKED=0
}
cleanup() {
  release_checkout_lock
  # Case 17 temporarily edits the checkout's source preset; put it back even if the run is interrupted.
  if [ -n "${SRC_BACKUP:-}" ] && [ -f "$SRC_BACKUP" ]; then
    cp "$SRC_BACKUP" "$REPO/preset/agent.cordis.yml" 2>/dev/null || true
  fi
  if [ "$KEEP" = 1 ]; then printf '\nsandbox kept at %s\n' "$SB"; else rm -rf "$SB"; fi
}
trap cleanup EXIT
on_signal() { cleanup; trap - EXIT; exit 130; }
trap on_signal INT TERM

# ---------------------------------------------------------------- fixtures

mkdir -p "$SB/home" "$SB/tools" "$SB/dsh/profiles/superagent"
# The two-profile sync needs the plugin checkout it links into `wca` and, for `wca-spv-tui`, the dsh-tui
# package plus the donor packages it borrows. They are empty markers: install only resolves and links
# paths, it never imports the packages.
mkdir -p "$SB/home/opt/dsh-plugins/dsh-superagent"
printf '{"name":"dsh-superagent","version":"0.0.0-test"}\n' > "$SB/home/opt/dsh-plugins/dsh-superagent/package.json"
# The vendored plugin fixture: install.sh builds it through the internal seams (SPV_INSTALL_SUPERAGENT_DIR
# / SPV_INSTALL_SUPERAGENT_PNPM), so the suite never downloads the real dependency tree. `build` writes
# lib/index.js, `install` creates node_modules; both append to a log the build cases assert on.
VENDOR=$SB/vendor/dsh-superagent
PNPM_LOG=$SB/pnpm.log
PNPM_FAIL=$SB/pnpm.fail
mkdir -p "$VENDOR/src" "$VENDOR/lib"
printf '{"name":"dsh-superagent","version":"0.0.0-test","main":"lib/index.js"}\n' > "$VENDOR/package.json"
printf 'export const version = "test"\n' > "$VENDOR/src/index.ts"
printf 'export const version = "built"\n' > "$VENDOR/lib/index.js"
cat > "$SB/tools/fake-pnpm" <<'FAKE'
#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_PNPM_LOG"
case $1 in
  install)
    mkdir -p node_modules || exit 1
    ;;
  build)
    if [ -f "$FAKE_PNPM_FAIL" ]; then
      printf 'fake pnpm build failed\n' >&2
      exit 1
    fi
    mkdir -p lib || exit 1
    printf 'export const version = "built"\n' > lib/index.js
    ;;
esac
exit 0
FAKE
chmod +x "$SB/tools/fake-pnpm"
mkdir -p "$SB/dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui"
mkdir -p "$SB/dsh/profiles/dsh-tui/node_modules/@mars-sea/dsh-commandcode-provider"
mkdir -p "$SB/dsh/profiles/dsh-tui/node_modules/billion-context"
printf '{"name":"dsh-profile-dsh-tui","private":true,"dependencies":{}}\n' > "$SB/dsh/profiles/dsh-tui/package.json"

# The harness is hermetic even when the operator who runs it has real paths exported: install.sh
# honors WHEELCHAIR_AGENT_HOME / DSH_SUPERAGENT_STATE_DIR (and the explicit SPV_* overrides), so the
# environment is pinned below and the "inherited root" case proves nothing leaks into them.
INHERITED_ROOT=$SB/inherited-home
INHERITED_STATE=$SB/inherited-state
export WHEELCHAIR_AGENT_HOME="$INHERITED_ROOT"
export DSH_SUPERAGENT_STATE_DIR="$INHERITED_STATE"

# The only thing install.sh needs from dsh-tui is that it resolves on PATH.
cat > "$SB/tools/dsh-tui" <<'FAKE'
#!/bin/sh
exit 0
FAKE
chmod +x "$SB/tools/dsh-tui"

# The probe seam: same output shape as `superagent-service.py probe`, driven by marker files so one test
# run can be cold, hot, or hot for only one of the two holders. The homes each service PID reports for
# itself default to this run's own target (so the service counts as this install's); FAKE_PROBE_HOME /
# FAKE_PROBE_DSH_HOME fake another install's service, and `unknown` fakes an unreadable /proc.
cat > "$SB/tools/fake-probe" <<'FAKE'
#!/bin/sh
if [ -f "$FAKE_PROBE_SERVICE" ]; then
  service_pids='99999999'
else
  service_pids=''
fi
printf 'service_pids=%s\n' "$service_pids"
service_home=${FAKE_PROBE_HOME:-${WHEELCHAIR_AGENT_HOME:-$HOME/.wheelchair-agent}}
service_dsh_home=${FAKE_PROBE_DSH_HOME:-${DSH_HOME:-$HOME/.dsh}}
for pid in $service_pids; do
  printf 'service_home=%s %s\n' "$pid" "$service_home"
  printf 'service_dsh_home=%s %s\n' "$pid" "$service_dsh_home"
done
printf 'service_port=%s\n' "${FAKE_PROBE_PORT:-3082}"
if [ -f "$FAKE_PROBE_SPV" ]; then
  printf 'spv_pids=99999998 99999997\n'
else
  printf 'spv_pids=\n'
fi
printf 'preset_patch=/fake/preset-default.patch.yml\n'
FAKE
chmod +x "$SB/tools/fake-probe"

SERVICE_MARKER=$SB/hot-service
SPV_MARKER=$SB/hot-spv
set_state() {
  rm -f "$SERVICE_MARKER" "$SPV_MARKER"
  case ${1:-} in
    service|both) : > "$SERVICE_MARKER" ;;
  esac
  case ${1:-} in
    spv|both) : > "$SPV_MARKER" ;;
  esac
}

# A deployment cannot be installed without a project anymore, so every call that does not say otherwise is
# pinned to the machine's own deployment. Cases that exercise the inference / required-project path call
# run_install_raw instead.
run_install_raw() {
  (
    export HOME="$SB/home" DSH_HOME="$SB/dsh" SPV_BIN_DIR="$SB/local-bin" \
      SPV_QUEUE_DIR="$SB/queue" SPV_INSTALL_PROBE="$SB/tools/fake-probe" \
      FAKE_PROBE_SERVICE="$SERVICE_MARKER" FAKE_PROBE_SPV="$SPV_MARKER" \
      SPV_SERVICE_PORT=3082 PATH="$SB/tools:$PATH" SPV_PROJECTS_ROOT="$SB/home/bioagentforge" \
      WHEELCHAIR_AGENT_HOME="$SB/home/.wheelchair-agent" \
      DSH_SUPERAGENT_STATE_DIR="$SB/dsh/state/superagent" \
      SPV_INSTALL_SUPERAGENT_DIR="$VENDOR" SPV_INSTALL_SUPERAGENT_PNPM="$SB/tools/fake-pnpm" \
      FAKE_PNPM_LOG="$PNPM_LOG" FAKE_PNPM_FAIL="$PNPM_FAIL"
    unset SPV_INBOX_DIR SPV_PREPARE_LOG
    bash "$INSTALL" "$@"
  ) >"$SB/stdout" 2>"$SB/stderr"
}
# Fabricate an artifact and/or stamp without touching this checkout. Both are documented test seams
# (`SPV_INSTALL_CORE_ARTIFACT` / `SPV_INSTALL_CORE_STAMP`), unset in every normal install.
run_install_core() {
  artifact=$1
  stamp=$2
  shift 2
  (
    export SPV_INSTALL_CORE_ARTIFACT="$artifact" SPV_INSTALL_CORE_STAMP="$stamp" SPV_INSTALL_PANEL_ARTIFACT="$PANEL_ARTIFACT"
    run_install_raw "$@"
  )
}

run_install() {
  has_project=0
  has_fingerprint=0
  for word in "$@"; do
    [ "$word" = "--project" ] && has_project=1
    case $word in --project=*) has_project=1 ;; --fingerprint) has_fingerprint=1 ;; esac
  done
  if [ "$has_project" -eq 0 ] && [ "$has_fingerprint" -eq 0 ]; then
    run_install_raw --project tools/wheelchair-agent "$@"
  else
    run_install_raw "$@"
  fi
}

# A content-and-path hash of every install target; used to prove a call wrote nothing.
install_snapshot() {
  {
    find "$SB/dsh" "$SB/local-bin" "$SB/home" -print 2>/dev/null | sort
    find "$SB/dsh" "$SB/local-bin" "$SB/home" -type f 2>/dev/null | sort | while IFS= read -r file; do
      sha256sum "$file"
      stat -c '%a %n' "$file"
    done
  } | sha256sum | cut -d' ' -f1
}

notice_count() { find "$SB/queue/outbox" -maxdepth 1 -name '*.json' -type f 2>/dev/null | wc -l | tr -d ' '; }
notice_file() {
  find "$SB/queue/outbox" -maxdepth 1 -name 'install-cold-refusal-*.json' -type f 2>/dev/null | head -1
}
notice_field() {
  node -e 'const m = require(process.argv[1]); process.stdout.write(String(m[process.argv[2]] ?? ""))' \
    "$(notice_file)" "$1" 2>/dev/null
}

# ------------------------------------------------------------------- cases

# (0) A virgin machine with both holders running: refuse, write nothing to an install target, and do not
# invent the queue the notice would go into.
set_state both
run_install
check '(0) virgin refusal exits 3' "$?" 3
check '(0) the refusal says it is refusing' "$(grep -c 'FAIL: refusing to install' "$SB/stderr")" 1
check '(0) the refusal names the service' "$(grep -c 'the superagent service (pid 99999999, port 3082)' "$SB/stderr")" 1
check '(0) the refusal names the SPV session' "$(grep -c 'a live SPV session (pids 99999998 99999997)' "$SB/stderr")" 1
check '(0) the refusal gives the stop command' "$(grep -c 'wheelchair-agent service stop' "$SB/stderr")" 1
check '(0) no preset was created' "$([ -e "$SB/dsh/.agent-presets/spv" ] && echo present || echo absent)" absent
check '(0) no bin directory was created' "$([ -e "$SB/local-bin" ] && echo present || echo absent)" absent
check '(0) the missing queue is reported in one line' "$(grep -c '^note: no spv queue at .* (the service has never run)$' "$SB/stdout")" 1
check '(0) the missing queue was not created' "$([ -e "$SB/queue" ] && echo present || echo absent)" absent

# (1) With a queue in place: exactly one notice, its shape, and no second notice on a repeated refusal.
mkdir -p "$SB/queue"
run_install
check '(1) refusal with a queue exits 3' "$?" 3
check '(1) exactly one notice is written' "$(notice_count)" 1
check '(1) the notice kind is notice' "$(notice_field kind)" notice
check '(1) the notice id is derived from the blockers' \
  "$(notice_field id | grep -c '^install-cold-refusal-[0-9][0-9]*$')" 1
check '(1) the notice says a cold install is required' \
  "$(notice_field text | grep -c 'install.sh performs cold installs only')" 1
check '(1) the notice names the service blocker' \
  "$(notice_field text | grep -c 'the superagent service (pid 99999999, port 3082)')" 1
check '(1) the notice names the SPV blocker' \
  "$(notice_field text | grep -c 'a live SPV session (pids 99999998 99999997)')" 1
check '(1) the notice gives the stop command' "$(notice_field text | grep -c 'service stop')" 1
first_id=$(notice_field id)
run_install
check '(1) a repeated refusal still exits 3' "$?" 3
check '(1) a repeated refusal does not add a notice' "$(notice_count)" 1
check '(1) the repeated refusal keeps the same id' "$(notice_field id)" "$first_id"

# (2) The cold path is unchanged: install, then the idempotent second run, then --check exits 0.
set_state
run_install
check '(2) the cold install exits 0' "$?" 0
check '(2) the preset landed' "$([ -f "$SB/dsh/.agent-presets/spv/preset.yml" ] && echo yes || echo no)" yes
check '(2) the Rust core binary landed' \
  "$([ -x "$SB/local-bin/wheelchair-agent-core" ] && echo yes || echo no)" yes
check '(2) the CLI landed' "$([ -x "$SB/local-bin/wheelchair-agent" ] && echo yes || echo no)" yes
check '(2) the webui package landed' \
  "$([ -f "$SB/dsh/profiles/wca/node_modules/wheelchair-agent-webui/package.json" ] && echo yes || echo no)" yes
check '(2) the data root and its subdirectories were created' \
  "$([ -d "$SB/home/.wheelchair-agent/logs" ] && [ -d "$SB/home/.wheelchair-agent/records" ] && [ -d "$SB/home/.wheelchair-agent/inbox" ] && echo yes || echo no)" yes
check '(2) install created the settings file' \
  "$([ -f "$SB/home/.wheelchair-agent/settings.json" ] && echo yes || echo no)" yes
check '(2) the shipped settings file carries every default' \
  "$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const v=s.values||{}; process.stdout.write(s.version===1&&s.revision===0&&Object.keys(v).length===12&&v["panel.port"]===3080&&v["panel.uiPort"]===3086&&v["webui.style"]==="fluid"&&v["inbox.intervalSeconds"]===60&&v["work.sweepOnMount"]===true&&Object.keys(s.templates).length===0&&Array.isArray(s.filled)&&s.filled.length===12?"yes":"no")' "$SB/home/.wheelchair-agent/settings.json" 2>/dev/null)" yes
check '(2) the shipped settings file reads back the built-in defaults' \
  "$(WHEELCHAIR_AGENT_HOME="$SB/home/.wheelchair-agent" DSH_SUPERAGENT_STATE_DIR="$SB/dsh/state/superagent" node --input-type=module -e 'import { pathToFileURL } from "node:url"; const { resolveSettings } = await import(pathToFileURL(process.argv[1]).href); const s = resolveSettings(); process.stdout.write(s.fileState === "ok" && s.effective["webui.style"] === "fluid" && s.effective["inbox.intervalSeconds"] === 60 ? "yes" : "no")' "$REPO/src/shared/settings.js" 2>/dev/null)" yes
check '(2) the shipped settings file is mode 0644' \
  "$(stat -c '%a' "$SB/home/.wheelchair-agent/settings.json" 2>/dev/null)" 644
check '(2) an inherited data root was not used' \
  "$([ -e "$INHERITED_ROOT/settings.json" ] && echo yes || echo no)" no
check '(2) an inherited state dir was not used' \
  "$([ -e "$INHERITED_STATE/panel-settings.json" ] && echo yes || echo no)" no
# A hand-edited settings file survives a re-install: the helper opens with `wx` and never rewrites.
printf '{"version":1,"revision":9,"values":{"webui.style":"minimal"},"templates":{}}\n' > "$SB/home/.wheelchair-agent/settings.json"
run_install
check '(2) the second cold install exits 0' "$?" 0
check '(2) the second cold install reports up to date' \
  "$(grep -q 'up to date' "$SB/stdout" && echo yes || echo no)" yes
check '(2) the second cold install replaced nothing' "$(grep -c '^OK: installed' "$SB/stdout")" 0
check '(2) a hand-edited settings file is left alone' \
  "$(grep -c '"webui.style":"minimal"' "$SB/home/.wheelchair-agent/settings.json")" 1
run_install --check
check '(2) --check exits 0 on a cold install' "$?" 0
check '(2) --check says a cold install is allowed' "$(grep -c 'a cold install is allowed' "$SB/stdout")" 1
check '(2) --check reports the data root' "$(grep -c '^OK: data root: ' "$SB/stdout")" 1
check '(2) --check reports the new layout' "$(grep -c '^note: data layout: new' "$SB/stdout")" 1
check '(2) --check reports no pending migration' "$(grep -c '^note: migration: none' "$SB/stdout")" 1

# (3) --check while both holders run: it reports them and mutates nothing.
set_state both
before=$(install_snapshot)
run_install --check
check '(3) --check while in use exits 0' "$?" 0
check '(3) --check reports the service' "$(grep -c 'the superagent service is running (pid 99999999, port 3082)' "$SB/stdout")" 1
check '(3) --check reports the SPV session' "$(grep -c 'a live SPV session holds the preset (pids 99999998 99999997)' "$SB/stdout")" 1
check '(3) --check changed nothing' "$(install_snapshot)" "$before"

# (4) A refused install after the cold install leaves the installed tree byte-identical.
before=$(install_snapshot)
run_install
check '(4) the hot install exits 3' "$?" 3
check '(4) the refused install changed nothing' "$(install_snapshot)" "$before"
check '(4) the refusal did not stack a second notice' "$(notice_count)" 1

# (5) A service-only refusal names the service and not the SPV session (the two detections are separate).
set_state service
run_install
check '(5) the service-only refusal exits 3' "$?" 3
check '(5) it names the service' "$(grep -c 'the superagent service (pid 99999999' "$SB/stderr")" 1
check '(5) it does not invent an SPV session' "$(grep -c 'a live SPV session' "$SB/stderr")" 0
# A changed blocker set is a new refusal, so it gets its own id and its own notice. The previous notice
# stays in the outbox: notifications are additive, only retries of the same blockers are deduplicated.
check '(5) a changed blocker set writes a second notice' "$(notice_count)" 2
check '(5) the two notices have different ids' \
  "$(find "$SB/queue/outbox" -maxdepth 1 -name 'install-cold-refusal-*.json' -type f | wc -l | tr -d ' ')" 2

# (6) The SPV detection alone must also refuse: an implementation that only checked the service would
# pass every earlier case.
set_state spv
run_install
check '(6) the SPV-only refusal exits 3' "$?" 3
check '(6) it names the SPV session' "$(grep -c 'a live SPV session (pids 99999998 99999997)' "$SB/stderr")" 1
check '(6) it does not invent a service' "$(grep -c 'the superagent service' "$SB/stderr")" 0
check '(6) it does not print a service stop command' "$(grep -c 'service stop' "$SB/stderr")" 0

# (7) A notification that cannot be written must not change the refusal: still exit 3, still no writes,
# and one note explains the failed notice. Skipped for root, where the permission fence does not apply.
if [ "$(id -u)" -ne 0 ]; then
  chmod 0500 "$SB/queue" "$SB/queue/outbox"
  before=$(install_snapshot)
  run_install
  status=$?
  chmod 0700 "$SB/queue" "$SB/queue/outbox"
  check '(7) an unwritable queue still refuses with 3' "$status" 3
  check '(7) the failed notice is reported in one line' \
    "$(grep -c '^note: could not queue the SPV refusal notice' "$SB/stdout")" 1
  check '(7) the failed notice changed nothing' "$(install_snapshot)" "$before"
fi

# (7a) A service started by ANOTHER install must never be reported as something to stop. The same port is
# machine-wide, so an isolated-home install keeps its exit code and names that install, then points the
# install at its own port instead of at `service stop --all`. Without this, an agent follows the printed
# command and interrupts the operator's real service on 3082.
set_state service
export FAKE_PROBE_HOME="$SB/other-install/home"
before=$(install_snapshot)
run_install
check '(7a) a foreign service still refuses with 3' "$?" 3
check '(7a) the refusal names the other install home' \
  "$(grep -c 'note: that service belongs to another install ('"$SB"'/other-install/home) on the shared default port 3082; do not stop it' "$SB/stderr")" 1
check '(7a) the refusal never tells the agent to stop the service' "$(grep -c 'service stop' "$SB/stderr")" 0
check '(7a) the refusal does not say to stop what is in use' \
  "$(grep -c 'Stop what is in use' "$SB/stderr")" 0
check '(7a) the refusal keeps the other service running' \
  "$(grep -c 'Keep that service running' "$SB/stderr")" 1
check '(7a) the refusal gives a sandbox install command' \
  "$(grep -c '^  DSH_SUPERAGENT_URL=http://127.0.0.1:<free port> bash ' "$SB/stderr")" 1
check '(7a) the refusal passes the sandbox port to install.sh' \
  "$(grep -c -- '--port <free port> --project tools/wheelchair-agent' "$SB/stderr")" 1
check '(7a) the refusal does not claim the real service must restart' \
  "$(grep -c 'waiting on this restart' "$SB/stderr")" 0
check '(7a) the queued notice carries the same warning' \
  "$(find "$SB/queue/outbox" -maxdepth 1 -name 'install-cold-refusal-*.json' -exec grep -l 'belongs to another install' {} + | wc -l | tr -d ' ')" 1
check '(7a) the foreign refusal changed nothing' "$(install_snapshot)" "$before"

# (7b) An unreadable /proc is not proof the service is this install's: the note says "unknown home" and
# still refuses to suggest stopping it.
set_state service
export FAKE_PROBE_HOME=unknown FAKE_PROBE_DSH_HOME=unknown
run_install
check '(7b) an unreadable service identity still refuses with 3' "$?" 3
check '(7b) the note names the home as unknown' \
  "$(grep -c 'note: that service belongs to another install (unknown home) on the shared default port 3082; do not stop it' "$SB/stderr")" 1
check '(7b) an unknown home is still never suggested for stopping' "$(grep -c 'service stop' "$SB/stderr")" 0
check '(7b) an unknown home keeps the service running' \
  "$(grep -c 'Keep that service running' "$SB/stderr")" 1
check '(7b) an unknown home points at an isolated port' \
  "$(grep -c '^  DSH_SUPERAGENT_URL=http://127.0.0.1:<free port> bash ' "$SB/stderr")" 1
unset FAKE_PROBE_HOME FAKE_PROBE_DSH_HOME

# (7c) --check reports the same sentence, read-only, and adds no stop advice of its own.
set_state service
export FAKE_PROBE_HOME="$SB/other-install/home"
before=$(install_snapshot)
run_install --check
check '(7c) --check still passes with a foreign service' "$?" 0
check '(7c) --check prints the warning once' \
  "$(grep -c 'note: that service belongs to another install ('"$SB"'/other-install/home) on the shared default port 3082; do not stop it' "$SB/stdout")" 1
check '(7c) --check prints no stop advice' "$(grep -c 'service stop' "$SB/stdout")" 0
check '(7c) --check changed nothing' "$(install_snapshot)" "$before"
unset FAKE_PROBE_HOME

# (8) The real probe (no test seam) must not count itself as the service. It is invoked with `--profile`
# on its own command line, so without the self-PID skip a genuinely cold machine looks occupied. The
# unused profile and port make the expected answer empty regardless of what runs on this machine.
real_probe=$(python3 "$REPO/commands/superagent-service.py" probe \
  --profile spv-install-test-no-such-profile --url http://127.0.0.1:0 \
  --preset-patch "$SB/no-such-preset-default.patch.yml" 2>&1)
check '(8) the real probe does not count itself as the service' \
  "$(printf '%s\n' "$real_probe" | sed -n 's/^service_pids=//p')" ''
check '(8) the real probe does not count itself as an SPV session' \
  "$(printf '%s\n' "$real_probe" | sed -n 's/^spv_pids=//p')" ''
check '(8) the real probe reports the port from the URL' \
  "$(printf '%s\n' "$real_probe" | sed -n 's/^service_port=//p')" 0

# (8a) ... and it names the install each service PID belongs to from /proc/<pid>/environ: the two homes
# install.sh writes to. HOME supplies both defaults, which is what an older service that exported neither
# reports; /proc/self/environ makes the check exercise the real reading path rather than a fixture.
probe_homes() {
  env "$@" python3 - "$REPO/commands/superagent-service.py" <<'PY'
import importlib.util
import os
import sys

spec = importlib.util.spec_from_file_location('superagent_service_probe', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
identity = module.install_home_of(os.getpid())
print(' '.join(identity) if identity else 'unknown')
PY
}
check '(8a) the probe reads the homes a service was started with' \
  "$(probe_homes WHEELCHAIR_AGENT_HOME=/sandbox/home DSH_HOME=/sandbox/dsh)" '/sandbox/home /sandbox/dsh'
check '(8a) the probe falls back to HOME for an older service' \
  "$(probe_homes -u WHEELCHAIR_AGENT_HOME -u DSH_HOME HOME=/home/operator)" '/home/operator/.wheelchair-agent /home/operator/.dsh'

# (9) --check reports the old layout and a pending migration, and stays read-only. Removing the data
# root also removed the installed panel overlay, so the profile check is red for that one fact: the
# panel cannot start until install writes it again.
rm -rf "$SB/home/.wheelchair-agent"
mkdir -p "$SB/dsh/state/superagent/inbox"
printf '{"version":1,"revision":1,"values":{}}\n' > "$SB/dsh/state/superagent/panel-settings.json"
printf '{"id":"old-1","kind":"pr"}\n' > "$SB/dsh/state/superagent/inbox/old-1.json"
set_state
before=$(install_snapshot)
run_install --check
check '(9) --check with an old layout exits 2 for the missing panel overlay' "$?" 2
check '(9) --check reports the old layout' "$(grep -c '^note: data layout: old' "$SB/stdout")" 1
check '(9) --check reports the pending migration' "$(grep -c '^note: migration: pending' "$SB/stdout")" 1
check '(9) --check names the missing panel overlay' "$(grep -c 'panel overlay is missing at' "$SB/stdout")" 1
check '(9) --check changed nothing' "$(install_snapshot)" "$before"
check '(9) --check did not move the old settings file' \
  "$([ -f "$SB/dsh/state/superagent/panel-settings.json" ] && echo present || echo absent)" present

# (9b) Both layouts at once (an installed older copy kept writing the old path) are reported and untouched.
mkdir -p "$SB/home/.wheelchair-agent"
printf '{"version":1,"revision":2,"values":{}}\n' > "$SB/home/.wheelchair-agent/settings.json"
before=$(install_snapshot)
run_install --check
check '(9b) --check with both layouts exits 2 for the missing panel overlay' "$?" 2
check '(9b) --check reports both layouts' "$(grep -c '^note: data layout: both' "$SB/stdout")" 1
check '(9b) --check still reports the pending old inbox' "$(grep -c '^note: migration: pending' "$SB/stdout")" 1
check '(9b) --check names the missing panel overlay' "$(grep -c 'panel overlay is missing at' "$SB/stdout")" 1
check '(9b) --check changed nothing' "$(install_snapshot)" "$before"

# (10) A relative WHEELCHAIR_AGENT_HOME fails loudly before any install write.
set_state
before=$(install_snapshot)
(
  export HOME="$SB/home" DSH_HOME="$SB/dsh" SPV_BIN_DIR="$SB/local-bin" \
    SPV_QUEUE_DIR="$SB/queue" SPV_INSTALL_PROBE="$SB/tools/fake-probe" \
    FAKE_PROBE_SERVICE="$SERVICE_MARKER" FAKE_PROBE_SPV="$SPV_MARKER" \
    SPV_SERVICE_PORT=3082 WHEELCHAIR_AGENT_HOME=relative/root PATH="$SB/tools:$PATH" \
    SPV_INSTALL_SUPERAGENT_DIR="$VENDOR" SPV_INSTALL_SUPERAGENT_PNPM="$SB/tools/fake-pnpm" \
    FAKE_PNPM_LOG="$PNPM_LOG" FAKE_PNPM_FAIL="$PNPM_FAIL"
  bash "$INSTALL" --project tools/wheelchair-agent
) >"$SB/stdout" 2>"$SB/stderr"
check '(10) a relative data root exits 1' "$?" 1
check '(10) the failure names the absolute-path rule' \
  "$(grep -c 'WHEELCHAIR_AGENT_HOME must be an absolute path' "$SB/stdout")" 1
check '(10) the relative install changed nothing' "$(install_snapshot)" "$before"

# (11) --check compares the installed core binary with the checkout: stale is exit 2, a rerun repairs it.
set_state
run_install
check '(11) the pre-tamper install exits 0' "$?" 0
printf 'stale' >> "$SB/local-bin/wheelchair-agent-core"
run_install --check
check '(11) --check exits 2 on a stale core binary' "$?" 2
check '(11) --check reports the core binary differs' \
  "$(grep -c 'the Rust core binary at .* differs from this checkout' "$SB/stdout")" 1
run_install
check '(11) the repairing cold install exits 0' "$?" 0
run_install --check
check '(11) --check is clean after the repair' "$?" 0

# (12) A fresh install records the stamp; --check and --fingerprint are read-only and the stamp's
# components describe the files that were actually installed.
set_state
rm -rf "$SB/home/.wheelchair-agent"
run_install
check '(12) the fresh install exits 0' "$?" 0
STAMP=$SB/home/.wheelchair-agent/installed.json
PRESET_DIR_TEST=$SB/dsh/.agent-presets/spv
check '(12) the install wrote the stamp' "$([ -f "$STAMP" ] && echo yes || echo no)" yes
check '(12) the stamp is mode 0644' "$(stat -c '%a' "$STAMP" 2>/dev/null)" 644
check '(12) the panel binary was installed beside the core' "$(test -x "$SB/local-bin/wheelchair-agent-panel" && echo yes)" yes
check '(12) the wca-tools binary was installed beside the core' "$(test -x "$SB/local-bin/wca-tools" && echo yes)" yes
check '(12) the stamp has version 1, five components and the sandbox preset dir' \
  "$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const names=["preset","webui","bin","core","panel"]; const okc=names.every(n=>s.components[n]&&typeof s.components[n].digest==="string"&&s.components[n].files&&typeof s.components[n].files==="object"); process.stdout.write(s.version===1&&okc&&s.targets&&s.targets.presetDir===process.argv[2]?"yes":"no")' "$STAMP" "$PRESET_DIR_TEST" 2>/dev/null)" yes
before=$(install_snapshot)
run_install --check
check '(12) --check exits 0 after a fresh install' "$?" 0
check '(12) --check reports the stamp matches' \
  "$(grep -c '^OK: install stamp matches the installed files$' "$SB/stdout")" 1
check '(12) --check compares the panel binary' "$(grep -c 'panel binary matches this checkout' "$SB/stdout")" 1
check '(12) --check changed nothing, stamp included' "$(install_snapshot)" "$before"
run_install --fingerprint
check '(12) --fingerprint exits 0' "$?" 0
check '(12) --fingerprint printed parseable JSON' \
  "$(node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(v.version===1&&v.components&&v.components.preset?"yes":"no")' "$SB/stdout" 2>/dev/null)" yes
check '(12) --fingerprint changed nothing, stamp included' "$(install_snapshot)" "$before"

# (12b) The installed panel works from outside the checkout: start it from /tmp, read the token,
# check it answers 401 without a cookie, then stop it. No real port or service is touched.
ui_port=$((41000 + $$ % 7000))
ui_session="wca-install-test-$$"
ui_start_status=0
(
  cd /tmp || exit 1
  export HOME="$SB/home" DSH_HOME="$SB/dsh" SPV_BIN_DIR="$SB/local-bin" \
    WHEELCHAIR_AGENT_HOME="$SB/home/.wheelchair-agent" DSH_SUPERAGENT_STATE_DIR="$SB/dsh/state/superagent" \
    SPV_PANEL_UI_SESSION="$ui_session"
  "$SB/local-bin/wheelchair-agent" panel ui start --port "$ui_port" >"$SB/ui-start.out" 2>&1
) || ui_start_status=$?
# A Rust panel cold start under a fully loaded machine can take well over 2 seconds; poll ~15s so the
# concurrency load does not turn this into a false red. If the start already failed, stop early and
# print what it said (for example "port N is already owned by pid ...") instead of only showing a
# bare "expected 'yes', got 'no'".
ui_ok=no
ui_tries=0
while [ "$ui_tries" -lt 60 ]; do
  if [ -s "$SB/home/.wheelchair-agent/panel-token" ]; then ui_ok=yes; break; fi
  if [ "$ui_start_status" -ne 0 ]; then break; fi
  ui_tries=$((ui_tries + 1))
  sleep 0.25
done
if [ "$ui_ok" != yes ]; then
  printf 'FAIL  (12b) panel ui start exited %s; tail of %s:
' "$ui_start_status" "$SB/ui-start.out"
  tail -n 8 "$SB/ui-start.out" 2>/dev/null || true
fi
check '(12b) the installed panel starts from /tmp' "$ui_ok" yes
check '(12b) panel token is 0600' "$(stat -c '%a' "$SB/home/.wheelchair-agent/panel-token" 2>/dev/null)" 600
ui_code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:$ui_port/" 2>/dev/null || true)
check '(12b) the installed panel answers 401 without a cookie' "$ui_code" 401
(
  cd /tmp || exit 1
  export HOME="$SB/home" DSH_HOME="$SB/dsh" SPV_BIN_DIR="$SB/local-bin" \
    WHEELCHAIR_AGENT_HOME="$SB/home/.wheelchair-agent" DSH_SUPERAGENT_STATE_DIR="$SB/dsh/state/superagent" \
    SPV_PANEL_UI_SESSION="$ui_session"
  "$SB/local-bin/wheelchair-agent" panel ui stop >/dev/null 2>&1
) || true

# (13) Two fingerprint runs are identical, and the shell's fingerprint equals the stamp's components:
# install.sh and the stamp share one implementation.
run_install --fingerprint
cp "$SB/stdout" "$SB/fingerprint-1.json"
run_install --fingerprint
cp "$SB/stdout" "$SB/fingerprint-2.json"
check '(13) two --fingerprint runs print identical JSON' \
  "$(cmp -s "$SB/fingerprint-1.json" "$SB/fingerprint-2.json" && echo same || echo different)" same
check '(13) the fingerprint components equal the stamp components' \
  "$(node -e 'const fs=require("fs"); const {isDeepStrictEqual}=require("node:util"); const fp=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); const st=JSON.parse(fs.readFileSync(process.argv[2],"utf8")); process.stdout.write(isDeepStrictEqual(fp.components,st.components)?"yes":"no")' "$SB/fingerprint-1.json" "$STAMP" 2>/dev/null)" yes

# (14) A comment-only edit of the installed YAML is not stale; a real key is. Neither --check run writes.
printf '\n# a comment-only change\n' >> "$PRESET_DIR_TEST/agent.cordis.yml"
before=$(install_snapshot)
run_install --check
check '(14) --check exits 0 on a comment-only preset edit' "$?" 0
check '(14) --check says the preset still matches' \
  "$(grep -c '^OK: preset matches its sources' "$SB/stdout")" 1
check '(14) --check does not call the preset stale' \
  "$(grep -c 'the installed preset at .* differs from this checkout' "$SB/stdout")" 0
check '(14) the comment-only --check changed nothing' "$(install_snapshot)" "$before"
printf 'extra: 1\n' >> "$PRESET_DIR_TEST/agent.cordis.yml"
before=$(install_snapshot)
run_install --check
check '(14) --check exits 2 on a real preset edit' "$?" 2
check '(14) --check reports the preset differs' \
  "$(grep -c 'the installed preset at .* differs from this checkout' "$SB/stdout")" 1
check '(14) the stale --check changed nothing' "$(install_snapshot)" "$before"

# (15) A machine that predates the stamp passes --check with a note; the next install writes one again.
run_install
check '(15) the repairing install exits 0' "$?" 0
rm -f "$STAMP"
before=$(install_snapshot)
run_install --check
check '(15) --check without a stamp exits 0' "$?" 0
check '(15) --check notes that no stamp exists yet' \
  "$(grep -c '^note: no install stamp yet' "$SB/stdout")" 1
check '(15) --check without a stamp changed nothing' "$(install_snapshot)" "$before"
run_install
check '(15) the reinstall exits 0' "$?" 0
check '(15) the reinstall wrote the stamp again' "$([ -f "$STAMP" ] && echo yes || echo no)" yes

# (16) A corrupt stamp is a loud --check failure, not a silent "no stamp".
printf 'garbage\n' > "$STAMP"
run_install --check
check '(16) --check exits 2 on an unreadable stamp' "$?" 2
check '(16) --check says the stamp is unreadable' \
  "$(grep -c "the install stamp at .* is unreadable" "$SB/stdout")" 1
run_install
check '(16) the repairing install exits 0' "$?" 0
run_install --check
check '(16) --check is clean after rewriting the stamp' "$?" 0

# (17) The headline scenario: a merged PR changes the checkout's *source* preset, not the installed copy.
# A comment-only source change must pass --check; a real value change in the same file must fail it.
# The rendered preset embeds the checkout path, so this has to run against the real checkout; a
# cross-process lock keeps the brief source edit from racing another suite, and a waiter that cannot get
# in says who holds it (pid and start time) instead of degrading into a suite timeout.
if node "$REPO/tests/lib/test-resources.mjs" acquire checkout-preset --pid $$ \
  --root "${WCA_TEST_SYSTEM_TMP:-${TMPDIR:-/tmp}}" --timeout 120000 \
  --token-file "$CHECKOUT_LOCK_TOKEN" 2>"$SB/checkout-lock.err"; then
  CHECKOUT_LOCKED=1
  SRC_CORDIS=$REPO/preset/agent.cordis.yml
  SRC_BACKUP=$SB/source-agent.cordis.yml.bak
  cp "$SRC_CORDIS" "$SRC_BACKUP"
  printf '\n# a comment-only source change (as in a merged docs PR)\n' >> "$SRC_CORDIS"
  before=$(install_snapshot)
  run_install --check
  check '(17) --check exits 0 on a comment-only source preset change' "$?" 0
  check '(17) --check says the source preset matches' \
    "$(grep -c '^OK: preset matches its sources' "$SB/stdout")" 1
  check '(17) --check does not call the source preset stale' \
    "$(grep -c 'the installed preset at .* differs from this checkout' "$SB/stdout")" 0
  check '(17) the comment-only source --check changed nothing' "$(install_snapshot)" "$before"
  printf 'extra: 1\n' >> "$SRC_CORDIS"
  run_install --check
  check '(17) --check exits 2 on a real source preset change' "$?" 2
  check '(17) --check reports the source preset differs' \
    "$(grep -c 'the installed preset at .* differs from this checkout' "$SB/stdout")" 1
  cp "$SRC_BACKUP" "$SRC_CORDIS"
  rm -f "$SRC_BACKUP"
  run_install --check
  check '(17) --check is clean again after restoring the source' "$?" 0
  release_checkout_lock
else
  bad '(17) could not prepare the changed checkout source preset' "$(cat "$SB/checkout-lock.err")"
fi

# (18) --project records the successful install as that project's deployment, through the installed CLI
# and the real registry writer. A rerun is idempotent, a plain install (no --project) is refused without a
# match, --check stays read-only, and a malformed project is rejected before any work.
DEPLOYMENTS="$SB/home/.wheelchair-agent/deployments.json"
registry_value() {
  node -e 'const fs=require("fs"); const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")).deployments; const e=d.find(x=>x.project===process.argv[2])||{}; process.stdout.write(String(e[process.argv[3]] ?? ""))' \
    "$DEPLOYMENTS" "$1" "$2" 2>/dev/null
}
registry_top() {
  node -e 'const fs=require("fs"); const v=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); const d=v.deployments; process.stdout.write(String(process.argv[2]==="version" ? v.version : d.length))' \
    "$DEPLOYMENTS" "$1" 2>/dev/null
}
set_state
rm -f "$DEPLOYMENTS"
# `deployment add` records the GitHub repository of the project checkout; make the checkouts (and their
# origins) real so the registry writer infers them exactly as it would on the operator's machine.
mkdir -p "$SB/home/bioagentforge/tools/demo" "$SB/home/bioagentforge/tools/demo2"
git -C "$SB/home/bioagentforge/tools/demo" init -q
git -C "$SB/home/bioagentforge/tools/demo" remote add origin https://github.com/nihaoWX/demo.git
git -C "$SB/home/bioagentforge/tools/demo2" init -q
git -C "$SB/home/bioagentforge/tools/demo2" remote add origin https://github.com/nihaoWX/demo2.git
run_install --project tools/demo
check '(18) the --project install exits 0' "$?" 0
check '(18) the install wrote the deployment registry' "$([ -f "$DEPLOYMENTS" ] && echo yes || echo no)" yes
check '(18) the registry has version 1' "$(registry_top version)" 1
check '(18) the registry holds exactly one deployment' "$(registry_top count)" 1
check '(18) the entry names the project' "$(registry_value tools/demo project)" tools/demo
check '(18) the entry uses the project state directory' "$(registry_value tools/demo stateDir)" "$SB/dsh/state/superagent/demo"
check '(18) the entry queue is <stateDir>/spv' "$(registry_value tools/demo queueDir)" "$SB/dsh/state/superagent/demo/spv"
check '(18) the entry records the checkout repository' "$(registry_value tools/demo repository)" nihaoWX/demo
check '(18) the entry records the first free port' "$(registry_value tools/demo port)" 3082
check '(18) the install rendered the instance overlay' "$([ -f "$SB/home/.wheelchair-agent/deployments/demo.yml" ] && echo yes || echo no)" yes
check '(18) the overlay carries the port and state directory' \
  "$(grep -c 'port: 3082' "$SB/home/.wheelchair-agent/deployments/demo.yml")" 1
check '(18) the overlay names the project state directory' \
  "$(grep -c "^    stateDir: .*$SB/dsh/state/superagent/demo\"" "$SB/home/.wheelchair-agent/deployments/demo.yml")" 1
check '(18) the entry records the profile' "$(registry_value tools/demo profile)" wca
stamp_sha=$(node -e 'const fs=require("fs"); try { process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).commit ?? "")) } catch {}' "$STAMP" 2>/dev/null)
check '(18) the entry records the commit from installed.json' "$(registry_value tools/demo installedSha)" "$stamp_sha"
check '(18) installed.json really carries the checkout commit' "$stamp_sha" "$(git -C "$REPO" rev-parse HEAD)"
check '(18) the install reports what it registered' \
  "$(grep -c "^OK: deployment registry: tools/demo -> $SB/dsh/state/superagent/demo/spv$" "$SB/stdout")" 1
cp "$DEPLOYMENTS" "$SB/registry-18.json"

run_install --project tools/demo
check '(18) the rerun exits 0' "$?" 0
check '(18) the rerun leaves the registry byte-identical' "$(cmp -s "$DEPLOYMENTS" "$SB/registry-18.json" && echo same || echo different)" same
check '(18) the rerun says the entry is unchanged' \
  "$(grep -c 'already registered with these values; nothing changed' "$SB/stdout")" 1

run_install --project tools/demo2
check '(18) a second project install exits 0' "$?" 0
check '(18) the second project gets its own state directory' "$(registry_value tools/demo2 stateDir)" "$SB/dsh/state/superagent/demo2"
check '(18) the second project gets the next free port' "$(registry_value tools/demo2 port)" 3083
check '(18) the second project renders its own instance' "$([ -f "$SB/home/.wheelchair-agent/deployments/demo2.yml" ] && echo yes || echo no)" yes
check '(18) the second project records the same commit' "$(registry_value tools/demo2 installedSha)" "$stamp_sha"
cp "$DEPLOYMENTS" "$SB/registry-18.json"

run_install_raw
check '(18) a plain install without --project is refused now' "$?" 2
check '(18) the refusal explains migration and the project flag' "$(grep -c 'FAIL: install.sh needs --project' "$SB/stderr")" 1
check '(18) a refused plain install leaves the registry byte-identical' "$(cmp -s "$DEPLOYMENTS" "$SB/registry-18.json" && echo same || echo different)" same

run_install --check --project tools/beta
check '(18) --check --project exits 0' "$?" 0
check '(18) --check --project writes nothing' "$(cmp -s "$DEPLOYMENTS" "$SB/registry-18.json" && echo same || echo different)" same
check '(18) --check --project says it is read-only' \
  "$(grep -c '^note: --check is read-only: the deployment entry and instance overlay for tools/beta are written by a real install, nothing was written now$' "$SB/stdout")" 1
check '(18) --check did not register the project' "$(registry_value tools/beta project)" ''

run_install --project notaproject
check '(18) a malformed project is a usage error' "$?" 2
check '(18) the usage error names the expected shape' \
  "$(grep -c '^FAIL: --project must be "tools/<name>" or "research/<name>", got notaproject$' "$SB/stderr")" 1
check '(18) the rejected install left the registry byte-identical' \
  "$(cmp -s "$DEPLOYMENTS" "$SB/registry-18.json" && echo same || echo different)" same
run_install --project tools/
check '(18) an empty project name is a usage error' "$?" 2
check '(18) the empty-name error changed the registry' \
  "$(cmp -s "$DEPLOYMENTS" "$SB/registry-18.json" && echo same || echo different)" same

# (19) --project is required: without it install.sh may only infer a unique registered deployment from this
# checkout's repository/path. Zero or several matches stop with the registry listed; a unique match proceeds
# and --check stays read-only either way.
set_state
rm -rf "$SB/home/bioagentforge"
rm -f "$DEPLOYMENTS"
mkdir -p "$SB/home/bioagentforge/tools/wheelchair-agent" "$SB/home/bioagentforge/tools/other"
for repo in wheelchair-agent other; do
  git -C "$SB/home/bioagentforge/tools/$repo" init -q
  git -C "$SB/home/bioagentforge/tools/$repo" remote add origin "$(git -C "$REPO" config --get remote.origin.url)"
done
run_install --project tools/wheelchair-agent
check '(19) the wheelchair-agent deployment installs' "$?" 0
inferred_registry=$(sha256sum "$DEPLOYMENTS" | cut -d' ' -f1)

run_install_raw --check
check '(19) --check infers the unique deployment' "$?" 0
check '(19) the inferred project is reported' "$(grep -c '^note: inferred deployment: tools/wheelchair-agent' "$SB/stdout")" 1
check '(19) inferred --check did not touch the registry' "$(sha256sum "$DEPLOYMENTS" | cut -d' ' -f1)" "$inferred_registry"

run_install --project tools/other
check '(19) a second project installs' "$?" 0
run_install_raw --check
check '(19) an ambiguous checkout is refused' "$?" 2
check '(19) the ambiguity names both projects' "$(grep -c 'matches more than one registered deployment: tools/other, tools/wheelchair-agent' "$SB/stderr")" 1

before_none=$(sha256sum "$DEPLOYMENTS" | cut -d' ' -f1)
rm -rf "$SB/home/bioagentforge/tools/wheelchair-agent" "$SB/home/bioagentforge/tools/other"
run_install_raw --check
check '(19) a checkout matching no deployment is refused' "$?" 2
check '(19) the zero-match error says so' "$(grep -c 'does not match a registered deployment' "$SB/stderr")" 1
check '(19) the zero-match error lists the registry' "$(grep -c 'registered deployments: tools/other, tools/wheelchair-agent' "$SB/stderr")" 1
check '(19) the refused inference left the registry alone' "$(sha256sum "$DEPLOYMENTS" | cut -d' ' -f1)" "$before_none"
rm -rf "$SB/home/bioagentforge"

# ---- case 20: a stale core artifact is not silently "consistent"
FAKE_CORE=$SB/fake-core
cp "$REPO/build/artifacts/wheelchair-agent-core-linux-x64" "$FAKE_CORE"
chmod 0755 "$FAKE_CORE"
FAKE_STAMP=$SB/fake-core-stamp.json
cat > "$FAKE_STAMP" <<'JSON'
{"version":1,"commit":"deadbeef","builtAt":"2000-01-01T00:00:00.000Z","sources":"sha256:0000000000000000000000000000000000000000000000000000000000000000","cargo":"cargo 0.0.0","artifact":{"file":"fake-core","sha256":"sha256:1111111111111111111111111111111111111111111111111111111111111111"}}
JSON
before_stale=$(install_snapshot)
run_install_core "$FAKE_CORE" "$FAKE_STAMP" --check --project tools/wheelchair-agent
check '(20) --check fails for a stale core artifact' "$?" 2
check '(20) stale --check names the build command' "$(grep -c 'predates the current Rust sources; run "bash build/build-core.sh"' "$SB/stdout")" 1
check '(20) stale --check wrote nothing' "$(install_snapshot)" "$before_stale"

run_install_core "$FAKE_CORE" "$FAKE_STAMP" --project tools/wheelchair-agent
check '(20) a real install refuses a stale core artifact' "$?" 1
check '(20) stale install says it refused' "$(grep -c 'refusing to install it' "$SB/stdout")" 1
check '(20) stale install wrote nothing' "$(install_snapshot)" "$before_stale"

run_install_core "$FAKE_CORE" "$FAKE_STAMP" --fingerprint
check '(20) --fingerprint stays successful while stale' "$?" 0
check '(20) --fingerprint wrote nothing' "$(install_snapshot)" "$before_stale"

# A pre-stamp checkout has no core-stamp.json: an artifact older than the Rust sources must still fail.
OLD_CORE=$SB/old-core
cp "$REPO/build/artifacts/wheelchair-agent-core-linux-x64" "$OLD_CORE"
chmod 0755 "$OLD_CORE"
touch -t 200001010000 "$OLD_CORE"
run_install_core "$OLD_CORE" "$SB/no-such-stamp.json" --check --project tools/wheelchair-agent
check '(20) --check falls back to mtime without a stamp' "$?" 2
check '(20) mtime fallback is named' "$(grep -c 'mtime fallback' "$SB/stdout")" 1
check '(20) mtime fallback still names the build command' "$(grep -c 'build/build-core.sh' "$SB/stdout")" 3

# The fresh artifact this checkout built must pass, if the build wrote a stamp.
if [ -f "$REPO/build/artifacts/core-stamp.json" ]; then
  run_install_raw --check --project tools/wheelchair-agent
  check '(20) a freshly built artifact passes --check' "$?" 0
  check '(20) fresh --check reports source agreement' "$(grep -c 'core artifact was built from these Rust sources' "$SB/stdout")" 1
fi

run_install_core "$FAKE_CORE" "$FAKE_STAMP" --project tools/wheelchair-agent --allow-stale-core
check '(20) --allow-stale-core installs anyway' "$?" 0
check '(20) the escape hatch warns' "$(grep -c 'WARNING: installing a stale Rust core artifact' "$SB/stderr")" 1

# ---- case 21: an older panel host holding panel.port is reported, never killed
# The pre-#58 panel was a plain `cli.js panel --foreground` host. A cold install reuses panel.port and
# replaces webui/lib/client.js underneath it, so the browser gets the new bundle from the old page shell.
# Both `--check` and a real install name the holder and the exact commands (the install must not signal it),
# and detection reads /proc and settings only. The process table is a sandbox (WHEELCHAIR_PROC_ROOT) and the
# listener is injected (SPV_INSTALL_PANEL_HOLDER), so nothing real is inspected or signalled.
FAKE_PROC=$SB/install-proc
LEGACY_PID=4910
rm -rf "$FAKE_PROC"
mkdir -p "$FAKE_PROC/$LEGACY_PID"
printf 'node\0%s/cli.js\0panel\0--foreground\0--port\03080\0' "$SB/local-bin" > "$FAKE_PROC/$LEGACY_PID/cmdline"
export WHEELCHAIR_PROC_ROOT="$FAKE_PROC"
export SPV_INSTALL_PANEL_HOLDER="$LEGACY_PID"

# Case 20 left a fabricated stale core installed; a real install restores the checkout's artifact and is
# also the "after install" path that must report the older host.
run_install_raw --project tools/wheelchair-agent
check '(21) the install succeeds with the older panel host running' "$?" 0
check '(21) the install reports the older panel host' "$(grep -c 'note: port 3080 is held by pid 4910, an older panel host' "$SB/stdout")" 1
check '(21) the install does not fail over the panel' "$(grep -c '^FAIL:' "$SB/stdout")" 0

before_panel=$(install_snapshot)
run_install_raw --check --project tools/wheelchair-agent
check '(21) --check succeeds while reporting the older panel host' "$?" 0
check '(21) --check names the port and pid' "$(grep -c 'note: port 3080 is held by pid 4910, an older panel host' "$SB/stdout")" 1
check '(21) --check gives the replacement commands' "$(grep -c 'then "wheelchair-agent panel start --detach"' "$SB/stdout")" 1
check '(21) reporting the older host wrote nothing' "$(install_snapshot)" "$before_panel"

# A current panel instance (shared wca profile + the installed overlay) is what the install itself
# starts: no note for it, and the overlay path keeps it out of the old shape.
printf 'node\0/usr/bin/dsh\0--profile\0wca\0--patch\0%s/deployments/panel.yml\0--no-open\0' "$SB/home/.wheelchair-agent" > "$FAKE_PROC/$LEGACY_PID/cmdline"
run_install_raw --check --project tools/wheelchair-agent
check '(21) a current panel instance passes --check' "$?" 0
check '(21) a current panel instance needs no note' "$(grep -c 'an older panel host' "$SB/stdout")" 0

# The intermediate panel profile (`wheelchair-agent` + the preset overlay) predates the shared wca
# profile. It still owes the port, so it is reported exactly like the pre-#58 host.
printf 'node\0/usr/bin/dsh\0--profile\0wheelchair-agent\0--patch\0%s/.agent-presets/spv/panel.patch.yml\0--no-open\0' "$SB/dsh" > "$FAKE_PROC/$LEGACY_PID/cmdline"
run_install_raw --check --project tools/wheelchair-agent
check '(21) the intermediate panel profile is reported as older' "$(grep -c 'note: port 3080 is held by pid 4910, an older panel host' "$SB/stdout")" 1
unset WHEELCHAIR_PROC_ROOT SPV_INSTALL_PANEL_HOLDER

# ---- case 22: the single-deployment profile moved from "superagent" to "wca" whole; --check never
# migrates, install does it once. The old name must not silently pass --check, a real install renames the
# directory (so node_modules links and the webui package follow), and a directory already at the new name
# wins while the old one is only reported: deleting it is the operator's call.
mv "$SB/dsh/profiles/wca" "$SB/dsh/profiles/superagent"
before_migrate=$(install_snapshot)
run_install_raw --check --project tools/wheelchair-agent
check '(22) --check does not pass with only the old superagent profile' "$?" 2
check '(22) --check names the old profile in the copy-paste fix' "$(grep -c 'the old "superagent" profile is still installed' "$SB/stdout")" 1
check '(22) --check says to run install.sh to move it' "$(grep -c 'fix: run "bash install.sh" from the wheelchair-agent checkout' "$SB/stdout")" 1
check '(22) --check wrote nothing' "$(install_snapshot)" "$before_migrate"

run_install_raw --project tools/wheelchair-agent
check '(22) the install migrates the old profile' "$?" 0
check '(22) the install reports the whole-directory move' "$(grep -c 'migrated: superagent -> wca' "$SB/stdout")" 1
check '(22) the new profile exists' "$([ -d "$SB/dsh/profiles/wca" ] && echo yes)" yes
check '(22) the old profile is gone' "$([ ! -e "$SB/dsh/profiles/superagent" ] && echo yes)" yes
check '(22) the moved profile keeps the webui package' "$([ -f "$SB/dsh/profiles/wca/node_modules/wheelchair-agent-webui/package.json" ] && echo yes)" yes
check '(22) the moved profile records its links' "$([ -f "$SB/dsh/profiles/wca/profile-links.json" ] && echo yes)" yes

mkdir -p "$SB/dsh/profiles/superagent"
printf 'stale\n' > "$SB/dsh/profiles/superagent/keep-me"
run_install_raw --project tools/wheelchair-agent
check '(22) both names: the install still succeeds' "$?" 0
check '(22) both names: the note names the leftover directory' "$(grep -c 'profiles/superagent still exists; the deployments now use "wca"' "$SB/stdout")" 1
check '(22) both names: the old directory is not deleted' "$(cat "$SB/dsh/profiles/superagent/keep-me" 2>/dev/null)" 'stale'
rm -rf "$SB/dsh/profiles/superagent"

# ---- case 23 (testInstallSyncsSpvWebProfile): the browser-shaped SPV host is installed by default.
# spv.surface only selects which host `wheelchair-agent spv` starts; a plain (tui default) install renders
# wca-spv-web, its four plugin files and deployments/spv.yml. The installed CLI and doctor must agree with
# install.sh --check, including when a plugin file or the overlay is removed.
installed_profiles_check() {
  (
    export HOME="$SB/home" DSH_HOME="$SB/dsh" \
      WHEELCHAIR_AGENT_HOME="$SB/home/.wheelchair-agent" \
      DSH_SUPERAGENT_STATE_DIR="$SB/dsh/state/superagent"
    "$SB/local-bin/wheelchair-agent" profiles check
  )
}
doctor_row_status() {
  (
    cd "$REPO" || exit 1
    export HOME="$SB/home" DSH_HOME="$SB/dsh" \
      WHEELCHAIR_AGENT_HOME="$SB/home/.wheelchair-agent" \
      DSH_SUPERAGENT_STATE_DIR="$SB/dsh/state/superagent"
    "$SB/local-bin/wheelchair-agent" doctor --json
  ) >"$SB/doctor.json" 2>"$SB/doctor-stderr"
  node -e 'const fs = require("node:fs"); const report = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); const row = report.checks.find(item => item.id === process.argv[2]); process.stdout.write(row ? row.status : "missing")' \
    "$SB/doctor.json" profiles.wca-spv-web
}
testInstallSyncsSpvWebProfile() {
  rm -rf "$SB/dsh/profiles/wca-spv-web" "$SB/home/.wheelchair-agent/deployments/spv.yml"
  run_install_raw --project tools/wheelchair-agent
  check '(23) a plain (tui) install exits 0' "$?" 0
  check '(23) it renders wca-spv-web' "$([ -d "$SB/dsh/profiles/wca-spv-web" ] && echo yes)" yes
  check '(23) it writes the SPV browser overlay' "$([ -f "$SB/home/.wheelchair-agent/deployments/spv.yml" ] && echo yes)" yes
  for plugin in tools.js cron-plugin.js restart-command.js sys-prompt.js; do
    check "(23) the preset ships $plugin" \
      "$([ -f "$SB/dsh/.agent-presets/spv/src/spv/$plugin" ] && echo yes)" yes
    check "(23) the wca-spv-web patch references $plugin" \
      "$(grep -q "src/spv/$plugin" "$SB/dsh/profiles/wca-spv-web/cordis.patch.yml" && echo yes)" yes
  done
  run_install_raw --check --project tools/wheelchair-agent
  check '(23) --check passes with wca-spv-web installed' "$?" 0
  check '(23) --check reports the four profiles' \
    "$(grep -c 'the wca, wca-spv-tui, wca-spv-web and wca-subspv profiles' "$SB/stdout")" 1

  check '(23) installed doctor passes profiles.wca-spv-web' \
    "$(doctor_row_status)" pass

  mv "$SB/home/.wheelchair-agent/deployments/spv.yml" "$SB/home/.wheelchair-agent/deployments/spv.yml.away"
  check '(23) installed doctor fails profiles.wca-spv-web when the overlay is gone' \
    "$(doctor_row_status)" fail
  run_install_raw --check --project tools/wheelchair-agent
  check '(23) --check exits 2 when the overlay is gone' "$?" 2
  mv "$SB/home/.wheelchair-agent/deployments/spv.yml.away" "$SB/home/.wheelchair-agent/deployments/spv.yml"

  rm -rf "$SB/dsh/profiles/wca-spv-web"
  run_install_raw --check --project tools/wheelchair-agent
  check '(23) --check exits 2 when wca-spv-web is deleted' "$?" 2
  check '(23) it names the missing browser profile' \
    "$(grep -c 'profile "wca-spv-web" is missing' "$SB/stdout")" 1
  installed_profiles_check >"$SB/profiles-stdout" 2>"$SB/profiles-stderr"
  check '(23) profiles check exits 1 when wca-spv-web is deleted' "$?" 1
  check '(23) profiles check names the missing browser profile' \
    "$(grep -c 'profile "wca-spv-web" is missing' "$SB/profiles-stdout")" 1

  run_install_raw --project tools/wheelchair-agent
  check '(23) a reinstall restores wca-spv-web' "$?" 0
  check '(23) wca-spv-web exists after the reinstall' "$([ -d "$SB/dsh/profiles/wca-spv-web" ] && echo yes)" yes
  run_install_raw --check --project tools/wheelchair-agent
  check '(23) --check is clean again' "$?" 0
  installed_profiles_check >"$SB/profiles-stdout" 2>"$SB/profiles-stderr"
  check '(23) the installed profiles check passes after the reinstall' "$?" 0
  check '(23) the installed profiles check reports the four profiles' \
    "$(grep -c 'the wca, wca-spv-tui, wca-spv-web and wca-subspv profiles' "$SB/profiles-stdout")" 1
  check '(23) installed doctor passes after the reinstall' "$(doctor_row_status)" pass

  rm -f "$SB/dsh/.agent-presets/spv/src/spv/sys-prompt.js"
  installed_profiles_check >"$SB/profiles-stdout" 2>"$SB/profiles-stderr"
  check '(23) profiles check exits 1 when a preset plugin file is gone' "$?" 1
  check '(23) profiles check names the dangling plugin files' \
    "$(grep -c 'plugin files referenced by .* are missing under' "$SB/profiles-stdout")" 1
  check '(23) profiles check names sys-prompt.js' \
    "$(grep -c 'sys-prompt.js' "$SB/profiles-stdout")" 1
  check '(23) installed doctor fails profiles.wca-spv-web when a plugin file is gone' \
    "$(doctor_row_status)" fail
  run_install_raw --check --project tools/wheelchair-agent
  check '(23) --check exits 2 when a preset plugin file is gone' "$?" 2

  run_install_raw --project tools/wheelchair-agent
  check '(23) a reinstall restores the preset plugin file' "$?" 0
  check '(23) the preset plugin file is back' \
    "$([ -f "$SB/dsh/.agent-presets/spv/src/spv/sys-prompt.js" ] && echo yes)" yes
  installed_profiles_check >"$SB/profiles-stdout" 2>"$SB/profiles-stderr"
  check '(23) the installed profiles check is clean again' "$?" 0
  check '(23) installed doctor passes again' "$(doctor_row_status)" pass
}
testInstallSyncsSpvWebProfile

# ---- case 24: --check compares the installed panel's bytes with the checkout artifact, not just its
# existence. check_core_binary computes the checkout digest from build/artifacts/wheelchair-agent-panel-linux-x64
# via install-stamp.js, so one changed byte in the installed copy must fail with exactly one panel line.
set_state
run_install_raw --project tools/wheelchair-agent
check '(24) the pre-tamper panel install exits 0' "$?" 0
printf 'x' >> "$SB/local-bin/wheelchair-agent-panel"
run_install_raw --check --project tools/wheelchair-agent
check '(24) --check exits 2 on a stale panel binary' "$?" 2
check '(24) --check reports the panel binary differs exactly once' \
  "$(grep -c 'the Rust panel binary at .* differs from this checkout' "$SB/stdout")" 1
check '(24) the stale panel does not blame the core binary' \
  "$(grep -c 'the Rust core binary at .* differs from this checkout' "$SB/stdout")" 0
cp "$PANEL_ARTIFACT" "$SB/local-bin/wheelchair-agent-panel"
chmod 0755 "$SB/local-bin/wheelchair-agent-panel"
run_install_raw --check --project tools/wheelchair-agent
check '(24) --check is clean after restoring the panel' "$?" 0
check '(24) the restored panel reports no difference' \
  "$(grep -c 'the Rust panel binary at .* differs from this checkout' "$SB/stdout")" 0

# ---- case 24b: --check compares the installed wca-tools bytes with the checkout artifact.
set_state
run_install_raw --project tools/wheelchair-agent
check '(24b) the pre-tamper wca-tools install exits 0' "$?" 0
printf 'x' >> "$SB/local-bin/wca-tools"
run_install_raw --check --project tools/wheelchair-agent
check '(24b) --check exits 2 on a stale wca-tools binary' "$?" 2
check '(24b) --check reports the wca-tools binary differs exactly once' \
  "$(grep -c 'the wca-tools at .* differs from this checkout' "$SB/stdout")" 1
cp "$WCA_TOOLS_ARTIFACT" "$SB/local-bin/wca-tools"
chmod 0755 "$SB/local-bin/wca-tools"
run_install_raw --check --project tools/wheelchair-agent
check '(24b) --check is clean after restoring wca-tools' "$?" 0
check '(24b) the restored wca-tools reports no difference' \
  "$(grep -c 'the wca-tools at .* differs from this checkout' "$SB/stdout")" 0

# ---- case 25: --port is the way out of a shared machine. It is validated before any work, it shows up
# in --help, and it is authoritative: the probe still reports 3082 here, but an explicit --port must
# reach both the registry entry and the rendered instance overlay. This is the command the foreign-service
# refusal tells an agent to run, so it has to actually install on that port.
set_state
run_install_raw --check --port
check '(25) --port without a value is a usage error' "$?" 2
check '(25) the missing value says what to pass' \
  "$(grep -c -- 'FAIL: --port needs a value' "$SB/stderr")" 1
run_install_raw --port not-a-port --check
check '(25) a non-numeric --port is a usage error' "$?" 2
check '(25) the non-numeric error names the bad value' \
  "$(grep -c -- 'FAIL: --port must be a TCP port number, got not-a-port' "$SB/stderr")" 1
run_install_raw --port=70000 --check
check '(25) an out-of-range --port is a usage error' "$?" 2
check '(25) the out-of-range error names the range' \
  "$(grep -c -- 'FAIL: --port must be between 1 and 65535, got 70000' "$SB/stderr")" 1
bash "$INSTALL" --help >"$SB/stdout" 2>"$SB/stderr"
check '(25) --help documents --port as the shared-machine remedy' \
  "$(grep -c -- '--port         TCP port to register and start this install on (default 3082, machine-wide)' "$SB/stdout")" 1

PORT_HOME=$SB/port-home
PORT_STATE=$SB/port-dsh
# Same hermetic fixtures the main sandbox uses: install.sh resolves the plugin checkout and the dsh-tui
# donor packages relative to HOME / DSH_HOME, so a fresh pair of homes needs its own markers.
mkdir -p "$PORT_HOME/opt/dsh-plugins/dsh-superagent" \
  "$PORT_STATE/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui" \
  "$PORT_STATE/profiles/dsh-tui/node_modules/@mars-sea/dsh-commandcode-provider" \
  "$PORT_STATE/profiles/dsh-tui/node_modules/billion-context" \
  "$PORT_STATE/profiles/superagent"
printf '{"name":"dsh-superagent","version":"0.0.0-test"}\n' > "$PORT_HOME/opt/dsh-plugins/dsh-superagent/package.json"
printf '{"name":"dsh-profile-dsh-tui","private":true,"dependencies":{}}\n' > "$PORT_STATE/profiles/dsh-tui/package.json"
(
  export HOME="$PORT_HOME" DSH_HOME="$PORT_STATE" SPV_BIN_DIR="$SB/local-bin" \
    SPV_QUEUE_DIR="$SB/port-queue" SPV_INSTALL_PROBE="$SB/tools/fake-probe" \
    FAKE_PROBE_SERVICE="$SERVICE_MARKER" FAKE_PROBE_SPV="$SPV_MARKER" \
    SPV_SERVICE_PORT=3082 PATH="$SB/tools:$PATH" SPV_PROJECTS_ROOT="$PORT_HOME/bioagentforge" \
    WHEELCHAIR_AGENT_HOME="$PORT_HOME/.wheelchair-agent" \
    DSH_SUPERAGENT_STATE_DIR="$PORT_STATE/state/superagent" \
    SPV_INSTALL_SUPERAGENT_DIR="$VENDOR" SPV_INSTALL_SUPERAGENT_PNPM="$SB/tools/fake-pnpm" \
    FAKE_PNPM_LOG="$PNPM_LOG" FAKE_PNPM_FAIL="$PNPM_FAIL"
  unset SPV_INBOX_DIR SPV_PREPARE_LOG FAKE_PROBE_HOME FAKE_PROBE_DSH_HOME
  bash "$INSTALL" --port 3092 --project tools/wheelchair-agent
) >"$SB/stdout" 2>"$SB/stderr"
check '(25) a cold install accepts --port' "$?" 0
PORT_DEPLOYMENTS="$PORT_HOME/.wheelchair-agent/deployments.json"
check '(25) the registry entry records the explicit port' \
  "$(node -e 'const fs=require("fs"); const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")).deployments; const e=d.find(x=>x.project===process.argv[2])||{}; process.stdout.write(String(e.port ?? ""))' \
    "$PORT_DEPLOYMENTS" tools/wheelchair-agent 2>/dev/null)" 3092
check '(25) the instance overlay carries the explicit port' \
  "$(grep -c '^    port: 3092$' "$PORT_HOME/.wheelchair-agent/deployments/wheelchair-agent.yml")" 1

# ---- case 26: the installer owns the vendored dsh-superagent build
# Case 25 installed a second home into the shared bin directory, so restore this sandbox's wrappers first
# (the same cold-install path; its stamp is what the checks below compare against).
run_install_raw --project tools/wheelchair-agent
check '(26) the main sandbox reinstall exits 0' "$?" 0
# The cold install in case 2 already built the fixture once; its digest is in the install stamp.
check '(26) the install stamp records the vendored build' \
  "$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const c=s.components&&s.components.superagent; process.stdout.write(typeof c?.digest === "string" && c.digest.startsWith("sha256:") ? "yes" : "no")' \
    "$SB/home/.wheelchair-agent/installed.json" 2>/dev/null)" yes
check '(26) the vendor fixture has a lib built by the fake pnpm' \
  "$([ -f "$VENDOR/lib/index.js" ] && echo yes || echo no)" yes
run_install_raw --check --project tools/wheelchair-agent
check '(26) --check passes against the fresh build' "$?" 0
check '(26) --check reports the vendored build' "$(grep -c '^OK: vendored dsh-superagent build present' "$SB/stdout")" 1

# (a) changing one source line makes --check fail until install rebuilds: the fingerprint covers src/.
printf '\n// local edit\n' >> "$VENDOR/src/index.ts"
before_vendor_check=$(install_snapshot)
run_install_raw --check --project tools/wheelchair-agent
check '(26a) --check fails after a source edit' "$?" 2
check '(26a) the failure names the vendored build' \
  "$(grep -c 'the vendored dsh-superagent build does not match its sources' "$SB/stdout")" 1
check '(26a) --check wrote nothing' "$(install_snapshot)" "$before_vendor_check"

# (b) a real install rebuilds and clears the failure.
run_install_raw --project tools/wheelchair-agent
check '(26b) install rebuilds after a source edit' "$?" 0
check '(26b) install says it built the plugin' "$(grep -c '^OK: built the vendored dsh-superagent' "$SB/stdout")" 1
run_install_raw --check --project tools/wheelchair-agent
check '(26b) --check passes again after the rebuild' "$?" 0

# (c) an unchanged build is not rebuilt on every install.
builds_before=$(grep -c '^build$' "$PNPM_LOG" 2>/dev/null || true)
run_install_raw --project tools/wheelchair-agent
check '(26c) a matching build is left alone' "$?" 0
check '(26c) the current-build line is reported' "$(grep -c '^OK: vendored dsh-superagent build is current' "$SB/stdout")" 1
builds_after=$(grep -c '^build$' "$PNPM_LOG" 2>/dev/null || true)
check '(26c) no extra build ran' "$builds_after" "$builds_before"

# (d) a missing lib is a --check failure and a rebuild; node_modules is not touched.
rm -rf "$VENDOR/lib"
run_install_raw --check --project tools/wheelchair-agent
check '(26d) --check fails with no build output' "$?" 2
check '(26d) the failure names the missing lib' \
  "$(grep -c 'has no build output' "$SB/stdout")" 1
install_lines_before=$(grep -c '^install --frozen-lockfile$' "$PNPM_LOG" 2>/dev/null || true)
run_install_raw --project tools/wheelchair-agent
check '(26d) install rebuilds a missing lib' "$?" 0
install_lines_after=$(grep -c '^install --frozen-lockfile$' "$PNPM_LOG" 2>/dev/null || true)
check '(26d) an existing node_modules skips pnpm install' "$install_lines_after" "$install_lines_before"

# (e) a missing node_modules runs the frozen install before the build.
rm -rf "$VENDOR/node_modules" "$VENDOR/lib"
run_install_raw --project tools/wheelchair-agent
check '(26e) install fetches dependencies when node_modules is missing' "$?" 0
check '(26e) the frozen lockfile install ran' \
  "$(grep -c '^install --frozen-lockfile$' "$PNPM_LOG" 2>/dev/null || true)" "$((install_lines_after + 1))"

# (f) a failing pnpm build stops the install loudly and does not claim success (the stamp stays the old one).
: > "$PNPM_FAIL"
printf '\n// another edit\n' >> "$VENDOR/src/index.ts"
run_install_raw --project tools/wheelchair-agent
check '(26f) a failed build exits 1' "$?" 1
check '(26f) the failure says pnpm build failed' "$(grep -c '^FAIL: pnpm build failed' "$SB/stdout")" 1
check '(26f) the failed install did not claim success' "$(grep -c 'Done. Start the deployment backends' "$SB/stdout")" 0
rm -f "$PNPM_FAIL"
run_install_raw --project tools/wheelchair-agent
check '(26f) a later install recovers' "$?" 0
run_install_raw --check --project tools/wheelchair-agent
check '(26f) --check is clean after recovery' "$?" 0

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
