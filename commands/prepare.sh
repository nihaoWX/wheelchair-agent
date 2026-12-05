#!/bin/sh
# The managed prepare command for dsh-superagent tickets, installed by wheelchair-agent/install.sh.
#
# It runs once per new Ticket, before the Ticket's directory exists, with the execution environment's
# variables. Three jobs, in this order:
#
#   1. clone the project named by DSH_SUPERAGENT_SPV_PROJECT into DSH_SUPERAGENT_DIR (or, with
#      WHEELCHAIR_PREPARE_MODE=worktree, create a linked git worktree there for a research project);
#   2. give the Ticket's working copy a managed AGENTS.md matching the project type;
#   3. for tools/<name> only, make sure the project has a PRIVATE GitHub remote and point the Ticket's
#      clone at it, so a worker's `git push` and `gh pr create` reach the project, not the panel's
#      configured repository.
#
# The six binding constraints (also recorded in ARCHITECTURE/preset.md):
#   1. a repository this script creates is PRIVATE, never public;
#   2. creating a remote is external state, so it is logged (name, visibility, owner) and a failure
#      names the step that failed instead of continuing;
#   3. research/<name> is local-only: it never gets a remote and is never pushed;
#   4. every Ticket's working copy gets an AGENTS.md matching its project type;
#   5. that AGENTS.md is managed: missing => add, stale => overwrite (the template is the source of truth);
#   6. the templates come from the installed preset, not from a hard-coded development tree.
#
# Environment:
#   DSH_SUPERAGENT_SPV_PROJECT  tools/<name> or research/<name>; when empty, <root>/.superagent-project
#   DSH_SUPERAGENT_DIR          the Ticket's directory (required)
#   WHEELCHAIR_PREPARE_MODE     clone (default) | worktree | cleanup; see `prepare.sh --help`
#   SPV_PROJECTS_ROOT           where the projects live; default $HOME/bioagentforge
#   SPV_PREPARE_TEMPLATES       template directory; default <this script's directory>/agentsmd-examples
#   SPV_PREPARE_DRY_RUN=1       do not mutate the project or GitHub; print what would be done (for tests)
#   SPV_PREPARE_LOG             traceability log; default <root>/logs/prepare.log, where <root> is
#                               $WHEELCHAIR_AGENT_HOME or $HOME/.wheelchair-agent. The old
#                               <DSH_HOME>/state/superagent/prepare.log is moved there once.
#
# Exit status: 0 when the Ticket is ready, 1 with a "FAILED at <step>" line otherwise.
set -eu

STEP=start
step() { printf 'prepare: %s\n' "$*" >&2; }
die() { printf 'prepare: FAILED at %s: %s\n' "$STEP" "$*" >&2; exit 1; }
dry_run() { [ "${SPV_PREPARE_DRY_RUN:-0}" = 1 ]; }

