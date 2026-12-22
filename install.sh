#!/usr/bin/env bash
# Install the SPV preset, the `wheelchair-agent` CLI and its compatibility commands for the current user.
#
# Cold installs only. This script refuses to write while anything that loads the installed files is
# running: the superagent service (it mounts the webui package) and a live SPV session (it loads the
# preset's custom tools in-process). A half-applied install that still reports "up to date" is worse than a
# refusal: on 2026-11-15 a run while the service was up left a stale cli.js without `inbox` while saying
# "up to date".
#
# Before any write, the pre-flight asks commands/superagent-service.py for two runtime facts: the service
# PIDs (listening socket plus a /proc scan for `--profile wca`) and the SPV-session PIDs (a
# /proc/*/cmdline scan for `--patch <preset>/preset-default.patch.yml`). It recognises a session started by
# the installed launcher, or by dsh/dsh-tui with that exact patch. It does not recognise a session that
# picked the preset at runtime with `/preset` after starting without `--patch`, or one using a different
# DSH_HOME. A false negative only lets an unsafe install through; refusing on a guess would block a safe
# cold install.
#
# Residual window: this is a pre-flight, not a lock. A service or SPV session started between the probe
# and the atomic moves is not detected, because the launchers do not take an install-time lock; the next
# run re-checks. The gate still precedes every write, so a holder that is already up is never half-applied.
#
# On a refusal it exits 3 (distinct from 1 install failure and 2 check failure), prints what is in use and
# the exact stop/install/start commands, writes no file under any install target, and queues exactly one
# `notice` for the SPV session through src/shared/queue.js. If the queue does not exist (the service has
# never run), it skips the notice, says so in one line, and keeps exit 3.
#
# --check is read-only and always allowed, even while everything is running. It reports the in-use holders
# as notes, plus the data root, which layout is on disk (new / old / both) and whether a first-run
# migration is pending; it exits 2 only when the installed files differ from this checkout.
#
# Exit status:
#   0  installed, or --check found everything as expected
#   1  install failed (missing prerequisite, probe failure or a copy failed)
#   2  --check found problems, or the arguments were invalid
#   3  refused: something is using the install targets (cold installs only)
#
# Installs (this project is not an agent tool, so there is no SKILL.md to copy):
#   1. the dsh agent preset  -> $DSH_HOME/.agent-presets/spv/
#      (the preset ymls, the profile templates, the SPV-side JS, cli.js, prepare.sh and commands/)
#   2. the webui package     -> $DSH_HOME/profiles/wca/node_modules/wheelchair-agent-webui/
#      (an independent dsh web client plugin whose inbox core is copied in, so a preset replacement
#       by another worktree cannot break it; its loader row is appended to the profile patch)
#   3. the CLI               -> ~/.local/bin/wheelchair-agent   (the one entry point)
#      the Rust core binary  -> ~/.local/bin/wheelchair-agent-core (planWork's single implementation)
#      the ledger CLI        -> ~/.local/bin/wca-tools (the dispatch ledger's only write entry point)
#   4. compatibility names   -> ~/.local/bin/{spv,superagent-service,jobctl}
#      (thin wrappers: `exec wheelchair-agent <subcommand> "$@"`)
#   5. the data root          -> $WHEELCHAIR_AGENT_HOME, else ~/.wheelchair-agent
#      (settings.json, inbox/, records/, logs/; created empty and never deleted. The superagent
#       state directory still owns the spv/ queue and work/ root: that is the interface, not our data.)
#   6. dsh-superagent         -> dsh-superagent/ in this checkout (npm dependencies + lib/ build output)
#      (the plugin is vendored here; install builds it in place, and the interactive profiles link at
#       this checkout. --check fails when the built lib/ no longer matches its sources, so a source
#       merge cannot leave a stale plugin behind. pnpm is required for the build, never for --check.)
#
# The Rust planner runs as a separate process (`wheelchair-agent-core`, installed next to the thin
# shell), because that keeps a Rust panic from aborting the service or SPV session. install.sh never runs
# cargo: a missing artifact is a loud failure naming `bash build/build-core.sh`.
#
# Design rules (references/tool-install.md):
#   - nothing is hard-coded to one machine: paths derive from $HOME and this script's own directory;
#   - a missing prerequisite is a loud FAIL with the command that obtains it, never a silent workaround;
#   - copies, never symlinks; a whitelist, never the whole tree;
#   - atomic replacement through a staging directory, and idempotent (same content => "OK: up to date");
#   - --check is read-only, reports item by item, and exits 2 with a "fix:" line when anything is off;
#   - --check compares the *fingerprint* (src/shared/install-stamp.js), not bytes, so a comment-only
#     merge is not stale. The same fingerprint is recorded in $DATA_ROOT/installed.json and read by the
#     cold-install notice, so all three agree on what "the installed copy" is.
#   - the core component fingerprint also includes `core-stamp.json`'s source digest (build/build-core.sh),
#     so a stale artifact cannot look consistent with an equally stale installed copy, and --check fails
#     when the artifact predates `crates/**` (mtime fallback for pre-stamp build trees).
#   - the vendored dsh-superagent is a sixth install component: its fingerprint covers `src/**` and the
#     built `lib/**` plus package.json/pnpm-lock.yaml/tsconfig/tsdown, so touching any source line makes
#     --check fail until install rebuilds it. docs/ and tests/ are not build inputs and are not hashed.
#
# Usage: bash install.sh [--check] [--preset-dir ABS] [--project tools/<name>] [--allow-stale-core]
#        bash install.sh --fingerprint [--preset-dir ABS]
#        bash install.sh --help
#
# --project is required (or inferred uniquely from this checkout against the registry) and records the
# installed deployment for that project in the registry
# ($WHEELCHAIR_AGENT_HOME/deployments.json, src/shared/deployments.js) and renders its instance overlay
# (<data root>/deployments/<slug>.yml) after a successful install, so `wheelchair-agent dispatch
# --project <p>` writes into this deployment's queue and `service start` from its checkout starts that instance.
# It is opt-in and only a real install writes either file: --check and --fingerprint stay read-only.
set -uo pipefail

SELF_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
PRESET_ID=spv
DSH_HOME_DIR=${DSH_HOME:-$HOME/.dsh}
PRESET_ROOT=$DSH_HOME_DIR/.agent-presets
PRESET_DIR=$PRESET_ROOT/$PRESET_ID
BIN_DIR=${SPV_BIN_DIR:-$HOME/.local/bin}
CLI=$BIN_DIR/wheelchair-agent
LAUNCHER=$BIN_DIR/spv
SERVICE=$BIN_DIR/superagent-service
JOBCTL=$BIN_DIR/jobctl
TARGET_PLUGIN_URL="file://$PRESET_DIR/src/spv/tools.js"
TARGET_CRON_URL="file://$PRESET_DIR/src/spv/cron-plugin.js"
TARGET_RESTART_URL="file://$PRESET_DIR/src/spv/restart-command.js"
# Four self-built profiles, always installed and rendered from preset/profiles/ by
# src/spv/profiles.js:
#   wca          the browser surface: every deployment and the panel (dsh-web-app + dsh-superagent)
#   wca-spv-tui  the terminal SPV host: the SPV session (dsh-tui), no deployments
#   wca-spv-web  the browser SPV host: the SPV session in the dsh Web UI (settings spv.webPort)
#   wca-subspv   a subspv host for one project
# A legacy "superagent" profile is moved to "wca" whole (src/spv/profiles.js migrateLegacySuperagent).
PROFILE_ID=wca
PROFILE_DIR=$DSH_HOME_DIR/profiles/$PROFILE_ID
WEBUI_TARGET=$PROFILE_DIR/node_modules/wheelchair-agent-webui
WCA_SPV_TUI_PROFILE_ID=wca-spv-tui
WCA_SPV_TUI_PROFILE_DIR=$DSH_HOME_DIR/profiles/$WCA_SPV_TUI_PROFILE_ID
SERVICE_PROFILE=$PROFILE_ID
SERVICE_PORT=${SPV_SERVICE_PORT:-3082}
SERVICE_URL=${DSH_SUPERAGENT_URL:-http://127.0.0.1:$SERVICE_PORT}
DATA_ROOT=${WHEELCHAIR_AGENT_HOME:-$HOME/.wheelchair-agent}
PROJECTS_ROOT=${SPV_PROJECTS_ROOT:-$HOME/bioagentforge}
LEGACY_STATE_DIR=${DSH_SUPERAGENT_STATE_DIR:-$DSH_HOME_DIR/state/superagent}
# The planner binary `src/shared/work.js` spawns. A checkout runs the artifact directly; an installed
# preset finds the copy on PATH.
CORE_ARTIFACT_REL=build/artifacts/wheelchair-agent-core-linux-x64
PANEL_ARTIFACT_REL=build/artifacts/wheelchair-agent-panel-linux-x64
WCA_TOOLS_ARTIFACT_REL=build/artifacts/wca-tools-linux-x64
# Internal test seams: the stale-artifact cases need a fabricated artifact/stamp without rebuilding
# this checkout. Unset in every normal invocation, exactly like SPV_INSTALL_PROBE.
CORE_ARTIFACT=${SPV_INSTALL_CORE_ARTIFACT:-$SELF_DIR/$CORE_ARTIFACT_REL}
PANEL_ARTIFACT=${SPV_INSTALL_PANEL_ARTIFACT:-$SELF_DIR/$PANEL_ARTIFACT_REL}
WCA_TOOLS_ARTIFACT=${SPV_INSTALL_WCA_TOOLS_ARTIFACT:-$SELF_DIR/$WCA_TOOLS_ARTIFACT_REL}
CORE_STAMP=${SPV_INSTALL_CORE_STAMP:-$SELF_DIR/build/artifacts/core-stamp.json}
# The vendored dsh-superagent plugin (ARCHITECTURE/dsh-superagent.md). It is built in place from this
# checkout, so install owns both its node_modules and its lib/ output.
# Internal test seams: the sandbox tests fabricate a tiny vendor and a fake pnpm so they never fetch the
# real dependency tree. Unset in every normal invocation.
SUPERAGENT_DIR=${SPV_INSTALL_SUPERAGENT_DIR:-$SELF_DIR/dsh-superagent}
SUPERAGENT_PNPM=${SPV_INSTALL_SUPERAGENT_PNPM:-pnpm}
CORE_BIN=$BIN_DIR/wheelchair-agent-core
PANEL_BIN=$BIN_DIR/wheelchair-agent-panel
WCA_TOOLS_BIN=$BIN_DIR/wca-tools

# --port: the port this install registers and its profiles point at. Needed for an isolated-home install
# on a machine where 3082 is already used by the operator's real install: the default port is
# machine-wide, and refusing to share it is the whole reason a sandbox install must pick a free one.
# DSH_SUPERAGENT_URL still wins for the probe, exactly as it does for the service manager.
set_service_port() {
  case $1 in
    ''|*[!0-9]*)
      printf 'FAIL: --port must be a TCP port number, got %s\n' "$1" >&2
      printf 'fix: pass a free port, e.g. --port 3092\n' >&2
      exit 2 ;;
  esac
  if [ "$1" -lt 1 ] || [ "$1" -gt 65535 ]; then
    printf 'FAIL: --port must be between 1 and 65535, got %s\n' "$1" >&2
    printf 'fix: pass a free port, e.g. --port 3092\n' >&2
    exit 2
  fi
  SERVICE_PORT=$1
  SERVICE_URL=${DSH_SUPERAGENT_URL:-http://127.0.0.1:$SERVICE_PORT}
  PORT_EXPLICIT=1
}

CHECK=0
# Whether --port was given. An explicit port is authoritative: the probe (whose --url derives from
# DSH_SUPERAGENT_URL, not from --port) must not silently put the install back on the default port.
PORT_EXPLICIT=0
FINGERPRINT=0
ALLOW_STALE_CORE=0
PRESET_DIR_OVERRIDE=''
PROJECT_NAME=''
while [ "$#" -gt 0 ]; do
  arg=$1
  case $arg in
    --check) CHECK=1 ;;
    # Internal: print the payload fingerprint as JSON on stdout for src/spv/inbox.js. Read-only.
    --fingerprint) FINGERPRINT=1 ;;
    # Escape hatch for a deliberate stale-binary install; prints a warning and is never the default.
    --allow-stale-core) ALLOW_STALE_CORE=1 ;;
    --project)
      shift
      if [ "$#" -eq 0 ]; then
        printf 'FAIL: --project needs a value\n' >&2
        printf 'fix: pass a project, e.g. --project tools/wheelchair-agent\n' >&2
        exit 2
      fi
      PROJECT_NAME=$1 ;;
    --project=*)
      PROJECT_NAME=${arg#--project=}
      if [ -z "$PROJECT_NAME" ]; then
        printf 'FAIL: --project needs a value\n' >&2
        printf 'fix: pass a project, e.g. --project tools/wheelchair-agent\n' >&2
        exit 2
      fi ;;
    --preset-dir)
      shift
      if [ "$#" -eq 0 ]; then
        printf 'FAIL: --preset-dir needs a value\n' >&2
        printf 'fix: pass an absolute path, e.g. --preset-dir /home/you/.dsh/.agent-presets/spv\n' >&2
        exit 2
      fi
      PRESET_DIR_OVERRIDE=$1 ;;
    --preset-dir=*)
      PRESET_DIR_OVERRIDE=${arg#--preset-dir=}
      if [ -z "$PRESET_DIR_OVERRIDE" ]; then
        printf 'FAIL: --preset-dir needs a value\n' >&2
        printf 'fix: pass an absolute path, e.g. --preset-dir /home/you/.dsh/.agent-presets/spv\n' >&2
        exit 2
      fi ;;
    --port)
      shift
      if [ "$#" -eq 0 ]; then
        printf 'FAIL: --port needs a value\n' >&2
        printf 'fix: pass a free port, e.g. --port 3092\n' >&2
        exit 2
      fi
      set_service_port "$1" ;;
    --port=*) set_service_port "${arg#--port=}" ;;
    -h|--help)
      printf 'usage: bash install.sh [--check] [--preset-dir ABS] [--project tools/<name>] [--port N] [--allow-stale-core]\n'
      printf '       bash install.sh --fingerprint [--preset-dir ABS]\n'
      printf '  --check        read-only self-check; exit 2 when anything is not installed as expected\n'
      printf '  --fingerprint  internal, read-only: print the install fingerprint as JSON on stdout\n'
      printf '  --preset-dir   compare against (or fingerprint for) this preset directory instead of the default\n'
      printf '  --project      required unless this checkout uniquely matches a registered deployment; records\n'
      printf '                 that project as the deployment in the registry after a successful install\n'
      printf '  --port         TCP port to register and start this install on (default 3082, machine-wide);\n'
      printf '                 an isolated-home install on a shared machine must pick a free one\n'
      printf '  --allow-stale-core  install even when the Rust core artifact predates the Rust sources (warns)\n'
      printf 'exit 0 installed or checks pass; 1 install failed; 2 check failed or bad argument;\n'
      printf '     3 refused because the install targets are in use (cold installs only)\n'
      exit 0 ;;
    *)
      printf 'FAIL: unknown argument %s\n' "$arg" >&2
      printf 'fix: run "bash install.sh" with no arguments, or "bash install.sh --check"\n' >&2
      exit 2 ;;
  esac
  shift
done

if [ -n "$PRESET_DIR_OVERRIDE" ]; then
  if [ "$CHECK" -eq 0 ] && [ "$FINGERPRINT" -eq 0 ]; then
    printf 'FAIL: --preset-dir is only valid with --check or --fingerprint\n' >&2
    printf 'fix: add --check to inspect that preset, or drop --preset-dir to install\n' >&2
    exit 2
  fi
  case $PRESET_DIR_OVERRIDE in
    /*) ;;
    *)
      printf 'FAIL: --preset-dir must be an absolute path, got %s\n' "$PRESET_DIR_OVERRIDE" >&2
      printf 'fix: pass an absolute path, e.g. --preset-dir /home/you/.dsh/.agent-presets/spv\n' >&2
      exit 2 ;;
  esac
  # The rendered preset bakes these URLs in, so they must follow the directory being compared.
  PRESET_DIR=$PRESET_DIR_OVERRIDE
  TARGET_PLUGIN_URL="file://$PRESET_DIR/src/spv/tools.js"
  TARGET_CRON_URL="file://$PRESET_DIR/src/spv/cron-plugin.js"
  TARGET_RESTART_URL="file://$PRESET_DIR/src/spv/restart-command.js"
fi

# No --project is no longer "install the one deployment": the registry is the only source, so infer it from
# this checkout's git origin / path against the registered projects. Unique match only; otherwise list the
# registry and stop. --check/--fingerprint stay read-only (this only runs git/node reads).
infer_project() {
  node --input-type=module -e '
import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
const [self, data, projects] = process.argv.slice(1)
const deployments = await import(pathToFileURL(join(self, "src", "shared", "deployments.js")).href)
const ownership = await import(pathToFileURL(join(self, "src", "spv", "ownership.js")).href)
const env = { ...process.env, WHEELCHAIR_AGENT_HOME: data }
const registry = deployments.listDeployments({ env })
if (!registry.exists) {
  console.error(`no deployment registry at ${registry.file}`)
  process.exit(2)
}
const canon = value => { try { return realpathSync(value) } catch { return null } }
const selfReal = canon(self)
let origin = ""
try { origin = execFileSync("git", ["-C", self, "config", "--get", "remote.origin.url"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() } catch {}
const originRepo = ownership.githubRemote(origin)
const matches = []
for (const entry of registry.deployments) {
  const checkout = join(projects, entry.project)
  if (selfReal !== null && canon(checkout) === selfReal) { matches.push(entry.project); continue }
  if (originRepo === null) continue
  let remote = ""
  try { remote = execFileSync("git", ["-C", checkout, "config", "--get", "remote.origin.url"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() } catch {}
  if (ownership.githubRemote(remote) === originRepo) matches.push(entry.project)
}
if (matches.length === 1) process.stdout.write(matches[0])
else {
  console.error(matches.length === 0
    ? `this checkout does not match a registered deployment (origin ${origin || "none"}, projects root ${projects})`
    : `this checkout matches more than one registered deployment: ${matches.join(", ")}`)
  console.error(`registered deployments: ${registry.deployments.map(entry => entry.project).join(", ") || "(none)"}`)
  process.exit(1)
}
' "$SELF_DIR" "$DATA_ROOT" "$PROJECTS_ROOT"
}

# --project is validated before any work, including --check, so a typo never reaches the registry. The
# shape is src/shared/deployments.js PROJECT_PATTERN: "tools/<name>" or "research/<name>", name starting
# with a letter or digit and otherwise A-Z a-z 0-9 . _ -.
if [ -n "$PROJECT_NAME" ]; then
  case $PROJECT_NAME in
    tools/*|research/*) PROJECT_LEAF=${PROJECT_NAME#*/} ;;
    *) PROJECT_LEAF='' ;;
  esac
  case $PROJECT_LEAF in
    ''|*[!A-Za-z0-9._-]*)
      printf 'FAIL: --project must be "tools/<name>" or "research/<name>", got %s\n' "$PROJECT_NAME" >&2
      printf 'fix: pass a project like tools/wheelchair-agent (plain name: letters, digits, dot, dash, underscore)\n' >&2
      exit 2 ;;
  esac
  case $PROJECT_LEAF in
    [!A-Za-z0-9]*)
      printf 'FAIL: --project name must start with a letter or digit, got %s\n' "$PROJECT_NAME" >&2
      printf 'fix: pass a project like tools/wheelchair-agent\n' >&2
      exit 2 ;;
  esac
fi

PROBLEMS=0
ok()   { printf 'OK: %s\n' "$1"; }
note() { printf 'note: %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1"; PROBLEMS=$((PROBLEMS + 1)); }
fix()  { printf 'fix: %s\n' "$1"; }

if [ "$FINGERPRINT" -eq 0 ] && [ -z "$PROJECT_NAME" ]; then
  if ! INFERRED=$(infer_project); then
    printf 'FAIL: install.sh needs --project <project>: no unique registered deployment matches this checkout\n' >&2
    printf 'fix: run "wheelchair-agent deployment migrate" (adopt the existing install) or "wheelchair-agent deployment add <project>", then rerun with --project <project>\n' >&2
    exit 2
  fi
  PROJECT_NAME=$INFERRED
  note "inferred deployment: $PROJECT_NAME (from this checkout and the registry)"
fi


# -------------------------------------------------------------- in-use probe

# The runtime holders found by the pre-flight; each is a space-separated PID list, empty when none.
SERVICE_PIDS=''
SPV_PIDS=''
# The raw probe output, kept so the refusal and --check can read each service PID's own install homes.
PROBE_OUT=''
# Service PIDs that do not belong to this install, and the home that identifies the first of them.
# Empty when every service holder was started by the install this run writes to.
FOREIGN_SERVICE_PIDS=''
FOREIGN_SERVICE_HOME=''

# Run the runtime probe: leave SERVICE_PIDS and SPV_PIDS set, both empty when nothing holds the targets.
#
# The probe is commands/superagent-service.py, deliberately not a second copy of its process hunt: that
# file already finds the service through the listening socket and /proc (because `ps` names the Node thread
# `MainThread` here), and its `probe` action also scans /proc for a live SPV session's `--patch` argument.
#
# SPV_INSTALL_PROBE is a test seam: tests/test-install.sh points it at a fake probe so both the refused and
# the cold path can be driven without real processes. Normal operation never sets it; when unset, the real
# python probe runs against the real /proc.
probe_in_use() {
  local out probe_cmd
  SERVICE_PIDS=''
  SPV_PIDS=''
  if [ -n "${SPV_INSTALL_PROBE:-}" ]; then
    if ! out=$("$SPV_INSTALL_PROBE" 2>&1); then
      fail "the in-use probe $SPV_INSTALL_PROBE failed"
      fix 'fix or unset SPV_INSTALL_PROBE, then rerun this script'
      return 1
    fi
  else
    # The profile and URL default to the same env vars the service manager honours, so a relocated
    # service is found through the socket and the /proc scan rather than a hardcoded 3082/superagent.
    probe_cmd=(python3 "$SELF_DIR/commands/superagent-service.py" probe
      --profile "$SERVICE_PROFILE" --url "$SERVICE_URL"
      --preset-patch "$PRESET_DIR/preset-default.patch.yml")
    if ! out=$("${probe_cmd[@]}" 2>&1); then
      fail 'the in-use pre-flight failed (commands/superagent-service.py probe)'
      fix "run: python3 $SELF_DIR/commands/superagent-service.py probe --profile $SERVICE_PROFILE --url $SERVICE_URL --preset-patch $PRESET_DIR/preset-default.patch.yml"
      return 1
    fi
  fi
  case $out in
    *service_pids=*spv_pids=*) ;;
    *)
      fail 'the in-use pre-flight did not print both service_pids and spv_pids, so the targets cannot be proven free'
      fix "run: python3 $SELF_DIR/commands/superagent-service.py probe --profile $SERVICE_PROFILE --url $SERVICE_URL --preset-patch $PRESET_DIR/preset-default.patch.yml"
      return 1 ;;
  esac
  SERVICE_PIDS=$(printf '%s\n' "$out" | sed -n 's/^service_pids=//p' | head -1)
  SPV_PIDS=$(printf '%s\n' "$out" | sed -n 's/^spv_pids=//p' | head -1)
  PROBE_OUT=$out
  # The probe resolves the port from --url; keep the human-readable port in step with it.
  probe_port=$(printf '%s\n' "$out" | sed -n 's/^service_port=//p' | head -1)
  if [ -n "$probe_port" ] && [ "$PORT_EXPLICIT" -eq 0 ]; then
    SERVICE_PORT=$probe_port
  fi
  classify_service_holders
  return 0
}

# The home a service PID reports for itself, as printed by `commands/superagent-service.py probe`.
# Empty when the probe printed no line for that PID (an older probe, or a process that vanished).
service_home_of() {
  printf '%s\n' "$PROBE_OUT" | sed -n "s/^service_home=$1 //p" | head -1
}

# The DSH_HOME a service PID reports for itself; same shape and same "empty means unknown" contract.
service_dsh_home_of() {
  printf '%s\n' "$PROBE_OUT" | sed -n "s/^service_dsh_home=$1 //p" | head -1
}

# Decide whether each service holder belongs to this install. A holder is ours only when both homes it
# was started with equal the homes this run writes to; anything else - including an unreadable /proc, or
# a probe that printed no homes - is not proven ours. The refusal still exits 3 either way: this only
# decides whether the advice may say "stop the service", which must never point at another install's.
classify_service_holders() {
  local pid home dsh_home
  FOREIGN_SERVICE_PIDS=''
  FOREIGN_SERVICE_HOME=''
  for pid in $SERVICE_PIDS; do
    home=$(service_home_of "$pid")
    dsh_home=$(service_dsh_home_of "$pid")
    if [ "${home:-unknown}" = "$DATA_ROOT" ] && [ "${dsh_home:-unknown}" = "$DSH_HOME_DIR" ]; then
      continue
    fi
    FOREIGN_SERVICE_PIDS="${FOREIGN_SERVICE_PIDS:+$FOREIGN_SERVICE_PIDS }$pid"
    if [ -n "$FOREIGN_SERVICE_HOME" ]; then
      continue
    fi
    if [ -n "$home" ] && [ "$home" != unknown ] && [ "$home" != "$DATA_ROOT" ]; then
      FOREIGN_SERVICE_HOME=$home
    elif [ -n "$dsh_home" ] && [ "$dsh_home" != unknown ] && [ "$dsh_home" != "$DSH_HOME_DIR" ]; then
      FOREIGN_SERVICE_HOME=$dsh_home
    else
      FOREIGN_SERVICE_HOME='unknown home'
    fi
  done
}

# ---------------------------------------------------------------- prerequisites

require_node() {
  if ! command -v node >/dev/null 2>&1; then
    fail 'node is not on PATH'
    fix 'install Node.js 22 or newer (https://nodejs.org/en/download), then rerun this script'
    return 1
  fi
  local major
  major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)
  if [ -z "${major}" ] || [ "${major}" -lt 22 ]; then
    fail "node $(node --version 2>/dev/null) is too old; this preset needs 22 or newer"
    fix 'install Node.js 22 or newer (https://nodejs.org/en/download), then rerun this script'
    return 1
  fi
  ok "node $(node --version)"
}

require_dsh_tui() {
  if ! command -v dsh-tui >/dev/null 2>&1; then
    fail 'dsh-tui is not on PATH, so the launcher would have nothing to start'
    fix 'install it with "npm install -g @deepseek-harness-tui/dsh-tui" and make sure npm'"'"'s global bin directory is on PATH'
    return 1
  fi
  ok "dsh-tui at $(command -v dsh-tui)"
}

# The service manager and the pre-flight are Python; a machine without python3 cannot run either.
# A test seam replaces the pre-flight, so it does not need python3.
require_python3() {
  if [ -n "${SPV_INSTALL_PROBE:-}" ]; then
    return 0
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    fail 'python3 is not on PATH, so the cold-install pre-flight cannot run'
    fix 'install Python 3 (https://www.python.org/downloads), then rerun this script'
    return 1
  fi
  ok "python3 $(python3 --version 2>&1 | sed 's/^Python //')"
}

# ------------------------------------------------------------------- rendering

# The Rust planner is required, not optional: `src/shared/work.js` throws without it and there is no
# JavaScript fallback. install.sh does not build it (that needs cargo); it only reports the exact fix.
require_core_artifact() {
  if [ -f "$CORE_ARTIFACT" ]; then
    return 0
  fi
  fail "the Rust core binary is not built ($CORE_ARTIFACT)"
  fix 'run: bash build/build-core.sh'
  return 1
}