usage() {
  cat <<'EOF'
Usage: prepare.sh [--help]

Runs once per Ticket, before the Ticket's directory exists, with the execution environment's variables.
See the header of this file for the full contract.

Modes (environment variable WHEELCHAIR_PREPARE_MODE):
  (unset) or clone  clone the project into DSH_SUPERAGENT_DIR (the default, unchanged behavior)
  worktree          research/* only: create a linked git worktree at DSH_SUPERAGENT_DIR from the
                    project's current HEAD, then create (or attach) the ticket branch inside it. The
                    source repository's working tree and current branch are untouched; nothing is
                    pushed. Existing target directories and already-registered paths are errors.
                    An existing agent/<name> branch (cleanup keeps branches) is reused. A target left
                    by an interrupted prepare is an error; remove that empty directory by hand.
                    If the source's AGENTS.md is untracked, prepare adds one marked pair of lines to
                    the source repository's .git/info/exclude; this is the only source-side change.
                    If that file is absent or lacks a final newline, the marker records it and cleanup
                    restores the original bytes (a file prepare created is removed again).
                    Cleanup removes that pair only once no other worktree remains and the source has
                    no AGENTS.md of its own; otherwise it keeps the pair and says why. Branches stay.
                    While the pair exists, an untracked AGENTS.md at the source root is hidden from
                    the source's git status.
  cleanup           one-off: remove the linked worktree at DSH_SUPERAGENT_DIR from its source
                    repository. The branch is kept, but uncommitted and untracked files are removed
                    with the worktree. A missing directory is a no-op. Do not configure cleanup as a
                    deployment's prepare mode.

Examples:
  WHEELCHAIR_PREPARE_MODE=worktree wheelchair-agent prepare
  WHEELCHAIR_PREPARE_MODE=cleanup DSH_SUPERAGENT_DIR=/work/t-123 wheelchair-agent prepare
EOF
}

# The script is installed at <DSH_HOME>/.agent-presets/spv/prepare.sh, so its own location names the legacy
# state directory. Do not read $DSH_HOME: the prepare command runs as a child process, and DSH_* names are
# stripped from a child environment, so the variable would always look unset here. $DSH_SUPERAGENT_STATE_DIR
# is honoured when it survives (a test or a manual run); the installed path derives it from the script.
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P) || { printf 'prepare: FAILED at start: cannot resolve the script directory\n' >&2; exit 1; }
STATE_DIR=$(CDPATH= cd -- "$SELF_DIR/../.." 2>/dev/null && pwd -P) || STATE_DIR=$HOME/.dsh
LEGACY_STATE_DIR=${DSH_SUPERAGENT_STATE_DIR:-$STATE_DIR/state/superagent}
LEGACY_LOG=$LEGACY_STATE_DIR/prepare.log

# Our own data root. Absolute only: a relative value would make every path depend on the ticket cwd, so it
# fails loudly even when $SPV_PREPARE_LOG makes the root otherwise unused.
resolve_data_root() {
  if [ -n "${WHEELCHAIR_AGENT_HOME:-}" ]; then
    case $WHEELCHAIR_AGENT_HOME in
      /*) DATA_ROOT=$WHEELCHAIR_AGENT_HOME ;;
      *) printf 'prepare: FAILED at start: WHEELCHAIR_AGENT_HOME must be an absolute path, got %s\n' "$WHEELCHAIR_AGENT_HOME" >&2; exit 1 ;;
    esac
  else
    DATA_ROOT=${HOME:-}/.wheelchair-agent
  fi
}

migration_note() {
  new_log=$DATA_ROOT/logs/migration.log
  mkdir -p "$(dirname "$new_log")" 2>/dev/null || return 0
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$new_log" 2>/dev/null || return 0
}

# Move the old prepare.log to <root>/logs/prepare.log once, under the same lock the Node readers use.
# On any failure keep appending to the old path (the fallback), so no line is ever lost or unreachable.
adopt_legacy_prepare_log() {
  [ -e "$LOG" ] && return 0
  [ -e "$LEGACY_LOG" ] || return 0
  if ! mkdir -p "$DATA_ROOT/logs" 2>/dev/null; then
    LOG=$LEGACY_LOG
    migration_note "failed to move $LEGACY_LOG -> $DATA_ROOT/logs/prepare.log: cannot create $DATA_ROOT/logs; keeping $LEGACY_LOG reachable"
    return 0
  fi
  lock=$DATA_ROOT/.migrate.lock
  held=0
  tries=0
  while [ "$held" -eq 0 ]; do
    if ( set -C; : > "$lock" ) 2>/dev/null; then
      held=1
      break
    fi
    if [ -e "$lock" ]; then
      age=$(( $(date +%s) - $(stat -c %Y "$lock" 2>/dev/null || echo 0) ))
      if [ "$age" -gt 30 ]; then
        # Reap by rename, exactly like the Node side: only one process wins and unlinks.
        if mv "$lock" "$lock.reap.$$" 2>/dev/null; then rm -f "$lock.reap.$$"; fi
        continue
      fi
    fi
    tries=$((tries + 1))
    [ "$tries" -ge 40 ] && break
    sleep 0.05 2>/dev/null || sleep 1
  done
  if [ "$held" -ne 1 ]; then
    LOG=$LEGACY_LOG
    migration_note "failed to move $LEGACY_LOG -> $DATA_ROOT/logs/prepare.log: the migration lock $lock is held; keeping $LEGACY_LOG reachable"
    return 0
  fi
  printf '%s %s\n' "$$" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$lock" 2>/dev/null || true
  if [ -e "$LOG" ]; then
    : # another process already moved it after our first check
  elif mv "$LEGACY_LOG" "$LOG" 2>/dev/null; then
    migration_note "moved $LEGACY_LOG -> $LOG"
  else
    LOG=$LEGACY_LOG
    migration_note "failed to move $LEGACY_LOG -> $DATA_ROOT/logs/prepare.log: mv failed; keeping $LEGACY_LOG reachable"
  fi
  rm -f "$lock"
}

resolve_data_root
if [ -n "${SPV_PREPARE_LOG:-}" ]; then
  LOG=$SPV_PREPARE_LOG
else
  LOG=$DATA_ROOT/logs/prepare.log
  adopt_legacy_prepare_log
fi
log() {
  mkdir -p "$(dirname "$LOG")" 2>/dev/null || return 0
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG" 2>/dev/null || return 0
}

# Turn an ssh GitHub URL into its https form, so the Ticket's origin is the same shape everywhere.
normalize_url() {
  case $1 in
    git@github.com:*) printf 'https://github.com/%s\n' "${1#git@github.com:}" ;;
    ssh://git@github.com/*) printf 'https://github.com/%s\n' "${1#ssh://git@github.com/}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

# Print the project's GitHub remote URL, preferring origin, or nothing when it has none.
#
# Reads the configured URL with `git config`, not `git remote get-url`: the latter applies
# `url.<base>.insteadOf` rewriting, so a GitHub URL can come back as a local path and be missed.
github_remote() {
  for remote in origin $(git -C "$1" remote 2>/dev/null || true); do
    url=$(git -C "$1" config --get "remote.$remote.url" 2>/dev/null || true)
    case $url in *github.com*) normalize_url "$url"; return 0 ;; esac
  done
  return 0
}

# True when $1 is the root of its own git repository, including a linked worktree whose .git is a file.
#
# Deliberately not `git -C "$1" rev-parse --git-dir`: a project directory without its own .git still
# resolves to the enclosing repository (bioagentforge/.git), and treating that as the project's repo
# would clone the whole workspace instead of the project.
has_own_repo() { [ -d "$1/.git" ] || [ -f "$1/.git" ]; }

# Print the exclude file git actually reads for $1. A linked worktree shares the common file: git does
# not read a per-worktree info/exclude, so this resolves to the source repository's .git/info/exclude.
exclude_file() {
  path=$(git -C "$1" rev-parse --path-format=absolute --git-path info/exclude 2>/dev/null || true)
  if [ -n "$path" ]; then printf '%s\n' "$path"; else printf '%s\n' "$1/.git/info/exclude"; fi
}

# The exclude entry hiding an untracked managed AGENTS.md is written as this exact marked pair. A linked
# worktree cannot have its own info/exclude (git only reads the common file), so the pair lives in the
# source repository's exclude; the marker lets cleanup remove only what prepare added.
MANAGED_AGENTS_COMMENT='# wheelchair-agent managed prepare: hides the ticket AGENTS.md'
MANAGED_AGENTS_PADDED_COMMENT="$MANAGED_AGENTS_COMMENT (padded a trailing newline)"
MANAGED_AGENTS_CREATED_COMMENT="$MANAGED_AGENTS_COMMENT (created this file)"
MANAGED_AGENTS_LINE='/AGENTS.md'

# True when $1 contains a marked pair as adjacent lines. The comment variants record whether prepare
# had to add a trailing newline to an existing file, or created the file, so cleanup can undo exactly
# that. A bare /AGENTS.md written by an older prepare is left alone; this only claims marked pairs.
managed_agents_pair() {
  [ -f "$1" ] || return 1
  awk -v comment="$MANAGED_AGENTS_COMMENT" \
      -v padded="$MANAGED_AGENTS_PADDED_COMMENT" \
      -v created="$MANAGED_AGENTS_CREATED_COMMENT" \
      -v line="$MANAGED_AGENTS_LINE" '
    $0 == comment || $0 == padded || $0 == created { expect = 1; next }
    expect { if ($0 == line) found = 1; expect = 0 }
    END { exit(found ? 0 : 1) }
  ' "$1"
}

# Remove every marked pair from $1, preserving all other bytes. The file is rewritten in place so its
# permissions do not change. A padded variant also removes the one newline prepare added before the
# pair, and a created-file variant removes an otherwise empty file prepare created.
remove_managed_agents_pair() {
  file=$1
  tmp=$file.wheelchair-agent.$$
  padded=0
  created=0
  if grep -Fxq -e "$MANAGED_AGENTS_PADDED_COMMENT" "$file"; then padded=1; fi
  if grep -Fxq -e "$MANAGED_AGENTS_CREATED_COMMENT" "$file"; then created=1; fi
  awk -v comment="$MANAGED_AGENTS_COMMENT" \
      -v padded="$MANAGED_AGENTS_PADDED_COMMENT" \
      -v created="$MANAGED_AGENTS_CREATED_COMMENT" \
      -v line="$MANAGED_AGENTS_LINE" '
    skip { if ($0 == line) { skip = 0; next } skip = 0 }
    $0 == comment || $0 == padded || $0 == created { skip = 1; next }
    { print }
  ' "$file" > "$tmp" || { rm -f "$tmp"; return 1; }
  cat "$tmp" > "$file" || { rm -f "$tmp"; return 1; }
  rm -f "$tmp"
  if [ "$padded" = 1 ]; then
    size=$(wc -c < "$file")
    if [ "${size:-0}" -gt 0 ]; then
      trunc=$file.wheelchair-agent.$$.trunc
      dd if="$file" of="$trunc" bs=1 count=$((size - 1)) 2>/dev/null \
        || { rm -f "$trunc"; return 1; }
      cat "$trunc" > "$file" || { rm -f "$trunc"; return 1; }
      rm -f "$trunc"
    fi
  fi
  if [ "$created" = 1 ] && [ ! -s "$file" ]; then
    rm -f "$file" || return 1
  fi
}

# After removing a worktree, remove the marked exclude pair only when it cannot be hiding something the
# user owns: no other worktree of this source remains, the source does not track AGENTS.md, and the
# source has no AGENTS.md of its own. Otherwise keep it and say why.
cleanup_managed_agents_pair() {
  src=$1
  exclude=$(exclude_file "$src") || return 0
  managed_agents_pair "$exclude" || return 0
  remaining=$(git -C "$src" worktree list --porcelain 2>/dev/null | grep -c '^worktree ' || true)
  if [ "${remaining:-0}" -gt 1 ]; then
    step "kept the managed AGENTS.md exclude entry in $exclude: the source still has other worktrees"
    return 0
  fi
  if git -C "$src" ls-files --error-unmatch AGENTS.md >/dev/null 2>&1; then
    step "kept the managed AGENTS.md exclude entry in $exclude: the source tracks AGENTS.md"
    return 0
  fi
  if [ -e "$src/AGENTS.md" ] || [ -L "$src/AGENTS.md" ]; then
    step "kept the managed AGENTS.md exclude entry in $exclude: the source has its own AGENTS.md"
    return 0
  fi
  remove_managed_agents_pair "$exclude" || die "cannot update $exclude"
  step "removed the managed AGENTS.md exclude entry from $exclude"
}

# True when $2 is registered, by exact path, as a worktree of the git repository at $1.
#
# `git worktree list --porcelain` is the only stable interface here: the admin directories under
# .git/worktrees are private. The paths in the listing are absolute, so callers normalize first.
worktree_registered() {
  git -C "$1" worktree list --porcelain 2>/dev/null | grep -Fxq -e "worktree $2"
}

# Test-only latch: a sandbox test can hold a prepare at a chosen point by naming a file it creates
# when it wants the run to continue. Inert unless a file is named; bounded so a broken test cannot
# hang a prepare forever. Never documented as user-facing behavior.
test_hold() {
  wt_hold_file=${1:-}
  [ -n "$wt_hold_file" ] || return 0
  wt_hold=0
  while [ ! -e "$wt_hold_file" ] && [ "$wt_hold" -lt 50 ]; do
    sleep 0.1
    wt_hold=$((wt_hold + 1))
  done
}

# Count the registered worktrees of $1 whose real path is $2. `git worktree list` can print a path
# whose parent is a symlink without resolving it, so comparing the strings alone would miss a duplicate
# registration written under another spelling. A registration whose path no longer exists cannot be
# resolved and is not counted here; a successful `worktree add` always produces one that exists.
worktree_registration_count() {
  wt_count_src=$1
  wt_count_want=$2
  wt_count_target=$(CDPATH= cd -- "$wt_count_want" 2>/dev/null && pwd -P) || wt_count_target=$wt_count_want
  wt_count=0
  wt_count_list=$(git -C "$wt_count_src" worktree list --porcelain 2>/dev/null) || wt_count_list=
  while IFS= read -r wt_count_line; do
    case $wt_count_line in
      'worktree '*) ;;
      *) continue ;;
    esac
    wt_count_path=${wt_count_line#worktree }
    wt_count_real=$(CDPATH= cd -- "$wt_count_path" 2>/dev/null && pwd -P) || continue
    if [ "$wt_count_real" = "$wt_count_target" ]; then
      wt_count=$((wt_count + 1))
    fi
  done <<EOF
$wt_count_list
EOF
  printf '%s\n' "$wt_count"
}

# Mark the registration this run just created, so a duplicate-registration cleanup never has to trust
# the path's `.git` file: another add can rewrite that file after this run's add. The token lives in
# the admin directory git created, leaves with that directory, and is inert to git.
mark_own_worktree() {
  wt_mark_src=$1
  wt_mark_dir=$2
  wt_mark_token=$3
  wt_mark_admin=$(git -C "$wt_mark_dir" rev-parse --path-format=absolute --git-dir 2>/dev/null) || return 1
  wt_mark_common=$(git -C "$wt_mark_src" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  case $wt_mark_admin in
    "$wt_mark_common"/worktrees/*) ;;
    *) return 1 ;;
  esac
  [ -d "$wt_mark_admin" ] || return 1
  [ "$(cat "$wt_mark_admin/gitdir" 2>/dev/null)" = "$wt_mark_dir/.git" ] || return 1
  printf '%s\n' "$wt_mark_token" > "$wt_mark_admin/wheelchair-agent-owner" || return 1
}

# Remove only this run's registration for $2, leaving another run's registration and files alone.
# `git worktree remove` cannot do that when two registrations share one path: it validates the path's
# `.git` file, so it would either remove the registration last written there (deleting the shared
# directory) or fail. The token written by mark_own_worktree names this run's registration; point the
# path back at the remaining registration, then delete only this run's admin directory.
remove_own_worktree_registration() {
  wt_own_src=$1
  wt_own_dir=$2
  wt_own_token=$3
  wt_own_common=$(git -C "$wt_own_src" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  wt_own_admin=
  for wt_own_other in "$wt_own_common"/worktrees/*; do
    [ -d "$wt_own_other" ] || continue
    [ "$(cat "$wt_own_other/wheelchair-agent-owner" 2>/dev/null)" = "$wt_own_token" ] || continue
    # Two admins claiming one token is ambiguous; touching either could destroy another run's work.
    [ -n "$wt_own_admin" ] && return 1
    wt_own_admin=$wt_own_other
  done
  [ -n "$wt_own_admin" ] || return 1
  [ "$(cat "$wt_own_admin/gitdir" 2>/dev/null)" = "$wt_own_dir/.git" ] || return 1
  wt_own_winner=
  for wt_own_other in "$wt_own_common"/worktrees/*; do
    [ -d "$wt_own_other" ] || continue
    [ "$wt_own_other" = "$wt_own_admin" ] && continue
    [ "$(cat "$wt_own_other/gitdir" 2>/dev/null)" = "$wt_own_dir/.git" ] || continue
    [ -n "$wt_own_winner" ] && return 1
    wt_own_winner=$wt_own_other
  done
  [ -n "$wt_own_winner" ] || return 1
  wt_own_current=$(cat "$wt_own_dir/.git" 2>/dev/null) || return 1
  case $wt_own_current in
    "gitdir: $wt_own_admin"|"gitdir: $wt_own_winner") ;;
    *) return 1 ;;
  esac
  if [ "$wt_own_current" = "gitdir: $wt_own_admin" ]; then
    printf 'gitdir: %s\n' "$wt_own_winner" > "$wt_own_dir/.git" || return 1
  fi
  rm -rf "$wt_own_admin" || return 1
}

# Remove this run's ownership token from its admin directory after the registration is settled.
unmark_own_worktree() {
  wt_unmark_dir=$1
  wt_unmark_admin=$(git -C "$wt_unmark_dir" rev-parse --path-format=absolute --git-dir 2>/dev/null) || return 0
  rm -f "$wt_unmark_admin/wheelchair-agent-owner" 2>/dev/null || true
}

# Print the repository owning the linked worktree at $1; fail when $1 is not a linked worktree.
#
# A linked worktree's git-dir differs from its common dir. The first `worktree list` entry then names
# the main worktree (or its separate git directory), which is the repository to remove the worktree
# from. This is also the check that refuses to create a worktree from another worktree.
worktree_source() {
  wt_gitdir=$(git -C "$1" rev-parse --path-format=absolute --git-dir 2>/dev/null) || return 1
  wt_common=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  [ "$wt_gitdir" != "$wt_common" ] || return 1
  # The first listing entry is the repository's main worktree (its git directory when the repository
  # uses --separate-git-dir). `dirname` of the common directory would be wrong in that last case.
  wt_main=$(git -C "$1" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')
  [ -n "$wt_main" ] || return 1
  [ "$wt_main" != "$1" ] || return 1
  printf '%s\n' "$wt_main"
}

# ------------------------------------------------------------------ arguments

STEP=arguments
while [ $# -gt 0 ]; do
  case $1 in
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument '$1' (try --help)" ;;
  esac
  shift
done
MODE=${WHEELCHAIR_PREPARE_MODE:-clone}
case $MODE in
  ''|clone) MODE=clone ;;
  worktree|cleanup) ;;
  *) die "WHEELCHAIR_PREPARE_MODE must be 'clone', 'worktree' or 'cleanup', got '$MODE'" ;;
esac
DIR=${DSH_SUPERAGENT_DIR:-}
[ -n "$DIR" ] || die 'DSH_SUPERAGENT_DIR is empty: the executor did not name the Ticket directory'
# Tolerate trailing slashes, which spv_dispatch already strips but a hand-written path may not.
while [ "${DIR%/}" != "$DIR" ] && [ "$DIR" != / ]; do DIR=${DIR%/}; done

# A one-off cleanup, before project resolution: it needs only the Ticket directory. It removes exactly
# the registered path and never runs `git worktree prune`, which is repository-wide and can drop
# another ticket's live worktree metadata. The branch is left in place: the worker's commits are the
# deliverable, and removing a branch is a separate decision.
if [ "$MODE" = cleanup ]; then
  STEP=cleanup
  if [ ! -e "$DIR" ] && [ ! -L "$DIR" ]; then
    step "no worktree at $DIR; nothing to clean up"
    exit 0
  fi
  [ -d "$DIR" ] || die "the Ticket directory is not a directory: $DIR"
  DIR=$(CDPATH= cd -- "$DIR" 2>/dev/null && pwd -P) || die "cannot resolve the Ticket directory $DIR"
  SOURCE=$(worktree_source "$DIR") || die "the Ticket directory is not a linked git worktree: $DIR"
  [ -d "$SOURCE" ] || die "the source repository named by $DIR does not exist: $SOURCE"
  LIST=$(git -C "$SOURCE" worktree list --porcelain 2>/dev/null) || die "cannot list the worktrees of $SOURCE"
  printf '%s\n' "$LIST" | grep -Fxq -e "worktree $DIR" \
    || die "$DIR is not registered with $SOURCE; refusing to remove it"
  if dry_run; then
    step "dry run: would remove the worktree $DIR from $SOURCE"
  else
    git -C "$SOURCE" worktree remove --force "$DIR" || die "git -C $SOURCE worktree remove --force $DIR failed"
    step "removed the worktree $DIR from $SOURCE"
    log "removed worktree $DIR from $SOURCE"
    cleanup_managed_agents_pair "$SOURCE"
  fi
  exit 0
fi
ROOT=${SPV_PROJECTS_ROOT:-$HOME/bioagentforge}
PROJECT=${DSH_SUPERAGENT_SPV_PROJECT:-}
if [ -z "$PROJECT" ] && [ -f "$ROOT/.superagent-project" ]; then
  # The fallback the panel's previous prepare command used, for Tickets that did not come from the spv queue.
  PROJECT=$(tr -d '\r\n' < "$ROOT/.superagent-project")
fi
[ -n "$PROJECT" ] || die "no project for this Ticket: DSH_SUPERAGENT_SPV_PROJECT is empty and $ROOT/.superagent-project does not name one"
# Tolerate a trailing slash, which spv_dispatch already strips but a hand-written fallback file may not.
while [ "${PROJECT%/}" != "$PROJECT" ]; do PROJECT=${PROJECT%/}; done
case $PROJECT in
  tools/*) KIND=tools; NAME=${PROJECT#tools/} ;;
  research/*) KIND=research; NAME=${PROJECT#research/} ;;
  *) die "the project must be tools/<name> or research/<name>, got '$PROJECT'" ;;
esac
case $NAME in
  ''|.|..|*/*) die "the project name '$NAME' is not a single directory name" ;;