# Compare the artifact against the Rust sources it should have been built from. The stamp is the
# primary answer; a checkout built before stamps existed falls back to mtimes and says so. This is
# read-only: no cargo, no temp files, nothing written.
core_freshness() {
  local args=(--root "$SELF_DIR" --artifact "$CORE_ARTIFACT" --stamp "$CORE_STAMP")
  node "$SELF_DIR/src/shared/core-stamp.js" check "${args[@]}" 2>&1
}

# --check: stale is a failed check, but the message must name staleness and the build command rather
# than "differs from this checkout" (two equally stale copies used to look consistent).
check_core_freshness() {
  require_core_artifact || return
  local out status
  out=$(core_freshness)
  status=$?
  case $status in
    0)
      if [ -f "$CORE_STAMP" ]; then
        ok "core artifact was built from these Rust sources"
      else
        ok 'core artifact is newer than these Rust sources (mtime fallback)'
      fi ;;
    3)
      fail 'the Rust core artifact predates the current Rust sources; run "bash build/build-core.sh"'
      printf '     %s\n' "$out"
      fix 'run: bash build/build-core.sh, then rerun: bash install.sh --check' ;;
    4)
      fail 'the Rust core artifact is missing; run "bash build/build-core.sh"'
      fix 'run: bash build/build-core.sh' ;;
    *)
      fail "the Rust core artifact could not be compared with the Rust sources: $out"
      fix 'run: bash build/build-core.sh, then rerun this command' ;;
  esac
}

# Real install: refuse a stale artifact before anything is written, unless the operator explicitly
# opts in. The escape hatch warns loudly and still records the old artifact in the install stamp.
enforce_fresh_core() {
  local out status
  out=$(core_freshness)
  status=$?
  case $status in
    0) return 0 ;;
    3|4)
      if [ "$ALLOW_STALE_CORE" -eq 1 ]; then
        printf 'WARNING: installing a stale Rust core artifact (--allow-stale-core): %s\n' "$out" >&2
        return 0
      fi
      fail 'the Rust core artifact predates the current Rust sources; refusing to install it'
      printf '     %s\n' "$out"
      fix 'run: bash build/build-core.sh, then rerun this script (or pass --allow-stale-core deliberately)'
      return 1 ;;
    *)
      fail "the Rust core artifact could not be compared with the Rust sources: $out"
      fix 'run: bash build/build-core.sh, then rerun this script'
      return 1 ;;
  esac
}

# Render the preset into $1.
#
# The preset directory is the installed SPV-side package: the rendered ymls, the SPV-side JS
# (src/spv/, src/shared/), cli.js, prepare.sh and commands/. The superagent-side
# JS (src/superagent/) is deliberately absent: that profile loads it through its own node_modules link
# and it never enters the preset directory (ARCHITECTURE/layout.md).
#
# prepare.sh is installed here because the panel's prepare command runs from a user-level path, not from
# this development tree (ARCHITECTURE/preset.md).
render_into() {
  local dest=$1 file
  if ! mkdir -p "$dest/src/shared" "$dest/src/shared/settings" "$dest/src/shared/hooks" "$dest/src/shared/subspv" "$dest/src/shared/doctor/checks" "$dest/src/spv/profiles" "$dest/src/spv/inbox" "$dest/src/spv/restart" "$dest/src/spv/liveness" "$dest/src/spv" "$dest/src/cli" "$dest/commands" "$dest/profiles" "$dest/sys-prompts"; then
    fail "cannot create the staging directories under $dest"
    fix 'check that the temporary directory is writable, then rerun this script'
    return 1
  fi
  if ! node "$SELF_DIR/build/render-preset.mjs" "$SELF_DIR/preset" "$TARGET_PLUGIN_URL" "$TARGET_CRON_URL" "$dest" "$TARGET_RESTART_URL" >/dev/null; then
    fail 'could not render the preset (build/render-preset.mjs failed)'
    fix "run: node $SELF_DIR/build/render-preset.mjs $SELF_DIR/preset $TARGET_PLUGIN_URL $TARGET_CRON_URL <dir> $TARGET_RESTART_URL"
    return 1
  fi
  # Every copy reports its own failure: a missing source file must not leave a half-installed preset that
  # the panel's prepare command then cannot run.
  if ! cp "$SELF_DIR/bin/wheelchair-agent.mjs" "$dest/cli.js"; then
    fail 'cannot copy bin/wheelchair-agent.mjs to cli.js'
    fix "check that $SELF_DIR/bin/wheelchair-agent.mjs exists and is readable, then rerun this script"
    return 1
  fi
  for file in shared/box.js shared/box-tools.js shared/core-stamp.js shared/dispatch-ledger.js shared/deployments.js shared/home.js shared/hook-events.js shared/hooks.js shared/hooks/payload.js shared/hooks/records.js shared/hooks/cursor.js shared/hooks/spool.js shared/hooks/exec.js shared/hooks/prompt.js shared/hooks/panel.js shared/install-stamp.js shared/vendored-superagent.js shared/queue.js shared/schema.js shared/settings.js shared/settings/specs.js shared/settings/templates.js shared/settings/hooks-schema.js shared/settings/values.js shared/settings/http.js shared/doctor.js shared/doctor/run.js shared/doctor/checks/instructions.js shared/doctor/checks/ledger.js shared/doctor/checks/agents.js shared/doctor/checks/hooks.js shared/doctor/checks/reliability.js shared/doctor/checks/webui.js shared/doctor/checks/project.js shared/doctor/checks/prompts.js shared/registry-lock.js shared/spv-projects.js shared/subspv.js shared/subspv/messages.js shared/subspv/prompt.js shared/subspv/schema.js shared/subspv/state.js shared/subspv/tasks.js shared/tickets.js shared/subspv/release.js shared/subspv/pending-stale.js shared/subspv/heartbeat.js shared/subspv/waiting.js shared/work.js shared/work-restore.js spv/inbox/work-cleanup.js spv/spv-host.js spv/subspv-consumer.js spv/subspv-ensure.js spv/subspv-tools.js spv/subspv-host.js spv/subspv-watch.js spv/check.js spv/cron-plugin.js spv/cron.js spv/deployment-detach.js spv/deployment-github.js spv/deployment-policy.js spv/deployment-prompts.js spv/deployment-restart.js spv/deployment-setup.js spv/deployment.js spv/dispatch.js spv/queue-write.js spv/targets.js spv/thread-guard.js spv/ticket-command.js spv/health.js spv/hook.js spv/inbox.js spv/inbox/items.js spv/inbox/gates.js spv/inbox/notices.js spv/inbox/merge.js spv/inbox/watcher.js spv/inbox/failures.js spv/inbox/ends.js spv/inbox/recoveries.js spv/inbox/silent.js spv/inbox/idle.js spv/inbox/ready.js spv/inbox/messages.js spv/inbox/notify.js spv/injector.js spv/outbox.js spv/outbox-prune.js spv/replies.js spv/ownership.js spv/spv-identity.js spv/projects-view.js spv/queue-status.js spv/panel-routes.js spv/panel-instance.js spv/panel-json.js spv/profiles.js spv/profiles/bundles.js spv/profiles/render.js spv/profiles/links.js spv/profiles/superagent-source.js spv/profiles/migrate.js spv/profiles/check.js spv/spv-project.js spv/paths.js spv/restart-command.js spv/restart-ux.js spv/restart.js spv/restart/plan.js spv/restart/narrate.js spv/restart/lease.js spv/restart/spawn.js spv/restart/execute.js spv/restart/all.js spv/restart/command.js spv/service-instance.js spv/session.js spv/sys-prompt.js spv/tools.js cli/box.js cli/check.js cli/deployment.js cli/dispatch.js cli/doctor.js cli/hook.js cli/inbox.js cli/index.js cli/outbox.js cli/io.js cli/job.js cli/panel.js cli/prepare.js cli/profiles.js cli/restart.js cli/service.js cli/session.js cli/spv-project.js cli/spv.js cli/subspv.js cli/status.js cli/usage.js cli/where.js cli/work.js shared/llm-retry-stop.js shared/subspv/lifecycle.js spv/liveness/box-update.js spv/liveness/cause.js spv/liveness/gate.js spv/liveness/held.js spv/liveness/patrol.js spv/liveness/planes.js spv/liveness/preflight.js spv/liveness/release.js spv/liveness/retry.js spv/liveness/round.js spv/liveness/service-watch.js spv/liveness/tickets.js spv/llm-retry-always.js cli/preflight.js cli/retry.js spv/liveness/interrupt.js spv/liveness/health-watch.js; do
    if ! cp "$SELF_DIR/src/$file" "$dest/src/$file"; then
      fail "cannot copy src/$file from this checkout"
      fix "check that $SELF_DIR/src/$file exists and is readable, then rerun this script"
      return 1
    fi
  done
  # The role prompts this install loads. They stay verbatim copies of docs/sys_prompts/: the spv/subspv
  # launch paths read theirs from here, and "deployment prompts" appends the orchestrator/worker files from
  # here into each deployment's dsh-superagent settings. A missing copy must stop the install.
  for file in spv-sys-prompts.md proj-dev-subspv-sys-prompts.md research-task-subspv-sys-prompts.md proj-dev-orchestrator-sys-prompts.md proj-dev-worker-sys-prompts.md research-task-orchestrator-sys-prompts.md research-task-worker-sys-prompts.md; do
    if ! cp "$SELF_DIR/docs/sys_prompts/$file" "$dest/sys-prompts/$file"; then
      fail "cannot copy docs/sys_prompts/$file from this checkout"
      fix "check that $SELF_DIR/docs/sys_prompts/$file exists and is readable, then rerun this script"
      return 1
    fi
  done
  for file in jobctl.py superagent-service.py; do
    if ! cp "$SELF_DIR/commands/$file" "$dest/commands/$file"; then
      fail "cannot copy commands/$file from this checkout"
      fix "check that $SELF_DIR/commands/$file exists and is readable, then rerun this script"
      return 1
    fi
    chmod 0755 "$dest/commands/$file" || { fail "cannot make $dest/commands/$file executable"; return 1; }
  done
  for file in wca.package.json wca.patch.yml wca-spv-tui.package.json wca-spv-tui.patch.yml wca-spv-web.package.json wca-spv-web.patch.yml wca-subspv.package.json wca-subspv.patch.yml; do
    if ! cp "$SELF_DIR/preset/profiles/$file" "$dest/profiles/$file"; then
      fail "cannot copy preset/profiles/$file from this checkout"
      fix "check that $SELF_DIR/preset/profiles/$file exists and is readable, then rerun this script"
      return 1
    fi
  done
  if ! cp "$SELF_DIR/preset/panel.patch.yml" "$dest/panel.patch.yml"; then
    fail 'cannot copy preset/panel.patch.yml from this checkout'
    fix "check that $SELF_DIR/preset/panel.patch.yml exists and is readable, then rerun this script"
    return 1
  fi
  if ! cp "$SELF_DIR/preset/spv-web.patch.yml" "$dest/spv-web.patch.yml"; then
    fail 'cannot copy preset/spv-web.patch.yml from this checkout'
    fix "check that $SELF_DIR/preset/spv-web.patch.yml exists and is readable, then rerun this script"
    return 1
  fi
  if ! cp "$SELF_DIR/commands/prepare.sh" "$dest/prepare.sh"; then
    fail 'cannot copy commands/prepare.sh from this checkout'
    fix "check that $SELF_DIR/commands/prepare.sh exists and is readable, then rerun this script"
    return 1
  fi
  chmod 0755 "$dest/prepare.sh" || { fail "cannot make $dest/prepare.sh executable"; return 1; }
  if ! render_launcher "$dest/spv-launcher.sh"; then
    fail 'cannot render preset/spv-launcher.sh'
    fix "check that $SELF_DIR/preset/spv-launcher.sh exists and is readable, then rerun this script"
    return 1
  fi
  return 0
}

# Render the SPV launcher into $1 with the preset directory substituted for @SPV_HOME@.
render_launcher() {
  local dest=$1
  sed "s|@SPV_HOME@|$PRESET_DIR|g" "$SELF_DIR/preset/spv-launcher.sh" > "$dest" || return 1
  chmod 0755 "$dest"
}

# Render the CLI shell into $1: the preset directory is baked in, so the shell needs no lookup of its own.
render_cli() {
  local dest=$1
  sed "s|@SPV_HOME@|$PRESET_DIR|g" "$SELF_DIR/preset/wheelchair-agent.sh" > "$dest" || return 1
  chmod 0755 "$dest"
}

# Render one compatibility wrapper into $1: `exec wheelchair-agent <subcommand> "$@"`.
#
# The names stay because worker prompts, AGENTS.md and docs/ refer to them; the CLI subcommand is the
# canonical form and these are the compatibility layer (ARCHITECTURE/cli.md).
render_wrapper() {
  local dest=$1 sub=$2
  {
    printf '#!/bin/sh\n'
    printf '# Installed by wheelchair-agent/install.sh: a compatibility name for `wheelchair-agent %s`.\n' "$sub"
    printf '# The CLI subcommand is the canonical form; this file exists because prompts and docs use the name.\n'
    printf 'exec wheelchair-agent %s "$@"\n' "$sub"
  } > "$dest" || return 1
  chmod 0755 "$dest"
}

# Render the webui package into $1: the package's own files plus the core modules it imports.
#
# The installed package must be self-contained: another worktree running its own install.sh can
# replace the shared preset at any time, and a panel that imported the preset's inbox core would
# then fail to load on the next service restart. The copies below are generated here from this
# checkout and are never edited by hand, so there is still one implementation (ARCHITECTURE/webui/index.md).
render_webui_into() {
  local dest=$1 file src target pair
  if ! mkdir -p "$dest/lib/core" "$dest/lib/shared" "$dest/lib/shared/settings" "$dest/lib/shared/hooks" "$dest/lib/shared/subspv" "$dest/lib/core/inbox" "$dest/lib/core/liveness"; then
    fail "cannot create the staging directories under $dest"
    fix 'check that the staging directory is writable, then rerun this script'
    return 1
  fi
  if ! cp "$SELF_DIR/webui/package.json" "$dest/package.json"; then
    fail 'cannot copy webui/package.json from this checkout'
    fix "check that $SELF_DIR/webui/package.json exists and is readable, then rerun this script"
    return 1
  fi
  for file in index.js client.js; do
    if ! cp "$SELF_DIR/webui/lib/$file" "$dest/lib/$file"; then
      fail "cannot copy webui/lib/$file from this checkout"
      fix "check that $SELF_DIR/webui/lib/$file exists and is readable, then rerun this script"
      return 1
    fi
  done
  # `settings.js` lives in `lib/shared/` (not `lib/core/`) for the same reason `queue.js` does: the copied
  # `lib/core/inbox.js` imports `../shared/settings.js`, and `lib/core/` is for the src/spv files.
  for pair in "spv/inbox.js:lib/core/inbox.js" "spv/inbox/items.js:lib/core/inbox/items.js" "spv/inbox/gates.js:lib/core/inbox/gates.js" "spv/inbox/notices.js:lib/core/inbox/notices.js" "spv/inbox/merge.js:lib/core/inbox/merge.js" "spv/inbox/watcher.js:lib/core/inbox/watcher.js" "spv/inbox/failures.js:lib/core/inbox/failures.js" "spv/inbox/messages.js:lib/core/inbox/messages.js" "spv/inbox/notify.js:lib/core/inbox/notify.js" "spv/inbox/ends.js:lib/core/inbox/ends.js" "spv/inbox/work-cleanup.js:lib/core/inbox/work-cleanup.js" "spv/inbox/recoveries.js:lib/core/inbox/recoveries.js" "spv/inbox/silent.js:lib/core/inbox/silent.js" "spv/inbox/idle.js:lib/core/inbox/idle.js" "spv/inbox/ready.js:lib/core/inbox/ready.js" "spv/replies.js:lib/core/replies.js" "spv/outbox.js:lib/core/outbox.js" "shared/subspv/lifecycle.js:lib/shared/subspv/lifecycle.js" "spv/liveness/box-update.js:lib/core/liveness/box-update.js" "spv/liveness/cause.js:lib/core/liveness/cause.js" "spv/liveness/held.js:lib/core/liveness/held.js" "spv/liveness/interrupt.js:lib/core/liveness/interrupt.js" "spv/liveness/health-watch.js:lib/core/liveness/health-watch.js" "spv/liveness/patrol.js:lib/core/liveness/patrol.js" "spv/liveness/planes.js:lib/core/liveness/planes.js" "spv/liveness/release.js:lib/core/liveness/release.js" "spv/liveness/preflight.js:lib/core/liveness/preflight.js" "spv/liveness/retry.js:lib/core/liveness/retry.js" "spv/liveness/round.js:lib/core/liveness/round.js" "spv/liveness/tickets.js:lib/core/liveness/tickets.js" "spv/subspv-host.js:lib/core/subspv-host.js" "spv/subspv-ensure.js:lib/core/subspv-ensure.js" "spv/panel-instance.js:lib/core/panel-instance.js" "shared/subspv/messages.js:lib/shared/subspv/messages.js" "shared/subspv/tasks.js:lib/shared/subspv/tasks.js" "shared/subspv/pending-stale.js:lib/shared/subspv/pending-stale.js" "shared/subspv/heartbeat.js:lib/shared/subspv/heartbeat.js" "shared/subspv/state.js:lib/shared/subspv/state.js" "shared/subspv/schema.js:lib/shared/subspv/schema.js" "shared/box.js:lib/shared/box.js" "shared/dispatch-ledger.js:lib/shared/dispatch-ledger.js" "spv/dispatch.js:lib/core/dispatch.js" "spv/queue-write.js:lib/core/queue-write.js" "spv/targets.js:lib/core/targets.js" "spv/ticket-command.js:lib/core/ticket-command.js" "spv/deployment-policy.js:lib/core/deployment-policy.js" "spv/health.js:lib/core/health.js" "spv/service-instance.js:lib/core/service-instance.js" "spv/hook-runner.js:lib/core/hook-runner.js" "spv/ownership.js:lib/core/ownership.js" "spv/spv-identity.js:lib/core/spv-identity.js" "spv/paths.js:lib/core/paths.js" "spv/archive-effect.js:lib/core/archive-effect.js" "shared/core-stamp.js:lib/shared/core-stamp.js" "shared/deployments.js:lib/shared/deployments.js" "shared/home.js:lib/shared/home.js" "shared/hook-events.js:lib/shared/hook-events.js" "shared/hooks.js:lib/shared/hooks.js" "shared/hooks/payload.js:lib/shared/hooks/payload.js" "shared/hooks/records.js:lib/shared/hooks/records.js" "shared/hooks/cursor.js:lib/shared/hooks/cursor.js" "shared/hooks/spool.js:lib/shared/hooks/spool.js" "shared/hooks/exec.js:lib/shared/hooks/exec.js" "shared/hooks/prompt.js:lib/shared/hooks/prompt.js" "shared/hooks/panel.js:lib/shared/hooks/panel.js" "shared/install-stamp.js:lib/shared/install-stamp.js" "shared/vendored-superagent.js:lib/shared/vendored-superagent.js" "shared/registry-lock.js:lib/shared/registry-lock.js" "shared/spv-projects.js:lib/shared/spv-projects.js" "shared/queue.js:lib/shared/queue.js" "shared/schema.js:lib/shared/schema.js" "shared/settings.js:lib/shared/settings.js" "shared/settings/specs.js:lib/shared/settings/specs.js" "shared/settings/templates.js:lib/shared/settings/templates.js" "shared/settings/hooks-schema.js:lib/shared/settings/hooks-schema.js" "shared/settings/values.js:lib/shared/settings/values.js" "shared/settings/http.js:lib/shared/settings/http.js" "shared/tickets.js:lib/shared/tickets.js" "shared/work.js:lib/shared/work.js" "shared/work-restore.js:lib/shared/work-restore.js"; do
    src=${pair%%:*}
    target=${pair##*:}
    if ! cp "$SELF_DIR/src/$src" "$dest/$target"; then
      fail "cannot copy src/$src into the webui package"
      fix "check that $SELF_DIR/src/$src exists and is readable, then rerun this script"
      return 1
    fi
  done
  return 0
}

# Render the whole install payload into $1: the preset, the webui package and the four bin entries.
#
# Every consumer goes through this one function: --fingerprint, --check and the stamp written after an
# install. `install_bin` stages each entry and then moves it, so the bin names here are the compatibility
# names an install really places (not the staged dot file names).
render_payload_into() {
  local root=$1
  if ! render_into "$root/preset"; then
    return 1
  fi
  if ! render_webui_into "$root/webui"; then
    return 1
  fi
  if ! mkdir -p "$root/bin"; then
    fail "cannot create the staging directory $root/bin"
    fix 'check that the temporary directory is writable, then rerun this script'
    return 1
  fi
  if ! render_cli "$root/bin/wheelchair-agent"; then
    fail 'cannot render the CLI into the install payload'
    fix "check that $SELF_DIR/preset/wheelchair-agent.sh exists and is readable, then rerun this script"
    return 1
  fi
  if ! render_launcher "$root/bin/spv"; then
    fail 'cannot render the SPV launcher into the install payload'
    fix "check that $SELF_DIR/preset/spv-launcher.sh exists and is readable, then rerun this script"
    return 1
  fi
  if ! render_service_wrapper "$root/bin/superagent-service"; then
    fail 'cannot render the service manager wrapper into the install payload'
    return 1
  fi
  if ! render_jobctl_wrapper "$root/bin/jobctl"; then
    fail 'cannot render the jobctl wrapper into the install payload'
    return 1
  fi
  if ! render_wca_tools_binary "$root/bin/wca-tools"; then
    return 1
  fi
  return 0
}

# ----------------------------------------------------------------- - check mode

check_preset() {
  local staged actual
  staged=$(mktemp -d) || { fail 'could not create a temporary directory'; return; }
  if ! render_into "$staged" >/dev/null 2>&1; then
    fail 'the preset sources cannot be rendered'
    fix "run: node $SELF_DIR/build/render-preset.mjs $SELF_DIR/preset $TARGET_PLUGIN_URL $TARGET_CRON_URL $PRESET_DIR $TARGET_RESTART_URL"
    rm -rf "$staged"
    return
  fi
  if [ ! -d "$PRESET_DIR" ]; then
    fail "the preset is not installed at $PRESET_DIR"
    fix 'run: bash tools/wheelchair-agent/install.sh'
    rm -rf "$staged"
    return
  fi
  local staged_digest installed_digest
  staged_digest=$(node "$SELF_DIR/src/shared/install-stamp.js" component preset "$staged" 2>/dev/null)
  installed_digest=$(node "$SELF_DIR/src/shared/install-stamp.js" component preset "$PRESET_DIR" 2>/dev/null)
  # The fingerprint normalizes YAML comments, so a comment-only source change is not "stale". `diff -r`
  # is only the human-readable detail, never the verdict.
  if [ -n "$staged_digest" ] && [ "$staged_digest" = "$installed_digest" ]; then
    ok "preset matches its sources ($PRESET_DIR)"
  else
    fail "the installed preset at $PRESET_DIR differs from this checkout"
    diff -r "$staged" "$PRESET_DIR" 2>&1 | sed -n '1,10p' | sed 's/^/     /'
    fix 'run: bash tools/wheelchair-agent/install.sh'
  fi
  actual=$(find "$PRESET_DIR" -type f | sed "s|^$PRESET_DIR/||" | sort | tr '\n' ' ')
  local expected="agent.cordis.yml panel.patch.yml cli.js commands/jobctl.py commands/superagent-service.py package.json prepare.sh preset-default.patch.yml preset.yml spv-launcher.sh profiles/wca.package.json profiles/wca.patch.yml profiles/wca-spv-tui.package.json profiles/wca-spv-tui.patch.yml profiles/wca-spv-web.package.json profiles/wca-spv-web.patch.yml profiles/wca-subspv.package.json profiles/wca-subspv.patch.yml spv-web.patch.yml src/shared/box.js src/shared/box-tools.js src/shared/dispatch-ledger.js src/shared/core-stamp.js src/shared/deployments.js src/shared/home.js src/shared/hook-events.js src/shared/hooks.js src/shared/hooks/payload.js src/shared/hooks/records.js src/shared/hooks/cursor.js src/shared/hooks/spool.js src/shared/hooks/exec.js src/shared/hooks/prompt.js src/shared/hooks/panel.js src/shared/install-stamp.js src/shared/vendored-superagent.js src/shared/queue.js src/shared/schema.js src/shared/settings.js src/shared/settings/specs.js src/shared/settings/templates.js src/shared/settings/hooks-schema.js src/shared/settings/values.js src/shared/settings/http.js src/shared/doctor.js src/shared/doctor/run.js src/shared/doctor/checks/instructions.js src/shared/doctor/checks/ledger.js src/shared/doctor/checks/agents.js src/shared/doctor/checks/hooks.js src/shared/doctor/checks/reliability.js src/shared/doctor/checks/webui.js src/shared/doctor/checks/project.js src/shared/doctor/checks/prompts.js src/shared/registry-lock.js src/shared/spv-projects.js src/shared/subspv.js src/shared/subspv/messages.js src/shared/subspv/prompt.js src/shared/subspv/schema.js src/shared/subspv/state.js src/shared/subspv/tasks.js src/shared/tickets.js src/shared/subspv/release.js src/shared/subspv/pending-stale.js src/shared/subspv/heartbeat.js src/shared/subspv/waiting.js src/shared/work.js src/shared/work-restore.js src/spv/inbox/work-cleanup.js src/spv/check.js src/spv/cron-plugin.js src/spv/cron.js src/spv/deployment-detach.js src/spv/deployment-github.js src/spv/deployment-policy.js src/spv/deployment-prompts.js src/spv/deployment-restart.js src/spv/deployment-setup.js src/spv/deployment.js src/spv/dispatch.js src/spv/queue-write.js src/spv/targets.js src/spv/thread-guard.js src/spv/ticket-command.js src/spv/health.js src/spv/hook.js src/spv/inbox.js src/spv/inbox/items.js src/spv/inbox/gates.js src/spv/inbox/notices.js src/spv/inbox/merge.js src/spv/inbox/watcher.js src/spv/inbox/failures.js src/spv/inbox/ends.js src/spv/inbox/recoveries.js src/spv/inbox/silent.js src/spv/inbox/idle.js src/spv/inbox/ready.js src/spv/inbox/messages.js src/spv/inbox/notify.js src/spv/injector.js src/spv/outbox.js src/spv/outbox-prune.js src/spv/replies.js src/spv/ownership.js src/spv/spv-identity.js src/spv/projects-view.js src/spv/spv-host.js src/spv/subspv-consumer.js src/spv/subspv-ensure.js src/spv/subspv-tools.js src/spv/subspv-host.js src/spv/subspv-watch.js src/spv/queue-status.js src/spv/panel-routes.js src/spv/panel-instance.js src/spv/panel-json.js src/spv/profiles.js src/spv/profiles/bundles.js src/spv/profiles/render.js src/spv/profiles/links.js src/spv/profiles/superagent-source.js src/spv/profiles/migrate.js src/spv/profiles/check.js src/spv/spv-project.js src/spv/paths.js src/spv/restart-command.js src/spv/restart-ux.js src/spv/restart.js src/spv/restart/plan.js src/spv/restart/narrate.js src/spv/restart/lease.js src/spv/restart/spawn.js src/spv/restart/execute.js src/spv/restart/all.js src/spv/restart/command.js src/spv/service-instance.js src/spv/session.js src/spv/sys-prompt.js src/spv/tools.js src/cli/box.js src/cli/check.js src/cli/deployment.js src/cli/dispatch.js src/cli/doctor.js src/cli/hook.js src/cli/inbox.js src/cli/index.js src/cli/outbox.js src/cli/io.js src/cli/job.js src/cli/panel.js src/cli/prepare.js src/cli/profiles.js src/cli/restart.js src/cli/service.js src/cli/session.js src/cli/spv-project.js src/cli/spv.js src/cli/subspv.js src/cli/status.js src/cli/usage.js src/cli/where.js src/cli/work.js sys-prompts/proj-dev-subspv-sys-prompts.md sys-prompts/proj-dev-orchestrator-sys-prompts.md sys-prompts/proj-dev-worker-sys-prompts.md sys-prompts/research-task-orchestrator-sys-prompts.md sys-prompts/research-task-subspv-sys-prompts.md sys-prompts/research-task-worker-sys-prompts.md sys-prompts/spv-sys-prompts.md src/shared/llm-retry-stop.js src/shared/subspv/lifecycle.js src/spv/llm-retry-always.js src/spv/liveness/box-update.js src/spv/liveness/cause.js src/spv/liveness/gate.js src/spv/liveness/held.js src/spv/liveness/patrol.js src/spv/liveness/planes.js src/spv/liveness/preflight.js src/spv/liveness/release.js src/spv/liveness/retry.js src/spv/liveness/round.js src/spv/liveness/service-watch.js src/spv/liveness/tickets.js src/cli/preflight.js src/cli/retry.js src/spv/liveness/interrupt.js src/spv/liveness/health-watch.js"
  local missing extras
  missing=$(comm -23 <(printf '%s' "$expected" | tr ' ' '\n' | sort) <(printf '%s' "$actual" | tr ' ' '\n' | sort) | tr '\n' ' ')
  extras=$(comm -13 <(printf '%s' "$expected" | tr ' ' '\n' | sort) <(printf '%s' "$actual" | tr ' ' '\n' | sort) | tr '\n' ' ')
  missing=${missing% }
  extras=${extras% }
  if [ -z "$missing" ] && [ -z "$extras" ]; then
    ok 'the installed preset holds only the whitelisted files'
  else
    if [ -n "$missing" ]; then
      fail "the installed preset is missing: $missing"
      fix 'rerun: bash tools/wheelchair-agent/install.sh'
    fi
    if [ -n "$extras" ]; then
      fail "the installed preset holds unexpected files: $extras"
      fix 'delete them, or rerun: bash tools/wheelchair-agent/install.sh'
    fi
  fi
  rm -rf "$staged"
}

# The data root and the one-shot migration it may still need. Informational only: a missing root is what a
# pre-upgrade install looks like, and an "old" layout is a valid state until the next reader migrates it.
# --check is read-only, so this only stats; it never creates the root or moves a file.
check_data_root() {
  case $DATA_ROOT in
    /*) ;;
    *)
      fail "WHEELCHAIR_AGENT_HOME must be an absolute path, got ${WHEELCHAIR_AGENT_HOME:-$DATA_ROOT}"
      fix 'set WHEELCHAIR_AGENT_HOME to an absolute directory, or unset it to use ~/.wheelchair-agent'
      return ;;
  esac
  if [ -d "$DATA_ROOT" ]; then
    ok "data root: $DATA_ROOT"
  else
    note "data root: $DATA_ROOT (not created yet; a real install creates it)"
  fi
  local new=0 old=0 pending=0
  present() { [ "$1" = dir ] && [ -d "$2" ] && [ -n "$(ls -A "$2" 2>/dev/null)" ] || { [ "$1" = file ] && [ -e "$2" ]; }; }
  # settings
  [ -e "$DATA_ROOT/settings.json" ] && new=1
  [ -e "$LEGACY_STATE_DIR/panel-settings.json" ] && old=1
  if [ ! -e "$DATA_ROOT/settings.json" ] && [ -e "$LEGACY_STATE_DIR/panel-settings.json" ]; then pending=1; fi
  # inbox (a directory counts as data only when it holds at least one entry); $SPV_INBOX_DIR is explicit
  if [ -z "${SPV_INBOX_DIR:-}" ]; then
    present dir "$DATA_ROOT/inbox" && new=1
    present dir "$LEGACY_STATE_DIR/inbox" && old=1
    if ! present dir "$DATA_ROOT/inbox" && present dir "$LEGACY_STATE_DIR/inbox"; then pending=1; fi
  fi
  # append-only files
  local pair current legacy
  for pair in "records/work-reclaimed.jsonl:work-reclaimed.jsonl" "logs/restart-all.log:restart-all.log" "logs/prepare.log:prepare.log"; do
    current=${pair%%:*}
    legacy=${pair##*:}
    # An explicit $SPV_PREPARE_LOG is outside the root and never migrates.
    if [ "$legacy" = prepare.log ] && [ -n "${SPV_PREPARE_LOG:-}" ]; then continue; fi
    [ -e "$DATA_ROOT/$current" ] && new=1
    [ -e "$LEGACY_STATE_DIR/$legacy" ] && old=1
    if [ ! -e "$DATA_ROOT/$current" ] && [ -e "$LEGACY_STATE_DIR/$legacy" ]; then pending=1; fi
  done
  # An install-created empty root is the new layout; old data alone still reports "old".
  if [ "$new" -eq 0 ] && [ "$old" -eq 0 ] && [ -d "$DATA_ROOT" ]; then new=1; fi
  if [ "$new" -eq 1 ] && [ "$old" -eq 1 ]; then
    note "data layout: both (new data under $DATA_ROOT, old data still under $LEGACY_STATE_DIR)"
  elif [ "$new" -eq 1 ]; then
    note "data layout: new ($DATA_ROOT)"
  elif [ "$old" -eq 1 ]; then
    note "data layout: old (our data is still under $LEGACY_STATE_DIR; the first reader moves it)"
  else
    note "data layout: none (nothing of ours is on disk yet)"
  fi
  if [ "$pending" -eq 1 ]; then
    note "migration: pending (the first reader moves it to $DATA_ROOT; $LEGACY_STATE_DIR stays readable on failure)"
  else
    note "migration: none"
  fi
}

# The loader row must be a real `name:` line, not a comment that happens to mention the package.
#
# This is a grep, not a YAML parse: a `name:` line under some unrelated block still passes, and a
# duplicate id is not detected. That residual is acceptable for a one-line append; dsh's own config
# validation is the authority on the composed tree.
loader_row_present() {
  local patch=$1
  [ -f "$patch" ] && grep -qE "^[[:space:]]*name:[[:space:]]*['\"]wheelchair-agent-webui['\"]" "$patch"
}

# Compare the installed webui package with what this checkout would write, and prove the loader row
# without which dsh would never mount it. The `diff -r` also proves the self-contained core copies
# (lib/core/*.js, lib/shared/queue.js and lib/shared/settings.js) match the checkout they were generated from.
check_webui() {
  local staged patch=$PROFILE_DIR/cordis.patch.yml
  staged=$(mktemp -d) || {
    fail 'could not create a temporary directory for the webui check'
    fix 'check that $TMPDIR (or /tmp) is writable, then rerun: bash install.sh --check'
    return
  }
  if ! render_webui_into "$staged" >/dev/null 2>&1; then
    fail 'the webui package cannot be rendered from this checkout'
    fix "run: bash $SELF_DIR/install.sh"
    rm -rf "$staged"
    return
  fi
  if [ ! -d "$WEBUI_TARGET" ]; then
    fail "the webui package is not installed at $WEBUI_TARGET"
    fix 'run: bash install.sh'
    rm -rf "$staged"
    return
  fi
  local staged_digest installed_digest
  staged_digest=$(node "$SELF_DIR/src/shared/install-stamp.js" component webui "$staged" 2>/dev/null)
  installed_digest=$(node "$SELF_DIR/src/shared/install-stamp.js" component webui "$WEBUI_TARGET" 2>/dev/null)
  if [ -n "$staged_digest" ] && [ "$staged_digest" = "$installed_digest" ]; then
    ok "webui package matches its sources ($WEBUI_TARGET)"
  else
    fail "the installed webui package at $WEBUI_TARGET differs from this checkout"
    diff -r "$staged" "$WEBUI_TARGET" 2>&1 | sed -n '1,8p' | sed 's/^/     /'
    fix 'run: bash install.sh'
  fi
  rm -rf "$staged"
  if loader_row_present "$patch"; then
    ok "the webui loader row is present in $patch"
  else
    fail "the webui loader row is missing from $patch, so dsh never mounts the package"
    fix 'run: bash install.sh'
  fi
}

# All four self-built profiles, the deployment registry and both overlays are owned by
# src/spv/profiles.js. Its `check` is read-only: it names drift, reports legacy directories (never
# deletes them) and prints the copy-paste fix, exactly like the sync a real install runs.
check_profiles() {
  local report
  if report=$(node "$SELF_DIR/src/spv/profiles.js" check \
    --dsh-home "$DSH_HOME_DIR" --data-root "$DATA_ROOT" \
    --state-dir "$LEGACY_STATE_DIR" --preset-dir "$PRESET_DIR" \
    --port "$SERVICE_PORT" 2>&1); then
    printf '%s\n' "$report" | while IFS= read -r line; do
      case $line in
        ok:*) ok "${line#ok: }" ;;
        note:*) note "${line#note: }" ;;
      esac
    done
    return
  fi
  fail 'the wca/wca-spv-tui/wca-spv-web/wca-subspv profiles, the deployment registry or the overlays do not match this checkout'
  printf '%s\n' "$report" | sed 's/^/     /'
  fix 'run: bash install.sh from the wheelchair-agent checkout (after install: wheelchair-agent profiles sync)'
}

# Compare one installed file with what this checkout would write there.
check_rendered() {
  local label=$1 installed=$2 render=$3 staged
  if [ ! -f "$installed" ]; then
    fail "the $label is not installed at $installed"
    fix 'run: bash tools/wheelchair-agent/install.sh'
    return
  fi
  if [ ! -x "$installed" ]; then
    fail "the $label at $installed is not executable"
    fix "run: chmod 0755 $installed"
    return
  fi
  staged=$(mktemp) || { fail 'could not create a temporary file'; return; }
  if ! "$render" "$staged"; then
    fail "the $label cannot be rendered from this checkout"
    rm -f "$staged"
    return
  fi
  if cmp -s "$staged" "$installed"; then
    ok "$label matches this checkout ($installed)"
  else
    fail "the $label at $installed differs from this checkout"
    fix 'run: bash tools/wheelchair-agent/install.sh'
  fi
  rm -f "$staged"
}

check_cli() {
  check_rendered 'CLI' "$CLI" render_cli
  case ":$PATH:" in
    *":$BIN_DIR:"*) ok "$BIN_DIR is on PATH, so \"wheelchair-agent\" resolves" ;;
    *) note "$BIN_DIR is not on PATH; add it to use the \"wheelchair-agent\" command, or call $CLI directly" ;;
  esac
}

check_launcher() {
  check_rendered 'SPV launcher' "$LAUNCHER" render_launcher
}

check_service() {
  check_rendered 'service manager wrapper' "$SERVICE" 'render_service_wrapper'
}

check_jobctl() {
  check_rendered 'jobctl wrapper' "$JOBCTL" 'render_jobctl_wrapper'
}

render_service_wrapper() { render_wrapper "$1" service; }
render_jobctl_wrapper() { render_wrapper "$1" jobctl; }

# Stage the planner binary for `install_bin`; it is copied verbatim and made executable.
render_core_binary() {
  local dest=$1
  require_core_artifact || return 1
  cp "$CORE_ARTIFACT" "$dest" || return 1
  chmod 0755 "$dest"
}

render_panel_binary() {
  local dest=$1
  require_core_artifact || return 1
  cp "$PANEL_ARTIFACT" "$dest" || return 1
  chmod 0755 "$dest"
}

# The ledger CLI ships beside the core: an installed preset has no checkout `target/`, so it must find
# this binary through BIN_DIR (the client's second search step).
render_wca_tools_binary() {
  local dest=$1
  if [ ! -f "$WCA_TOOLS_ARTIFACT" ]; then
    fail "the wca-tools binary is not built ($WCA_TOOLS_ARTIFACT)"
    fix 'run: bash build/build-core.sh'
    return 1
  fi
  cp "$WCA_TOOLS_ARTIFACT" "$dest" || return 1
  chmod 0755 "$dest"
}

check_wca_tools() {
  if [ ! -f "$WCA_TOOLS_ARTIFACT" ]; then
    fail "the wca-tools binary is not built ($WCA_TOOLS_ARTIFACT)"
    fix 'run: bash build/build-core.sh'
    return
  fi
  check_rendered 'wca-tools' "$WCA_TOOLS_BIN" render_wca_tools_binary
}

check_core_binary() {
  require_core_artifact || return
  if [ ! -f "$CORE_BIN" ]; then
    fail "the Rust core binary is not installed at $CORE_BIN"
    fix 'run: bash tools/wheelchair-agent/install.sh'
    return
  fi
  if [ ! -x "$CORE_BIN" ]; then
    fail "the Rust core binary at $CORE_BIN is not executable"
    fix "run: chmod 0755 $CORE_BIN"
    return
  fi
  local artifact_digest installed_digest
  # The fixed component file name is the basename on both sides, so the artifact and the installed copy
  # compare without caring where they live.
  local core_stamp_args=()
  if [ -f "$CORE_STAMP" ]; then core_stamp_args=(--core-stamp "$CORE_STAMP"); fi
  artifact_digest=$(node "$SELF_DIR/src/shared/install-stamp.js" component core "$CORE_ARTIFACT" "${core_stamp_args[@]}" 2>/dev/null)
  installed_digest=$(node "$SELF_DIR/src/shared/install-stamp.js" component core "$CORE_BIN" "${core_stamp_args[@]}" 2>/dev/null)
  if [ -n "$artifact_digest" ] && [ "$artifact_digest" = "$installed_digest" ]; then
    ok "core binary matches this checkout ($CORE_BIN)"
  else
    fail "the Rust core binary at $CORE_BIN differs from this checkout"
    fix 'run: bash tools/wheelchair-agent/install.sh'
  fi
  if [ ! -x "$PANEL_BIN" ]; then
    fail "the Rust panel binary is not installed at $PANEL_BIN"
    fix 'run: bash tools/wheelchair-agent/install.sh'
    return
  fi
  # Content comparison against the checkout artifact (same digest input as the core above), not a
  # presence check: a present-but-tampered panel must fail here.
  artifact_digest=$(node "$SELF_DIR/src/shared/install-stamp.js" component panel "$PANEL_ARTIFACT" "${core_stamp_args[@]}" 2>/dev/null)
  installed_digest=$(node "$SELF_DIR/src/shared/install-stamp.js" component panel "$PANEL_BIN" "${core_stamp_args[@]}" 2>/dev/null)
  if [ -n "$artifact_digest" ] && [ "$artifact_digest" = "$installed_digest" ]; then
    ok "panel binary matches this checkout ($PANEL_BIN)"
  else
    fail "the Rust panel binary at $PANEL_BIN differs from this checkout"
    fix 'run: bash tools/wheelchair-agent/install.sh'
  fi
}

# The install stamp: the component digests this machine actually installed, written after a successful
# install and compared by --check and by the cold-install notice. It is not a checksum of the checkout:
# a comment-only merge keeps the preset digest identical, so nothing goes stale.
check_install_stamp() {
  local stamp=$DATA_ROOT/installed.json out status
  if [ ! -f "$stamp" ]; then
    note 'no install stamp yet; the next successful install writes one, and cold-install notices stay unconditional until then'
    return
  fi
  local core_stamp_args=()
  if [ -f "$CORE_STAMP" ]; then core_stamp_args=(--core-stamp "$CORE_STAMP"); fi
  out=$(node "$SELF_DIR/src/shared/install-stamp.js" verify \
    --stamp "$stamp" --preset "$PRESET_DIR" --webui "$WEBUI_TARGET" --bin "$BIN_DIR" --core "$CORE_BIN" --panel "$PANEL_BIN" \
    --superagent "$SUPERAGENT_DIR" "${core_stamp_args[@]}" 2>&1)
  status=$?
  case $status in
    0) ok 'install stamp matches the installed files' ;;
    1)
       case $out in
         *superagent*)
           fail "the vendored dsh-superagent build does not match its sources ($out)"
           fix 'rerun: bash install.sh (it runs pnpm install/build in dsh-superagent)' ;;
         *)
           fail "the install stamp at $stamp does not match the installed files ($out)"
           fix 'rerun: bash install.sh from this checkout' ;;
       esac ;;
    3) fail "the install stamp at $stamp is unreadable"
       fix "delete $stamp, then rerun: bash install.sh" ;;
    4) note 'no install stamp yet; the next successful install writes one, and cold-install notices stay unconditional until then' ;;
    *) fail "the install stamp at $stamp could not be verified: $out"
       fix "delete $stamp, then rerun: bash install.sh" ;;
  esac
}

# The vendored dsh-superagent, as an install component: `--fingerprint`/`--check` and the stamp all go
# through the same digest, so "built from these sources" means the same thing everywhere.
superagent_digest() {
  node "$SELF_DIR/src/shared/install-stamp.js" component superagent "$SUPERAGENT_DIR" 2>/dev/null
}

# The superagent digest recorded by the last successful install, or empty (no stamp / old stamp).
stamp_superagent_digest() {
  node -e '
    const fs = require("node:fs")
    try {
      const stamp = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
      const value = stamp?.components?.superagent?.digest
      if (typeof value === "string") process.stdout.write(value)
    } catch {}
  ' "$DATA_ROOT/installed.json" 2>/dev/null
}

# Build the vendored plugin in place when its lib/ is missing or its sources changed since the last
# install. pnpm install runs only when node_modules is absent (the lockfile pins the tree); a build
# failure is fatal rather than a warning: the installed profiles link at this checkout, so a stale lib/
# would leave the running agent on old code while install claims success.
ensure_superagent_build() {
  if [ ! -d "$SUPERAGENT_DIR" ]; then
    fail "the vendored dsh-superagent is missing at $SUPERAGENT_DIR"
    fix 'restore it from git (git checkout -- dsh-superagent), then rerun: bash install.sh'
    return 1
  fi
  if [ ! -f "$SUPERAGENT_DIR/package.json" ]; then
    fail "the vendored dsh-superagent at $SUPERAGENT_DIR has no package.json"
    fix 'restore it from git (git checkout -- dsh-superagent), then rerun: bash install.sh'
    return 1
  fi
  if ! command -v "$SUPERAGENT_PNPM" >/dev/null 2>&1 && [ ! -x "$SUPERAGENT_PNPM" ]; then
    fail "pnpm is required to build the vendored dsh-superagent, but $SUPERAGENT_PNPM is not on PATH"
    fix 'install pnpm (https://pnpm.io/installation), or set SPV_INSTALL_SUPERAGENT_PNPM to its path, then rerun: bash install.sh'
    return 1
  fi
  local current recorded
  current=$(superagent_digest)
  recorded=$(stamp_superagent_digest)
  if [ -f "$SUPERAGENT_DIR/lib/index.js" ] && [ -n "$recorded" ] && [ "$current" = "$recorded" ]; then
    ok "vendored dsh-superagent build is current ($SUPERAGENT_DIR/lib)"
    return 0
  fi
  if [ ! -d "$SUPERAGENT_DIR/node_modules" ]; then
    printf 'installing dsh-superagent dependencies...\n'
    if ! ( cd "$SUPERAGENT_DIR" && "$SUPERAGENT_PNPM" install --frozen-lockfile ); then
      fail "pnpm install --frozen-lockfile failed in $SUPERAGENT_DIR"
      fix 'fix the dependency error above, then rerun: bash install.sh'
      return 1
    fi
  fi
  printf 'building dsh-superagent...\n'
  if ! ( cd "$SUPERAGENT_DIR" && "$SUPERAGENT_PNPM" build ); then
    fail "pnpm build failed in $SUPERAGENT_DIR"
    fix 'fix the build error above, then rerun: bash install.sh'
    return 1
  fi
  if [ ! -f "$SUPERAGENT_DIR/lib/index.js" ]; then
    fail "pnpm build finished but $SUPERAGENT_DIR/lib/index.js is missing"
    fix 'inspect the vendored build configuration, then rerun: bash install.sh'
    return 1
  fi
  ok "built the vendored dsh-superagent ($SUPERAGENT_DIR/lib)"
  return 0
}

# --check item: the vendored plugin must be present and built. Drift between the build and its sources is
# reported by check_install_stamp, which compares this same digest against the install stamp.
check_superagent_build() {
  if [ ! -d "$SUPERAGENT_DIR" ]; then
    fail "the vendored dsh-superagent is missing at $SUPERAGENT_DIR"
    fix 'restore it from git (git checkout -- dsh-superagent)'
    return
  fi
  if [ ! -f "$SUPERAGENT_DIR/lib/index.js" ]; then
    fail "the vendored dsh-superagent has no build output ($SUPERAGENT_DIR/lib/index.js)"
    fix 'rerun: bash install.sh (it runs pnpm install/build in dsh-superagent)'
    return
  fi
  ok "vendored dsh-superagent build present ($SUPERAGENT_DIR/lib)"
}

# The first running superagent service PID, or empty.
#
# The pre-flight already found every service PID (listening socket plus /proc), so this reuses that list
# instead of running the process hunt a second time.
service_pid() {
  printf '%s' "${SERVICE_PIDS%% *}"
}

# Verify the *service process's* PATH, not this shell's.
#
# The panel's prepare command is executed by the superagent service, so `wheelchair-agent` must resolve
# inside that process. `$PATH` here says nothing about it: the service may have been started from a
# different shell, or before BIN_DIR was added. /proc/<pid>/environ is the only place that answers it.
#
# A deployment can be running and still unusable: an empty policy.sources.spv.allowed makes every dispatch
# `not_a_member` (silently ignored), and an empty executor.prepare starts workers without a clone. Both are
# per-deployment settings that `deployment setup` fills, so --check reports them as notes, not failures, and
# stays read-only. The node helper only reads the registry and each panel's settings API.
check_deployment_settings() {
  local report status line
  report=$(WHEELCHAIR_AGENT_HOME="$DATA_ROOT" node "$SELF_DIR/src/spv/deployment-policy.js" audit 2>&1)
  status=$?
  if [ "$status" -ne 0 ]; then
    note "could not check deployment settings: $report"
    return
  fi
  if [ -z "$report" ]; then
    note 'deployment settings: every registered deployment has an allowed identity and a prepare command'
    return
  fi
  printf '%s\n' "$report" | while IFS= read -r line; do
    [ -n "$line" ] && note "$line"
  done
}

# A subspv project path may belong to only one deployment. `listDeployments()` already rejects duplicate
# project names and ports, but two different names can still resolve to the same real checkout (a symlink or
# a moved directory), and then dispatch cannot know which instance owns it. --check reports each such path as
# a failure and stays read-only: it never deletes an entry to repair the registry.
check_deployment_registry() {
  local report status line
  report=$(WHEELCHAIR_AGENT_HOME="$DATA_ROOT" SPV_PROJECTS_ROOT="$PROJECTS_ROOT" node --input-type=module -e '
import { pathToFileURL } from "node:url"
import { join } from "node:path"
const [self] = process.argv.slice(1)
try {
  const { listDeployments, projectPathConflicts, describePathConflict } = await import(
    pathToFileURL(join(self, "src", "shared", "deployments.js")).href
  )
  const registry = listDeployments()
  for (const conflict of projectPathConflicts(registry.deployments)) {
    console.log(describePathConflict(conflict))
    process.exitCode = 1
  }
} catch (error) {
  console.error(`could not check the deployment registry: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
' "$SELF_DIR" 2>&1)
  status=$?
  if [ "$status" -eq 0 ]; then
    ok 'every subspv project path belongs to exactly one deployment'
    return
  fi
  while IFS= read -r line; do
    [ -n "$line" ] && fail "$line"
  done <<< "$report"
  fix 'remove all but one deployment for that path: wheelchair-agent deployment remove <project>'
}

# A stopped service is not a failure: the operator may install before starting it. Say so and move on.
check_service_path() {
  local pid path entry found=0
  pid=$(service_pid)
  if [ -z "$pid" ]; then
    note 'the superagent service is not running, so its PATH was not checked; start it and rerun --check'
    return
  fi
  if [ ! -r "/proc/$pid/environ" ]; then
    note "cannot read /proc/$pid/environ for pid $pid, so the service PATH was not checked"
    return
  fi
  path=$(tr '\0' '\n' < "/proc/$pid/environ" | sed -n 's/^PATH=//p' | head -1)
  if [ -z "$path" ]; then
    fail "the service process (pid $pid) has no PATH in its environment"
    fix 'restart it from a shell where PATH is set: wheelchair-agent service restart'
    return
  fi
  local IFS=:
  for entry in $path; do
    if [ "$entry" = "$BIN_DIR" ]; then found=1; break; fi
  done
  unset IFS
  if [ "$found" -eq 1 ]; then
    ok "the service process (pid $pid) has $BIN_DIR on its PATH, so \"wheelchair-agent prepare\" resolves"
  else
    fail "the service process (pid $pid) does not have $BIN_DIR on its PATH, so the panel's \"wheelchair-agent prepare\" would fail with command not found"
    fix "add $BIN_DIR to the PATH the service is started with, then: wheelchair-agent service restart"
  fi
}

# An older panel host (started before the panel became its own dsh instance) keeps `panel.port` and
# serves the page shell it booted with. A cold install replaces `webui/lib/client.js` underneath it, so
# the browser gets the new bundle from the old shell and dies on it. Report the holder and the exact
# commands; never signal it (that is the operator's decision) and never fail the install over it. The
# detection is read-only: it reads /proc and settings, and writes nothing.
panel_upgrade_note() {
  local out port pid
  out=$(WHEELCHAIR_AGENT_HOME="$DATA_ROOT" DSH_SUPERAGENT_STATE_DIR="$LEGACY_STATE_DIR" \
        node "$SELF_DIR/src/spv/panel-instance.js" legacy-holder 2>/dev/null) || return 0
  port=$(printf '%s\n' "$out" | sed -n 's/^panel_holder_port=//p')
  pid=$(printf '%s\n' "$out" | sed -n 's/^panel_holder_pid=//p')
  if [ -z "$port" ] || [ -z "$pid" ]; then
    return 0
  fi
  note "port $port is held by pid $pid, an older panel host (started before the panel became its own dsh instance);"
  printf '      stop it with "kill -INT %s" (panel stop only knows the current panel instance), then "wheelchair-agent panel start --detach"\n' "$pid"
  return 0
}

check_prerequisites() {
  require_node || true
  require_dsh_tui || true
  require_python3 || true
}

# ---------------------------------------------------------------------- refusal

# What is in use, one line per holder. Empty when the probe found nothing.
in_use_lines() {
  if [ -n "$SERVICE_PIDS" ]; then
    printf '  - the superagent service (pid %s, port %s)\n' "$(service_pid)" "$SERVICE_PORT"
  fi
  if [ -n "$SPV_PIDS" ]; then
    printf '  - a live SPV session (pids %s)\n' "$SPV_PIDS"
  fi
}

# The one-line warning for a service holder that is not this install's. Printed by the refusal and by
# --check so both say the same thing; empty when every service holder belongs to this install.
#
# It exists because "service stop --all" is a working command on this machine that stops the operator's
# real service: an agent reading a refusal must be told, in the refusal itself, that this holder is not
# the thing it may stop. The remedy for an isolated-home install is its own port, not a stopped service.
foreign_service_note() {
  if [ -z "$FOREIGN_SERVICE_PIDS" ]; then
    return 0
  fi
  printf 'note: that service belongs to another install (%s) on the shared default port 3082; do not stop it. For a sandbox install, set DSH_SUPERAGENT_URL=http://127.0.0.1:<free port> and pass --port <free port>, or point SPV_INSTALL_PROBE at a fake probe in tests.\n' "$FOREIGN_SERVICE_HOME"
}

# The exact commands that clear the refusal, install and start everything again.
#
# Absolute paths (shell-quoted with %q) so the lines still work when BIN_DIR is not on PATH or the
# checkout path contains spaces, and only the holders actually present are told to stop. A service
# belonging to another install is never one of them: the install goes to its own port instead.
refusal_commands() {
  if [ -n "$SERVICE_PIDS" ] && [ -z "$FOREIGN_SERVICE_PIDS" ]; then
    printf '  %q service stop --all\n' "$CLI"
  fi
  if [ -n "$SPV_PIDS" ]; then
    printf '  # exit the SPV session (Ctrl-D); it cannot be stopped from here\n'
  fi
  if [ -n "$FOREIGN_SERVICE_PIDS" ]; then
    printf '  DSH_SUPERAGENT_URL=http://127.0.0.1:<free port> bash %q --port <free port> --project %s\n' "$SELF_DIR/install.sh" "${PROJECT_NAME:-<project>}"
  else
    printf '  bash %q --project %s\n' "$SELF_DIR/install.sh" "${PROJECT_NAME:-<project>}"
  fi
  if [ -n "$SERVICE_PIDS" ]; then
    printf '  %q service start --all\n' "$CLI"
  fi
  printf '  %q spv\n' "$CLI"
}

# The refusal body, shared by the terminal and the SPV notice so both say the same thing.
refusal_text() {
  printf 'Cold install refused: the wheelchair-agent install targets are in use.\n\n'
  printf 'In use:\n'
  in_use_lines
  foreign_service_note
  printf '\ninstall.sh performs cold installs only, so nothing was installed or changed.\n\n'
  if [ -n "$FOREIGN_SERVICE_PIDS" ]; then
    printf 'Keep that service running. Install this one on its own port:\n'
  else
    printf 'Stop what is in use, install, then start it again:\n'
  fi
  refusal_commands
  if [ -n "$FOREIGN_SERVICE_PIDS" ]; then
    printf '\nDo not stop that service: it belongs to another install. Run this install in its own sandbox home on a free port (above), or report that the shared default port is occupied.\n'
  else
    printf '\nTell the operator that the install is waiting on this restart.\n'
  fi
}

# A deterministic id for this refusal: identical blockers replace one outbox file (two runs do not stack
# two notices), while a changed blocker set is a new notice. cksum is POSIX, so no hashing tool is assumed.
notice_id_for_blockers() {
  printf 'install-cold-refusal-%s' \
    "$(printf '%s|%s' "$SERVICE_PIDS" "$SPV_PIDS" | cksum | cut -d' ' -f1)"
}

# Queue one `notice` for the SPV session; never fail the refusal because nobody could be notified.
#
# build/refusal-notice.mjs uses writeMessage() from src/shared/queue.js, the same outbox channel the
# `spv` Source writes results into, and prints `skipped:` when the queue does not exist. That skipped
# line is the one-line explanation, and the exit code stays 3 either way.
refusal_notice() {
  local out id
  id=$(notice_id_for_blockers)
  # The registry is the only deployment source, so name the project when the script inferred one;
  # without it the notice helper reports "cannot tell which deployment" instead of guessing a queue.
  local -a projectArgs=()
  if [ -n "$PROJECT_NAME" ]; then
    projectArgs=(--project "$PROJECT_NAME")
  fi
  if ! out=$(refusal_text | node "$SELF_DIR/build/refusal-notice.mjs" "$id" "${projectArgs[@]}" 2>&1); then
    note "could not queue the SPV refusal notice: $out"
    return 0
  fi
  case $out in
    queued:*) note "queued one notice for the SPV session: ${out#queued: }" ;;
    skipped:*) note "${out#skipped: }" ;;
    *) note "$out" ;;
  esac
  return 0
}

# Refuse the hot install: explain, notify SPV, touch nothing, exit 3.
refuse_install() {
  printf 'FAIL: refusing to install: the files this script installs are in use (cold installs only).\n' >&2
  refusal_text >&2
  refusal_notice
  exit 3
}

# ------------------------------------------------------------------ install mode

# Create the data root and its empty subdirectories. Idempotent and additive: an existing inbox, settings
# file or log is never touched or deleted. A relative WHEELCHAIR_AGENT_HOME is a loud failure, not a path
# resolved against the checkout.
create_data_root() {
  case $DATA_ROOT in
    /*) ;;
    *)
      fail "WHEELCHAIR_AGENT_HOME must be an absolute path, got ${WHEELCHAIR_AGENT_HOME:-$DATA_ROOT}"
      fix 'set WHEELCHAIR_AGENT_HOME to an absolute directory, or unset it to use ~/.wheelchair-agent'
      return 1 ;;
  esac
  if mkdir -p "$DATA_ROOT/logs" "$DATA_ROOT/records" "$DATA_ROOT/inbox"; then
    ok "data root: $DATA_ROOT"
    return 0
  fi
  fail "cannot create the data root $DATA_ROOT"
  fix "check that $DATA_ROOT (and its parent) is writable, or set WHEELCHAIR_AGENT_HOME, then rerun this script"
  return 1
}

# Create a self-contained settings file instead of warning about a missing one: `ensureSettingsFile`
# writes every KEY_SPECS default into `values` (marked in `filled`), so the file can be inspected and
# hand-edited without knowing the source. Existing files are left untouched (the Node helper opens with
# `wx`); keys an older file is missing are filled once by the first `resolveSettings()` read, not here.
#
# This is a reader, so it can also complete the one-shot data migration when an old layout exists
# (`settingsFile()`/`resolveData()` do that before the existence test); the helper returns the path it
# actually used, and we report that path rather than assuming the new one. The Node URL is built with
# pathToFileURL so a checkout path containing `#`, `?` or `%` cannot corrupt the import.
ensure_settings_file() {
  local out
  if out=$(node --input-type=module -e \
      'import { pathToFileURL } from "node:url"; const { ensureSettingsFile } = await import(pathToFileURL(process.argv[1]).href); const result = ensureSettingsFile(); process.stdout.write(result.file)' \
      "$SELF_DIR/src/shared/settings.js" 2>&1); then
    if [ -f "$out" ]; then
      ok "settings file: $out"
      return 0
    fi
    fail "the settings helper reported $out, but no file exists there"
    fix "check the data root and its permissions, then rerun this script"
    return 1
  fi
  fail "cannot create the settings file under $DATA_ROOT"
  printf '%s\n' "$out" | sed 's/^/      /'
  fix "check that $DATA_ROOT is writable, fix the error above, then rerun this script"
  return 1
}

# Record what this install placed, so `--check` and the cold-install notice can compare semantics instead
# of bytes. The payload is rendered once more through the same functions an install uses: the stamp must
# describe the installed files, never a reconstruction that happens to look similar.
#
# A missing `git` is not a failure: the commit is informational, and `|| true` keeps the empty string.
write_install_stamp() {
  local root stamp=$DATA_ROOT/installed.json commit
  root=$(mktemp -d) || {
    fail 'could not create a staging directory for the install stamp'
    fix 'check that $TMPDIR (or /tmp) is writable, then rerun this script'
    return 1
  }
  if ! render_payload_into "$root" >/dev/null 2>&1; then
    rm -rf "$root"
    [ "$PROBLEMS" -gt 0 ] || fail 'the preset payload could not be rendered for the install stamp'
    return 1
  fi
  commit=$(git -C "$SELF_DIR" rev-parse HEAD 2>/dev/null || true)
  local core_stamp_args=()
  if [ -f "$CORE_STAMP" ]; then core_stamp_args=(--core-stamp "$CORE_STAMP"); fi
  if ! node "$SELF_DIR/src/shared/install-stamp.js" write \
      --stamp "$stamp" \
      --preset "$root/preset" --webui "$root/webui" --bin "$root/bin" --core "$CORE_ARTIFACT" --panel "$PANEL_ARTIFACT" \
      --superagent "$SUPERAGENT_DIR" \
      "${core_stamp_args[@]}" \
      --preset-dir "$PRESET_DIR" --commit "$commit" >/dev/null 2>&1; then
    rm -rf "$root"
    fail "could not write the install stamp at $stamp"
    fix "check that $DATA_ROOT is writable, then rerun: bash install.sh"
    return 1
  fi
  rm -rf "$root"
  ok "install stamp: $stamp"
  return 0
}

# Record this install as the deployment of --project. Only a successful install calls this: `--check` and
# `--fingerprint` never write the registry or an instance overlay. Since #48 the registry is the only source,
# so an install without --project (and without a unique match against the registry) is refused outright:
# there is no "install the one deployment" fallback left.
#
# The registry format lives in src/shared/deployments.js; this function only feeds it the values this
# install just used, through the installed CLI (the same writer a human would call). `tools/wheelchair-agent`
# is the legacy single deployment: it keeps the base stateDir and the install port. Every other project gets
# its own stateDir `<base>/<slug>` and the next free port, so its sessions/tickets/workers are separate. The
# instance overlay is rendered by `deployment add` (only when the file does not already exist). A failure
# here is a real failure: the preset and service landed, but dispatch for the project would not reach this
# queue.
register_deployment() {
  [ -n "$PROJECT_NAME" ] || return 0
  local state_dir queue slug installed_sha output repo='' remote='' legacy_shape=0
  local -a args
  if [ "$PROJECT_NAME" = "tools/wheelchair-agent" ]; then
    legacy_shape=1
    state_dir=$LEGACY_STATE_DIR
  else
    # Same slug rule as src/shared/deployments.js: lower-case the leaf, turn other characters into "-".
    slug=$(printf '%s' "${PROJECT_NAME#*/}" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9._-]/-/g; s/^-*//; s/-*$//')
    state_dir=$LEGACY_STATE_DIR/$slug
  fi
  # A deployment always reads <stateDir>/spv (its instance resolves the queue from its own stateDir);
  # $SPV_QUEUE_DIR stays a runtime dispatch override and is deliberately not recorded.
  queue=$state_dir/spv
  if [ -n "${SPV_QUEUE_DIR:-}" ] && [ "$SPV_QUEUE_DIR" != "$queue" ]; then
    note "SPV_QUEUE_DIR=$SPV_QUEUE_DIR stays a runtime dispatch override; the registry records $queue because the deployment reads its own stateDir queue"
  fi
  # installedSha 取这次安装刚写下的戳（DATA_ROOT/installed.json），而不是临时 git 查询：它和
  # `--check` 比对的是同一份“装了什么”的记录。
  installed_sha=$(node -e 'const fs=require("fs"); try { const stamp=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); if (typeof stamp.commit==="string") process.stdout.write(stamp.commit) } catch {}' \
    "$DATA_ROOT/installed.json" 2>/dev/null || true)
  # 正常情况 install.sh 就跑在项目仓库自己的 checkout 里：它的 origin 就是这个项目的 GitHub 仓库。
  # 显式带上它可以不依赖 <projectsRoot>/<project> 已经存在（早装、或从任意目录安装时也可用）；
  # 非本项目 checkout（例如为 tools/demo 安装但人在 wheelchair-agent 里）则留空，让 CLI 去推。
  remote=$(git -C "$SELF_DIR" config --get remote.origin.url 2>/dev/null || true)
  if [ -n "$remote" ]; then
    repo=$(node --input-type=module -e 'import { pathToFileURL } from "node:url"; const m = await import(pathToFileURL(process.argv[1]).href); const r = m.repositoryFromRemote(process.argv[2]); const leaf = process.argv[3].split("/").pop().toLowerCase(); if (r && r.split("/").pop().toLowerCase() === leaf) process.stdout.write(r)' \
      "$SELF_DIR/src/shared/deployments.js" "$remote" "$PROJECT_NAME" 2>/dev/null || true)
  fi
  args=(deployment add "$PROJECT_NAME" --profile "$PROFILE_ID" --state-dir "$state_dir" \
    --queue-dir "$queue")
  if [ -n "$repo" ]; then
    args+=(--repo "$repo")
  fi
  if [ "$legacy_shape" -eq 1 ]; then
    args+=(--port "$SERVICE_PORT")
  fi
  if [ -n "$installed_sha" ]; then
    args+=(--installed-sha "$installed_sha")
  fi
  if output=$("$CLI" "${args[@]}" 2>&1); then
    printf '%s\n' "$output" | sed 's/^/     /'
    ok "deployment registry: $PROJECT_NAME -> $queue"
    return 0
  fi
  fail "the install succeeded, but recording $PROJECT_NAME in the deployment registry failed"
  printf '%s\n' "$output" | sed 's/^/      /'
  if [ "$legacy_shape" -eq 1 ]; then
    fix "run: wheelchair-agent deployment add $PROJECT_NAME --profile $PROFILE_ID --state-dir $state_dir --queue-dir $queue --port $SERVICE_PORT${repo:+ --repo $repo}"
  else
    fix "run: wheelchair-agent deployment add $PROJECT_NAME --profile $PROFILE_ID --state-dir $state_dir --queue-dir $queue${repo:+ --repo $repo}"
  fi
  return 1
}