esac
if [ "$MODE" = worktree ] && [ "$KIND" != research ]; then
  die "worktree mode is for research/* projects only; a tools/* project needs its own clone and GitHub remote"
fi
SRC=$ROOT/$PROJECT
[ -d "$SRC" ] || die "the project directory does not exist: $SRC"
TEMPLATES=${SPV_PREPARE_TEMPLATES:-$SELF_DIR/agentsmd-examples}

# ------------------------------------------------- tools: a project needs a repo

# A tools project without .git cannot be cloned, cannot be pushed and cannot carry a PR. The operator's
# instruction is to configure it automatically rather than fail, so initialise it and commit what is there.
if [ "$KIND" = tools ] && ! has_own_repo "$SRC"; then
  STEP=git-init
  if dry_run; then
    step "dry run: would git init $SRC and commit its files"
  else
    step "the project has no .git; initialising one at $SRC"
    git -C "$SRC" init --quiet -b main || die "git init $SRC failed"
    if ! git -C "$SRC" rev-parse --verify HEAD >/dev/null 2>&1; then
      command -v gh >/dev/null 2>&1 || die 'gh is not on PATH, so the initial commit cannot be attributed to the agent account'
      OWNER=$(gh api user --jq .login 2>/dev/null) || die 'cannot read the GitHub account (gh api user); gh must be authenticated'
      ID=$(gh api user --jq .id 2>/dev/null) || die 'cannot read the GitHub account id (gh api user)'
      if [ -n "$(git -C "$SRC" status --porcelain 2>/dev/null || true)" ]; then
        git -C "$SRC" add -A || die "git add -A in $SRC failed"
        git -C "$SRC" -c user.name="$OWNER" -c "user.email=$ID+$OWNER@users.noreply.github.com" \
          commit --quiet -m 'chore: initial commit (created by the ticket prepare command)' \
          || die "the initial commit in $SRC failed"
        step "committed the project's files as $OWNER"
        log "initialised $SRC and committed its files as $OWNER"
      else
        step "the project is empty, so there is nothing to commit"
      fi
    fi
  fi