# Create, migrate or refresh all four self-built dsh profiles from preset/profiles/. The same module
# implements "wheelchair-agent profiles sync": a legacy profiles/superagent is moved whole, every
# package.json/patch/node_modules link is aligned, deployments are pointed at wca, and both overlays
# are installed. A profile directory is never deleted; leftovers are only reported.
sync_profiles() {
  local report status line
  if report=$(node "$SELF_DIR/src/spv/profiles.js" sync \
    --dsh-home "$DSH_HOME_DIR" --data-root "$DATA_ROOT" \
    --state-dir "$LEGACY_STATE_DIR" --preset-dir "$PRESET_DIR" \
    --port "$SERVICE_PORT" \
    --template-dir "$SELF_DIR/preset/profiles" \
    --panel-overlay "$SELF_DIR/preset/panel.patch.yml" \
    --spv-overlay "$SELF_DIR/preset/spv-web.patch.yml" 2>&1); then
    status=0
  else
    status=1
  fi
  while IFS= read -r line; do
    case $line in
      problem:*) fail "${line#problem: }" ;;
      '  fix:'*) fix "${line#  fix: }" ;;
      note:*) note "${line#note: }" ;;
      '') ;;
      *) ok "$line" ;;
    esac
  done <<< "$report"
  if [ "$status" -ne 0 ]; then
    fail 'the wca/wca-spv-tui/wca-spv-web/wca-subspv profiles could not be aligned with the installed preset'
    fix 'fix the problem(s) above, then rerun: bash install.sh'
    return 1
  fi
}