fi

# ---------------------------------------------------------------------- clone

STEP=clone
if [ "$MODE" = worktree ]; then
  # A linked worktree shares the source repository's object store and refs. It is for local-only
  # research projects, where the worker never pushes; tools projects need an independent clone whose
  # origin is the private GitHub repository, which is a different lifecycle.
  #
  # Refuse everything ambiguous instead of silently falling back to a clone: a stale directory, an
  # already-registered path, a source that is itself a linked worktree, or a source without a commit.
  if [ -e "$DIR" ] || [ -L "$DIR" ]; then
    die "the Ticket directory already exists; worktree mode will not reuse or replace it: $DIR"
  fi
  SRC_ABS=$(CDPATH= cd -- "$SRC" 2>/dev/null && pwd -P) || die "cannot resolve the project directory $SRC"
  # `git -C` walks up to the enclosing repository: a project directory without its own .git would
  # otherwise become a worktree of the SPV root repository. Bare repositories are their own root and
  # are still valid sources for `git worktree add`.
  if ! has_own_repo "$SRC" && [ "$(git -C "$SRC" rev-parse --is-bare-repository 2>/dev/null || true)" != true ]; then
    die "worktree mode needs a git repository at $SRC (the project directory must be its own repository, not a subdirectory of one)"
  fi
  SRC_GITDIR=$(git -C "$SRC" rev-parse --path-format=absolute --git-dir 2>/dev/null) \
    || die "worktree mode needs a git repository at $SRC"
  SRC_COMMON=$(git -C "$SRC" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) \
    || die "worktree mode needs a git repository at $SRC"
  [ "$SRC_GITDIR" = "$SRC_COMMON" ] \
    || die "the project is already a linked worktree; run prepare from its main repository: $SRC"
  BASE=$(git -C "$SRC" rev-parse --verify 'HEAD^{commit}' 2>/dev/null) \
    || die "the project has no commit to start the worktree from: $SRC"
  case $DIR in
    /) die "refusing to use / as the Ticket directory" ;;
  esac
  DIR_BASE=$(basename "$DIR")
  case $DIR_BASE in
    .|..) die "the Ticket directory must name a directory, not '$DIR_BASE': $DIR" ;;
  esac
  DIR_PARENT=$(dirname "$DIR")
  mkdir -p "$DIR_PARENT" || die "cannot create $DIR_PARENT"
  # Absolute and symlink-resolved, because `git worktree list` records an absolute path and the
  # cleanup mode compares against it exactly.
  DIR_PARENT=$(CDPATH= cd -- "$DIR_PARENT" 2>/dev/null && pwd -P) || die "cannot resolve $DIR_PARENT"
  DIR=$DIR_PARENT/$DIR_BASE
  case $DIR in
    "$SRC_ABS"|"$SRC_ABS"/*) die "the Ticket directory must be outside the source repository: $DIR" ;;
  esac
  if worktree_registered "$SRC" "$DIR"; then
    die "the path is already registered as a worktree of $SRC: $DIR (remove it with: git -C $SRC worktree remove --force $DIR)"
  fi

  # Claim the target with an atomic `mkdir` before adding the worktree. Git accepts an existing empty
  # directory, so this reservation is what makes the path ours: a concurrent prepare for the same
  # target loses at `mkdir` and can never mistake the winner's worktree for its own half-built one.
  if ! mkdir "$DIR" 2>/dev/null; then
    die "the Ticket directory could not be created (it already exists or is not writable): $DIR"
  fi
  DIR_RESERVED=1

  # Test-only latch after the reservation and before any registration, so the sandbox test can fire
  # two prepares for one target and observe the interleaving deterministically.
  test_hold "${WHEELCHAIR_PREPARE_TEST_HOLD_AFTER_RESERVE:-}"

  # Roll back only this path on any later failure. `git worktree remove --force` deletes the admin
  # directory for this worktree; a repository-wide `git worktree prune` would also drop another
  # ticket's registration and is therefore never used. If a signal lands during `worktree add`, the
  # reservation may already have a registration, so clean that exact path too. The branch is deleted
  # only when this run created it; an existing branch is the retry-attach case and is kept.
  WORKTREE_CREATED=0
  BRANCH_CREATED=0
  worktree_rollback() {
    if [ "$WORKTREE_CREATED" = 1 ]; then
      step "rolling back the worktree $DIR"
      git -C "$SRC" worktree remove --force "$DIR" >/dev/null 2>&1 || true
    elif [ "$DIR_RESERVED" = 1 ]; then
      if worktree_registered "$SRC" "$DIR"; then
        git -C "$SRC" worktree remove --force "$DIR" >/dev/null 2>&1 || true
      fi
      rm -rf "$DIR" 2>/dev/null || true
    fi
    if [ "$BRANCH_CREATED" = 1 ] && [ -n "${WT_BRANCH:-}" ]; then
      git -C "$SRC" branch -D "$WT_BRANCH" >/dev/null 2>&1 || true
    fi
    WORKTREE_CREATED=0
    DIR_RESERVED=0
    BRANCH_CREATED=0
  }
  trap 'worktree_rollback' EXIT
  trap 'exit 1' HUP INT TERM
  WT_OWN_TOKEN="wheelchair-agent-$$-$(date +%s)"

  # `git worktree add` on a path another prepare reserved and then released is not ours: `--force`
  # writes the registration even when the path is already a registered worktree, so a prepare that
  # regained a released path can land here twice and both runs would report success. Only this run's
  # reservation can legitimately reach the add, so a pre-existing registration is a loser. It must not
  # remove anything: the registration and the files under it belong to the winner.
  if worktree_registered "$SRC" "$DIR"; then
    DIR_RESERVED=0
    die "the path became a registered worktree of $SRC before this prepare added it: $DIR"
  fi
  if ! git -C "$SRC" worktree add --detach --quiet "$DIR" "$BASE"; then
    # The reservation above showed this path was ours, so any registration or files here are this
    # run's partial state. Remove that exact registration and directory, without pruning anything.
    if worktree_registered "$SRC" "$DIR"; then
      git -C "$SRC" worktree remove --force "$DIR" >/dev/null 2>&1 || true
    fi
    rm -rf "$DIR" 2>/dev/null || true
    DIR_RESERVED=0
    die "git -C $SRC worktree add --detach $DIR $BASE failed"
  fi
  WORKTREE_CREATED=1
  DIR_RESERVED=0

  mark_own_worktree "$SRC" "$DIR" "$WT_OWN_TOKEN" || true
  # Test-only latch after a successful add and before the registration count, so the sandbox test can
  # plant a second registration for the same path and exercise the duplicate-registration guard.
  test_hold "${WHEELCHAIR_PREPARE_TEST_HOLD_AFTER_ADD:-}"

  # `worktree add` can race with another process that also reached the add (for example after this
  # run's reservation was released by a crash): both may write a registration for the same path and
  # both report success. The listing is the authority, not the exit status. Exactly one registration is
  # this run's successful add; more means this run lost, and zero means the add lied. Paths in the
  # listing may be unresolved, so count by real path.
  WT_COUNT=$(worktree_registration_count "$SRC" "$DIR")
  if [ "$WT_COUNT" -eq 0 ]; then
    if worktree_registered "$SRC" "$DIR"; then
      git -C "$SRC" worktree remove --force "$DIR" >/dev/null 2>&1 || true
    fi
    rm -rf "$DIR" 2>/dev/null || true
    WORKTREE_CREATED=0
    die "git -C $SRC worktree add --detach $DIR $BASE reported success but registered no worktree at $DIR"
  fi
  if [ "$WT_COUNT" -gt 1 ]; then
    if remove_own_worktree_registration "$SRC" "$DIR" "$WT_OWN_TOKEN"; then
      WT_REMAINING=$(worktree_registration_count "$SRC" "$DIR")
      WORKTREE_CREATED=0
      die "this prepare created a worktree registration, but the path now has $WT_REMAINING registrations: $DIR (saw $WT_COUNT; removed only this run's registration and left the winner alone)"
    fi
    WORKTREE_CREATED=0
    die "this prepare created a worktree registration, but the path now has $WT_COUNT registrations: $DIR; this run could not remove its own registration without risking the other owner, so nothing was removed"
  fi
  unmark_own_worktree "$DIR"

  step "created the linked worktree $DIR from $SRC at $BASE"
  log "created worktree $DIR from $SRC at $BASE"

  # Detached `worktree add` leaves the source repository's checked-out branch untouched; the worker's
  # branch is created here, inside the worktree. An existing branch is reused so a retried prepare
  # does not fail, but a branch checked out in another worktree is a hard error from git.
  SHORT=${DSH_SUPERAGENT_NAME:-$(basename "$DIR")}
  WT_BRANCH=agent/$SHORT
  git check-ref-format --branch "$WT_BRANCH" >/dev/null 2>&1 \
    || die "the ticket branch name '$WT_BRANCH' is not a valid git branch name"
  if git -C "$DIR" show-ref --verify --quiet "refs/heads/$WT_BRANCH"; then
    git -C "$DIR" checkout --quiet "$WT_BRANCH" \
      || die "cannot check out the existing branch $WT_BRANCH in $DIR"
    step "attached the worktree to its existing branch $WT_BRANCH"
  else
    git -C "$DIR" checkout --quiet -b "$WT_BRANCH" \
      || die "cannot create the branch $WT_BRANCH in $DIR"
    BRANCH_CREATED=1
    step "created the branch $WT_BRANCH in the worktree (the project's branch is unchanged)"
    log "created branch $WT_BRANCH in $DIR"
  fi
elif has_own_repo "$DIR"; then
  step "the Ticket directory already holds a git checkout; not cloning again"
elif [ -d "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null || true)" ]; then
  step "the Ticket directory already exists and is not empty; not cloning again"
else
  mkdir -p "$(dirname "$DIR")" || die "cannot create $(dirname "$DIR")"
  if has_own_repo "$SRC"; then
    git clone --quiet --no-hardlinks "$SRC" "$DIR" || die "git clone $SRC $DIR failed"
    step "cloned $SRC"
  else
    mkdir -p "$DIR"
    if command -v rsync >/dev/null 2>&1; then
      rsync -a --exclude .git "$SRC"/ "$DIR"/ || die "rsync $SRC/ $DIR/ failed"
    else
      # rsync is not installed everywhere; cp -a is enough because the project has no .git to exclude.
      (cd "$SRC" && cp -a . "$DIR"/) || die "cp -a $SRC/. $DIR/ failed"
    fi
    step "copied $SRC (the project has no .git)"
  fi
fi

# The spool payload promises an absolute workspace; normalize once the directory exists so a relative
# DSH_SUPERAGENT_DIR (manual runs, the prepare test) does not leak a relative path into the spool.
case $DIR in
  /*) ;;
  *) DIR=$(CDPATH= cd -- "$DIR" 2>/dev/null && pwd -P) || die "cannot resolve the Ticket directory $DIR to an absolute path" ;;
esac

# ------------------------------------------------------------------ AGENTS.md

STEP=agentsmd
case $KIND in
  tools) TEMPLATE=$TEMPLATES/proj-dev-agentsmd.md ;;
  research) TEMPLATE=$TEMPLATES/research-task-agentsmd.md ;;
esac
[ -f "$TEMPLATE" ] || die "the $KIND template is not installed at $TEMPLATE; run install.sh"
TARGET=$DIR/AGENTS.md
if [ -f "$TARGET" ] && cmp -s "$TEMPLATE" "$TARGET"; then
  step "the Ticket's AGENTS.md already matches $TEMPLATE"
else
  if [ -f "$TARGET" ]; then
    step "overwrote the Ticket's stale AGENTS.md with $TEMPLATE"
    log "overwrote $TARGET with $TEMPLATE"
  else
    step "installed the Ticket's AGENTS.md from $TEMPLATE"
    log "installed $TARGET from $TEMPLATE"
  fi
  cp "$TEMPLATE" "$TARGET" || die "cannot write $TARGET"
  # The managed file is ticket scaffolding, not project content: keep it out of `git status` and out of a
  # worker's `git add -A` / `git commit -a`, so it never becomes an accidental part of a PR. It stays
  # readable, which is the point of installing it.
  #
  # An untracked AGENTS.md is hidden with the repository's own exclude file. A tracked one needs
  # skip-worktree, because an exclude entry does not apply to tracked files. The cost is that a later
  # rebase or merge whose upstream changed AGENTS.md stops with "local changes would be overwritten";
  # that is loud and recoverable, unlike a managed file silently landing in a PR.
  if has_own_repo "$DIR"; then
    if git -C "$DIR" ls-files --error-unmatch AGENTS.md >/dev/null 2>&1; then
      git -C "$DIR" update-index --skip-worktree AGENTS.md \
        || die "cannot mark the tracked AGENTS.md as skip-worktree in $DIR"
      step "AGENTS.md is tracked by the project; the managed copy is hidden from git (skip-worktree)"
    else
      EXCLUDE=$(exclude_file "$DIR")
      mkdir -p "$(dirname "$EXCLUDE")" 2>/dev/null || true
      if ! managed_agents_pair "$EXCLUDE"; then
        # The marker records whether the write changed the file's shape, so cleanup can undo exactly
        # that. A file with no final newline would otherwise glue our comment onto the user's last
        # pattern, changing that pattern and making the pair unrecognizable.
        write_comment=$MANAGED_AGENTS_COMMENT
        if [ ! -e "$EXCLUDE" ] && [ ! -L "$EXCLUDE" ]; then
          : > "$EXCLUDE" || die "cannot create $EXCLUDE"
          write_comment=$MANAGED_AGENTS_CREATED_COMMENT
        elif [ -s "$EXCLUDE" ] && [ "$(tail -c 1 "$EXCLUDE" | wc -l)" -eq 0 ]; then
          printf '\n' >> "$EXCLUDE" || die "cannot add a trailing newline to $EXCLUDE"
          write_comment=$MANAGED_AGENTS_PADDED_COMMENT
        fi
        printf '%s\n%s\n' "$write_comment" "$MANAGED_AGENTS_LINE" >> "$EXCLUDE" \
          || die "cannot write $EXCLUDE"
        step "hid the untracked AGENTS.md with a marked entry in $EXCLUDE"
      fi
    fi
  fi
fi

# ------------------------------------------------------- tools: GitHub remote

if [ "$KIND" = tools ]; then
  STEP=remote
  URL=$(github_remote "$SRC")
  if [ -z "$URL" ]; then
    STEP=remote-create
    command -v gh >/dev/null 2>&1 || die 'gh is not on PATH, so a private GitHub repository cannot be created'
    OWNER=$(gh api user --jq .login 2>/dev/null) || die 'cannot read the GitHub account (gh api user); gh must be authenticated'
    REPO=$OWNER/$NAME
    URL=https://github.com/$REPO.git
    BRANCH=$(git -C "$SRC" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
    HAS_COMMITS=0
    git -C "$SRC" rev-parse --verify HEAD >/dev/null 2>&1 && HAS_COMMITS=1
    # A detached HEAD still has commits worth pushing; the new repository has no branch to conflict with.
    if [ "$HAS_COMMITS" = 1 ] && [ -z "$BRANCH" ]; then BRANCH=main; fi
    if gh repo view "$REPO" --json name >/dev/null 2>&1; then
      # A previous run may have created the repository and failed before adding the remote. Adopt it only
      # when it is ours, private and still empty; anything else is a collision the operator must resolve.
      VISIBILITY=$(gh repo view "$REPO" --json visibility --jq .visibility 2>/dev/null) || die "cannot read the visibility of $REPO"
      REPO_OWNER=$(gh repo view "$REPO" --json owner --jq .owner.login 2>/dev/null) || die "cannot read the owner of $REPO"
      BRANCHES=$(gh api "repos/$REPO/branches" --jq 'length' 2>/dev/null) || die "cannot list the branches of $REPO"
      [ "$VISIBILITY" = PRIVATE ] || die "$REPO already exists and is $VISIBILITY; refusing to use it (constraint 1: only private repositories)"
      [ "$REPO_OWNER" = "$OWNER" ] || die "$REPO already exists under $REPO_OWNER, not $OWNER; refusing to adopt it"
      [ "$BRANCHES" = 0 ] || die "$REPO already exists and holds $BRANCHES branch(es), but the project has no GitHub remote; refusing to adopt a repository that may belong to something else. Point the project at it by hand: git -C $SRC remote add origin $URL"
      step "adopting the existing empty PRIVATE repository $REPO (owner $REPO_OWNER, visibility $VISIBILITY)"
      log "adopted existing empty PRIVATE repository $REPO (owner $REPO_OWNER) for $SRC"
    elif dry_run; then
      step "dry run: would create the PRIVATE repository $REPO (owner $OWNER)"
      log "dry run: would create $REPO (owner $OWNER) for $SRC"
    else
      gh repo create "$REPO" --private >/dev/null 2>&1 || die "gh repo create $REPO --private failed"
      step "created the PRIVATE repository $REPO (owner $OWNER, visibility private)"
      log "created PRIVATE repository $REPO (owner $OWNER) for $SRC"
    fi
    if dry_run; then
      step "dry run: would add the remote and push ${BRANCH:-<no branch>} to $REPO"
    else
      if git -C "$SRC" remote get-url origin >/dev/null 2>&1; then REMOTE=github; else REMOTE=origin; fi
      git -C "$SRC" remote add "$REMOTE" "$URL" || die "cannot add the remote $REMOTE to $SRC"
      if [ "$HAS_COMMITS" = 1 ] && [ -n "$BRANCH" ]; then
        # A freshly created repository can take a moment to accept a push, so retry briefly before failing.
        attempt=1
        until git -C "$SRC" push --quiet "$REMOTE" "HEAD:refs/heads/$BRANCH"; do
          [ "$attempt" -lt 3 ] || die "git push to $REPO failed after $attempt attempts"
          attempt=$((attempt + 1))
          sleep 2
        done
        step "pushed $BRANCH to $REPO"
        log "pushed $BRANCH to $REPO"
      else
        step "the project has no commit to push, so the repository stays empty until the first one"
      fi
    fi
  else
    step "the project already has a GitHub remote: $URL"
    # Constraint 1 forbids creating a public repository; it does not forbid using one the project already
    # has. Say so loudly anyway, because a worker pushing there publishes the work. Best effort: a failed
    # lookup must not fail the Ticket.
    if command -v gh >/dev/null 2>&1; then
      SLUG=$(printf '%s\n' "$URL" | sed -e 's|^https://github.com/||' -e 's|\.git$||')
      case $SLUG in
        */*)
          VIS=$(gh repo view "$SLUG" --json visibility --jq .visibility 2>/dev/null || true)
          if [ "$VIS" = PUBLIC ]; then
            step "WARNING: $SLUG is PUBLIC; work pushed from this Ticket becomes public (constraint 1 forbids creating a public repository, not using an existing one)"
            log "WARNING: $SLUG is PUBLIC; the Ticket's origin points at it"
          fi ;;
      esac
    fi
  fi
  STEP=remote-clone
  if dry_run; then
    step "dry run: would point the Ticket's origin at $URL"
    log "dry run: would point $DIR origin at $URL"
  else
    has_own_repo "$DIR" || die "the Ticket directory has no git checkout, so its origin cannot point at $URL"
    if git -C "$DIR" remote get-url origin >/dev/null 2>&1; then
      git -C "$DIR" remote set-url origin "$URL" || die "cannot point the Ticket's origin at $URL"
    else
      git -C "$DIR" remote add origin "$URL" || die "cannot add the origin $URL to the Ticket"
    fi
    # Read the configured value, not `remote get-url`: git rewrites URLs through `url.<base>.insteadOf`,
    # so the resolved value can differ from what is configured. What must hold is that origin is the
    # GitHub URL and no longer the local project path.
    ACTUAL=$(git -C "$DIR" config --get remote.origin.url 2>/dev/null || true)
    [ "$ACTUAL" = "$URL" ] || die "the Ticket's origin is '$ACTUAL', expected '$URL'"
    step "the Ticket's origin now points at $URL"
    log "Ticket $DIR origin -> $URL"
  fi