install_preset() {
  local staged backup
  staged=$(mktemp -d) || { fail 'could not create a staging directory'; return 1; }
  if ! render_into "$staged"; then
    rm -rf "$staged"
    # render_into already reported the specific failure; this keeps the exit status honest even if it did not.
    [ "$PROBLEMS" -gt 0 ] || fail 'the preset could not be rendered'
    return 1
  fi
  mkdir -p "$PRESET_ROOT" || { rm -rf "$staged"; fail "cannot create $PRESET_ROOT"; return 1; }
  if [ -d "$PRESET_DIR" ] && diff -r "$staged" "$PRESET_DIR" >/dev/null 2>&1; then
    ok "up to date: $PRESET_DIR"
    rm -rf "$staged"
    return 0
  fi
  # Atomic replacement: move the old directory aside, move the staged one into place, then drop the old one.
  backup="$PRESET_ROOT/.$PRESET_ID.previous.$$"
  if [ -d "$PRESET_DIR" ]; then
    mv "$PRESET_DIR" "$backup" || { rm -rf "$staged"; fail "cannot move $PRESET_DIR aside"; return 1; }
  fi
  if mv "$staged" "$PRESET_DIR"; then
    rm -rf "$backup"
    ok "installed preset: $PRESET_DIR"
    return 0
  fi
  [ -d "$backup" ] && mv "$backup" "$PRESET_DIR"
  rm -rf "$staged"
  fail "cannot move the staged preset into $PRESET_DIR"
  return 1
}