fi

# --- hook spool: ticket.started ---------------------------------------------------------------
#
# The service-side hook runner is the only executor (see ARCHITECTURE/hooks/runtime.md). prepare never runs a hook
# inline: it writes one atomic JSON file under <data root>/records/hook-events/ and exits, so a slow
# or failing script can never delay or fail a Ticket. Pure POSIX sh: no node, no python.
json_escape() {
  # Fold every line into one pattern space FIRST, then escape: escaping only the first line before the
  # fold would leave quotes/backslashes on later lines unescaped. Other control characters are
  # pathological (upstream ticket names are slugged); the runner quarantines any invalid spool file.
  printf '%s' "$1" | sed -e ':a' -e '$!{N;ba}' \
    -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\r/\\r/g' -e 's/\t/\\t/g' -e 's/\n/\\n/g' || true
}

spool_ticket_started() {
  [ -n "${DATA_ROOT:-}" ] || return 1
  dir=$DATA_ROOT/records/hook-events
  mkdir -p "$dir" 2>/dev/null || return 1
  ticket=${DSH_SUPERAGENT_TICKET:-}
  if [ -z "$ticket" ]; then
    ticket=$(basename "$DIR" 2>/dev/null || echo ticket)
  fi
  name=${DSH_SUPERAGENT_NAME:-}
  project=${DSH_SUPERAGENT_SPV_PROJECT:-$PROJECT}
  at=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null) || return 1
  event_id="$ticket:$at:$$"
  payload="{\"version\":1,\"event\":\"ticket.started\",\"eventId\":\"$(json_escape "$event_id")\",\"at\":\"$(json_escape "$at")\",\"payload\":{\"ticketId\":\"$(json_escape "$ticket")\""
  if [ -n "$name" ]; then
    payload="$payload,\"name\":\"$(json_escape "$name")\""
  fi
  payload="$payload,\"project\":\"$(json_escape "$project")\",\"workspace\":\"$(json_escape "$DIR")\",\"at\":\"$(json_escape "$at")\"}}"
  safe=$(printf '%s' "$event_id" | tr -c 'A-Za-z0-9._-' '_' 2>/dev/null) || safe=
  [ -n "$safe" ] || safe=occurrence
  tmp="$dir/.tmp-$$-$(date +%s 2>/dev/null || echo 0)"
  if ! printf '%s\n' "$payload" > "$tmp" 2>/dev/null; then
    rm -f "$tmp" 2>/dev/null || true
    return 1
  fi
  chmod 644 "$tmp" 2>/dev/null || true
  if ! mv "$tmp" "$dir/ticket.started-$safe.json" 2>/dev/null; then
    rm -f "$tmp" 2>/dev/null || true
    return 1
  fi
  return 0
}

STEP=hook-spool
if ! dry_run; then
  if ! spool_ticket_started; then
    step "warning: could not write the ticket.started hook spool; the Ticket continues (that hook will not run for this launch)"
  fi
fi
if [ "$MODE" = worktree ]; then
  # The Ticket is ready; from here nothing may roll back the worktree.
  WORKTREE_CREATED=0
  DIR_RESERVED=0
  BRANCH_CREATED=0
  trap - EXIT HUP INT TERM
fi
STEP=done
step "ready: $PROJECT -> $DIR"