# Install one rendered file into BIN_DIR atomically; `$2` is the render function, `$3` its extra argument.
install_bin() {
  local target=$1 render=$2 extra=${3:-} staged
  mkdir -p "$BIN_DIR" || { fail "cannot create $BIN_DIR"; return 1; }
  staged="$BIN_DIR/.$(basename "$target").staged.$$"
  if ! "$render" "$staged" "$extra"; then
    rm -f "$staged"
    fail "could not render $(basename "$target")"
    return 1
  fi
  if [ -f "$target" ] && cmp -s "$staged" "$target"; then
    rm -f "$staged"
    ok "up to date: $target"
    return 0
  fi
  if mv -f "$staged" "$target"; then
    ok "installed: $target"
    return 0
  fi
  rm -f "$staged"
  fail "cannot move the staged file into $target"
  return 1
}

# Install the webui package into the superagent profile, atomically and idempotently.
#
# The profile is operator state created by dsh: if it is missing we refuse rather than invent one,
# because a node_modules directory without the profile's own manifests would not boot. The package is
# copied into node_modules and the profile's package.json is deliberately untouched, so a pnpm install
# against the profile may prune it; `--check` detects that and rerunning this script restores it.
install_webui() {
  install_webui_package "$PROFILE_DIR" "$WEBUI_TARGET" wca
}

# Install the webui package into one dsh profile. The browser surface (`wca`) mounts it; the terminal
# surface (`wca-spv-tui`) does not need it.
install_webui_package() {
  local profile_dir=$1 target=$2 label=$3 staged backup
  if [ ! -d "$profile_dir" ]; then
    fail "the dsh profile $label is not installed at $profile_dir"
    fix 'run: bash install.sh'
    return 1
  fi
  if ! mkdir -p "$profile_dir/node_modules"; then
    fail "cannot create $profile_dir/node_modules"
    fix "check that $profile_dir is writable, then rerun this script"
    return 1
  fi
  # Stage next to the target (same filesystem), so the final move is an atomic rename rather than a copy
  # that could leave a half-written package behind.
  staged=$(mktemp -d "$profile_dir/node_modules/.wheelchair-agent-webui.stage.XXXXXX") || {
    fail "could not create a staging directory under $profile_dir/node_modules"
    fix "check that $profile_dir/node_modules is writable, then rerun this script"
    return 1
  }
  if ! render_webui_into "$staged"; then
    rm -rf "$staged"
    [ "$PROBLEMS" -gt 0 ] || fail 'the webui package could not be rendered'
    return 1
  fi
  if [ -d "$target" ] && diff -r "$staged" "$target" >/dev/null 2>&1; then
    ok "up to date: $target"
    rm -rf "$staged"
    return 0
  fi
  backup="$profile_dir/node_modules/.wheelchair-agent-webui.previous.$$"
  if [ -d "$target" ]; then
    mv "$target" "$backup" || {
      rm -rf "$staged"
      fail "cannot move $target aside"
      fix "check that $profile_dir/node_modules is writable and no other process is installing, then rerun this script"
      return 1
    }
  fi
  if mv "$staged" "$target"; then
    rm -rf "$backup"
    ok "installed webui package: $target"
    return 0
  fi
  [ -d "$backup" ] && mv "$backup" "$target"
  rm -rf "$staged"
  fail "cannot move the staged webui package into $target"
  fix "check that $profile_dir/node_modules is writable and no other process is installing, then rerun this script"
  return 1
}

# Append the loader row that makes dsh mount the package. dsh-client-modules only scans bare package
# specifiers for `dsh.client`, so the row is the only way the browser bundle is discovered.
#
# Idempotent: `loader_row_present` makes a re-run a no-op, and appending (never rewriting) keeps the
# operator's existing patch intact.
ensure_webui_loader() {
  ensure_webui_loader_in "$PROFILE_DIR" wca
}

ensure_webui_loader_in() {
  local profile_dir=$1 label=$2 patch=$1/cordis.patch.yml
  if [ ! -d "$profile_dir" ]; then
    fail "cannot add the webui loader row: $profile_dir does not exist"
    fix 'run: bash install.sh'
    return 1
  fi
  if loader_row_present "$patch"; then
    ok "webui loader row present: $patch"
    return 0
  fi
  {
    printf '\n# Review inbox panel (webui/): an independent package because dsh-client-modules only\n'
    printf '# scans bare package specifiers for dsh.client declarations.\n'
    printf -- '- insert:\n'
    printf '    - id: wheelchair-webui\n'
    printf "      name: 'wheelchair-agent-webui'\n"
  } >> "$patch" || {
    fail "cannot append the webui loader row to $patch"
    fix "check that $patch is writable (or delete a stale lock file), then rerun this script"
    return 1
  }
  ok "added the webui loader row to $patch"
}

# --------------------------------------------------------------- fingerprint mode

# Internal, read-only: the fingerprint of exactly what an install would place. `src/spv/inbox.js` runs
# this after a merge to decide whether the cold-install notice is worth queueing. Nothing but the JSON
# may reach stdout: every render message is redirected to stderr, and no probe, data root or stamp is
# touched.
if [ "$FINGERPRINT" -eq 1 ]; then
  if ! require_node >&2; then
    printf '\n%d problem(s) blocked the fingerprint.\n' "$PROBLEMS" >&2
    exit 1
  fi
  fingerprint_root=$(mktemp -d) || {
    printf 'FAIL: could not create a temporary directory for the fingerprint\n' >&2
    exit 1
  }
  trap 'rm -rf "$fingerprint_root"' EXIT
  if ! render_payload_into "$fingerprint_root" >&2; then
    printf '\n%d problem(s) blocked the fingerprint.\n' "$PROBLEMS" >&2
    exit 1
  fi
  if [ "$PROBLEMS" -gt 0 ]; then
    printf '\n%d problem(s) blocked the fingerprint.\n' "$PROBLEMS" >&2
    exit 1
  fi
  fingerprint_core_args=()
  if [ -f "$CORE_STAMP" ]; then fingerprint_core_args=(--core-stamp "$CORE_STAMP"); fi
  node "$SELF_DIR/src/shared/install-stamp.js" fingerprint \
    --preset "$fingerprint_root/preset" \
    --webui "$fingerprint_root/webui" \
    --bin "$fingerprint_root/bin" \
    --core "$CORE_ARTIFACT" --panel "$PANEL_ARTIFACT" --superagent "$SUPERAGENT_DIR" "${fingerprint_core_args[@]}"
  exit $?
fi

# --------------------------------------------------------------------------- main

if [ "$CHECK" -eq 1 ]; then
  check_prerequisites
  # Report the in-use holders (the cold-install gate). This is a note, never a refusal: --check is
  # read-only and must stay usable while everything runs. When python3 is missing, require_python3
  # already failed; do not add a second, redundant probe failure.
  if [ -n "${SPV_INSTALL_PROBE:-}" ] || command -v python3 >/dev/null 2>&1; then
    if probe_in_use; then
      if [ -n "$SERVICE_PIDS" ]; then
        note "the superagent service is running (pid $(service_pid), port $SERVICE_PORT); --check is read-only and does not refuse"
        # Same sentence as the refusal: a foreign service is named, never suggested for stopping.
        foreign_service_note
      fi
      if [ -n "$SPV_PIDS" ]; then
        note "a live SPV session holds the preset (pids $SPV_PIDS); a real install would refuse with exit 3 until it exits"
      fi
      if [ -z "$SERVICE_PIDS" ] && [ -z "$SPV_PIDS" ]; then
        note 'no running service or SPV session holds the install targets; a cold install is allowed'
      fi
    fi
  else
    note 'python3 is missing, so the in-use pre-flight was skipped; --check cannot prove a cold install is allowed'
  fi
  if [ -n "$PROJECT_NAME" ]; then
    note "--check is read-only: the deployment entry and instance overlay for $PROJECT_NAME are written by a real install, nothing was written now"
  fi
  check_data_root
  check_preset
  check_webui
  check_profiles
  check_cli
  check_launcher
  check_service
  check_jobctl
  check_core_freshness
  check_core_binary
  check_wca_tools
  check_superagent_build
  check_install_stamp
  check_service_path
  check_deployment_registry
  check_deployment_settings
  panel_upgrade_note
  if [ "$PROBLEMS" -gt 0 ]; then
    printf '\n%d check(s) failed.\n' "$PROBLEMS"
    exit 2
  fi
  printf '\nAll checks passed.\n'
  exit 0
fi

if ! require_node; then
  printf '\n1 problem(s) blocked the install.\n'
  exit 1
fi
if ! require_dsh_tui; then
  printf '\n1 problem(s) blocked the install.\n'
  exit 1
fi
if ! require_python3; then
  printf '\n1 problem(s) blocked the install.\n'
  exit 1
fi

# The gate: everything below writes, so this must pass first. A probe failure is an install failure (1),
# not a refusal (3): the targets were not proven free, and guessing either way is worse than stopping.
if ! probe_in_use; then
  printf '\n1 problem(s) blocked the install.\n'
  exit 1
fi
if [ -n "$SERVICE_PIDS" ] || [ -n "$SPV_PIDS" ]; then
  refuse_install
fi

if ! require_core_artifact; then
  printf '\n1 problem(s) blocked the install.\n'
  exit 1
fi
if ! enforce_fresh_core; then
  printf '\n1 problem(s) blocked the install.\n'
  exit 1
fi

if ! create_data_root; then
  printf '\n1 problem(s) blocked the install.\n'
  exit 1
fi
if ! ensure_settings_file; then
  printf '\n1 problem(s) blocked the install.\n'
  exit 1
fi
if ! ensure_superagent_build; then
  printf '\n1 problem(s) blocked the install.\n'
  exit 1
fi
install_preset
sync_profiles
install_webui
ensure_webui_loader
install_bin "$CLI" render_cli
install_bin "$CORE_BIN" render_core_binary
install_bin "$PANEL_BIN" render_panel_binary
install_bin "$WCA_TOOLS_BIN" render_wca_tools_binary
install_bin "$LAUNCHER" render_launcher
install_bin "$SERVICE" render_service_wrapper
install_bin "$JOBCTL" render_jobctl_wrapper

# The stamp is the last install step: it may only describe a run in which everything else succeeded.
# Registering the project's deployment follows the stamp for the same reason: it names what this run
# installed, so a failed install must not leave a registry entry pointing at half-installed files.
if [ "$PROBLEMS" -eq 0 ]; then
  write_install_stamp
  register_deployment
fi

if [ "$PROBLEMS" -gt 0 ]; then
  printf '\n%d step(s) failed.\n' "$PROBLEMS"
  exit 1
fi

panel_upgrade_note

printf '\nDone. Start the deployment backends, then the SPV session:\n'
printf '  wheelchair-agent service start --all   # every registered backend that executes tickets\n'
printf '  wheelchair-agent deployment setup --project %s   # point that backend at its GitHub repository\n' "${PROJECT_NAME:-<project>}"
printf '  wheelchair-agent spv                   # supervises all deployments; one SPV manages them\n'
# Only when the preset really landed: printing a command for a file that is not there would send the
# operator to a prepare command that fails on every ticket.
if [ -f "$PRESET_DIR/prepare.sh" ]; then
  # The command name, not an absolute path: the panel value must survive a changed DSH_HOME or user name,
  # and the service process's PATH is what resolves it (checked by --check).
  printf '\nPaste this into the panel (Settings -> Execution -> Prepare command):\n'
  printf '  wheelchair-agent prepare --project %s\n' "${PROJECT_NAME:-<project>}"
fi
