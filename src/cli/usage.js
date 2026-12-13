const USAGE = `usage: wheelchair-agent <command> [options]

The single entry point for the SPV session and the superagent service.

commands:
  spv [dsh-tui args...]
                               start the global SPV session (terminal or browser per settings
                               spv.surface); it starts no backend, deployments start on dispatch
  prepare                      the panel's prepare command: clone the project and give tools/<name>
                               a private GitHub remote (it does not touch AGENTS.md)
  service <start|stop|restart|status|open|detach> [--all]
                               start, stop, restart or inspect a deployment's instance; without --all
                               the deployment is the project checkout this command runs in, --all does
                               every registered deployment and also starts/stops the standalone panel
                               and the SPV browser host when spv.surface is "web"; "service open"
                               opens only the panel; "service detach" moves a running instance into a
                               transient user unit (systemd-run --user) so it no longer dies with this
                               session, and remembers that choice for later starts ("--off" forgets it,
                               "--dry-run" prints the plan)
  subspv [start|stop|status] [--project <p>] [--port <n>] [--foreground]
                               run the subspv host of one project (one long-lived session); not a
                               deployment, never touched by "service --all"
  panel [start|stop|status|sync] [--port <n>] [--foreground]
                               run the standalone panel (127.0.0.1, default 3080): an instance of
                               the shared "wca" dsh profile plus an overlay that switches off every
                               deployment-only row, so it serves the inbox/settings/hooks/projects
                               routes without an orchestrator or a Source
  profiles [sync|check]        align the "wca", "wca-spv-tui", "wca-spv-web" and "wca-subspv"
                               profiles, the deployment registry and the overlays with the install
                               templates; "panel sync" is an alias
  jobctl <submit|status|log|verify|cancel>
                               hand a long job to systemd so it outlives the worker's turn
  dispatch --project <p> --task <t> [--thread <n>] [--preset <id>]
                               write one task into the queue and return
  status [--thread <n>]        show the queue without waiting
  deployment <list|add|remove|migrate|setup>
                               show or edit the project -> deployment registry; dispatch uses it to
                               pick the queue of the project's own deployment
  spv-project <list|add|remove>
                               show or edit the spv project registry (each spv root and its subspv
                               projects); "deployment add --spv" maintains the same binding
  inbox                        print where the review inbox lives (the dsh Web UI panel)
  inbox add --title <text> --body <markdown|@file> [--thread <name>]
                               push one SPV decision letter into the inbox and print its id
  inbox watch [--once] [--interval <seconds>]
                               poll the tools repos and write PR items into the inbox (default 60s)
  work gc|prune [--dry-run] [--keep <n>] [--keep-days <d>]
                               reclaim clean, unused, pushed ticket clones; prune needs --apply
  work restored <ticket>       print the commands that rebuild a reclaimed ticket clone
  restart-all [--dry-run] [--force] [--no-install] [--detach] [--project <p>|--all]
                               restart the superagent service, cold-install the preset and bring the SPV TUI
                               back, or restart one deployment's instance
  session release [--session <id>] [--dry-run]
                               release the kernel session lease held by a stuck TUI/dsh process
  hook <events|list|add|enable|disable|rm|rename|test|log|prompt>
                               extra scripts on the project's events (see "hook events")
  where [--json]               where this install put everything (data root, preset, wrappers, queue, logs)
  wca-box <add|list|search|get|resolve|reopen|remind|stats>  the spv/subspv mailbox
  outbox prune [--older-than 7d] [--project <p>] [--apply]
                               archive undelivered results for ended tickets or dead threads (dry run)
  preflight [--json]           probe commandcode slots (0 ok / 1 credit / 2 rate / 3 network)
  retry [--status|--stop <t>|--stop-all|--force <id>]
                               supervisor retry ladder (1m/5m/15m then 15m) and held dispatch
  check                        runtime health: service, preset, panel prepare value, prepare dry run
  doctor [--json] [--project <p>]
  doctor --list | --explain <id>
                               verify every machine-decidable INSTRUCTIONS claim against this checkout:
                               one PASS/FAIL/WARN line per check, each citing the INSTRUCTIONS file and
                               the operator sentence it came from; exit 1 on a failed check, 2 if broken
  --help                       this text
  --version                    the installed version

Run "wheelchair-agent <command> --help" for one command's options.`

const INBOX_USAGE = `usage: wheelchair-agent inbox <command>

The review inbox is a section of the wheelchair-agent panel in the dsh Web UI.
Open the superagent service, then pick "wheelchair-agent" in the sidebar:

  wheelchair-agent service start
  wheelchair-agent service open

commands:
  add --title <text> --body <markdown|@file> [--thread <name>]
                               write one SPV decision letter into the inbox (prints the new id)
  watch [--once] [--interval <seconds>]
                               poll the tools/ repos into the inbox`

const INBOX_ADD_USAGE = `usage: wheelchair-agent inbox add --title <text> --body <markdown|@file> [--thread <name>]

Write one "spv_message" decision letter into the review inbox: the SPV agent records
what it decided and why while the operator was away, and the operator later accepts
it or objects. The body is Markdown; "@file" reads it from a file. The new item id is
printed on stdout.

options:
  --title <text>    one line naming the decision (required)
  --body <value>    Markdown body, or @file to read it from a file (required)
  --thread <name>   spv queue thread the letter belongs to (default main)`

const INBOX_WATCH_USAGE = `usage: wheelchair-agent inbox watch [--once] [--interval <seconds>]

Poll the tools/ repos with "gh pr list" and write one item per PR into the inbox.

options:
  --once                 poll once and exit
  --interval <seconds>   seconds between polls (default 60)`

const WORK_USAGE = `usage: wheelchair-agent work <command>

Reclaim ticket clones under the execution root. A clone is reclaimed only when nothing has its cwd
inside it, its working tree is clean, every commit is pushed, and no open ticket owns it. The record
in <root>/records/work-reclaimed.jsonl (default ~/.wheelchair-agent) is enough to rebuild it.

environment:
  WHEELCHAIR_AGENT_HOME     our data root for records and logs (default ~/.wheelchair-agent)
  DSH_SUPERAGENT_STATE_DIR  superagent state dir; still owns the queue and the work root
  DSH_SUPERAGENT_WORK_DIR   settings.executor.directory, when it is not <stateDir>/work
  SPV_SUPERAGENT_URL        management API base URL (default http://127.0.0.1:3082)
  DSH_SUPERAGENT_URL        service-manager fallback base URL
  SPV_SUPERAGENT_PORT       management API port when no URL is set (default 3082)

commands:
  gc [...] | prune [--dry-run] [--older-than <span>] [--apply]
                               plan or reclaim passing directories; prune is a dry run unless --apply
  restored <ticket>            print the commands that clone the source repo at the recorded commit`

const WORK_GC_USAGE = `usage: wheelchair-agent work gc [--dry-run] [--keep <n>] [--keep-days <d>]

Reclaim ticket directories that are reproducible duplicates of their source repository.

Before planning, work gc asks the running service which tickets are open and keeps their
directories, because a live worker's process cwd is not inside its ticket between tool calls.
If the service is not running that check is skipped (nothing can be working); any other failure
keeps everything. --keep and --keep-days are optional guards, not the safety mechanism.

options:
  --dry-run          print every directory and the reason it is kept; delete nothing
  --keep <n>         never delete the newest n passing directories (default: settings work.keep, built-in 0)
  --keep-days <d>    keep passing directories modified less than d days ago (default: settings
                     work.keepDays, built-in 0)

environment:
  WHEELCHAIR_AGENT_HOME     our data root for records and logs (default ~/.wheelchair-agent)
  DSH_SUPERAGENT_STATE_DIR  superagent state dir; still owns the queue and the work root
  DSH_SUPERAGENT_WORK_DIR   settings.executor.directory, when it is not <stateDir>/work
  SPV_SUPERAGENT_URL        management API base URL (default http://127.0.0.1:3082)
  DSH_SUPERAGENT_URL        service-manager fallback base URL
  SPV_SUPERAGENT_PORT       management API port when no URL is set (default 3082)`

const WORK_RESTORED_USAGE = `usage: wheelchair-agent work restored <ticket>

Print copy-paste commands that rebuild a reclaimed ticket clone from
<root>/records/work-reclaimed.jsonl (default ~/.wheelchair-agent). The directory name is the ticket name,
for example "agent-tool-dsh-install-0312cf6b4046".`

const WHERE_USAGE = `usage: wheelchair-agent where [--json]

Print where this install put everything: the wheelchair-agent data root (settings, inbox, rebuild records
and logs), the preset directory, the four command wrappers, the webui package, the checkout that install.sh
comes from, the superagent queue, the ticket work root, the logs and the panel URL.

Nothing is created, moved or changed: this is a read-only listing. The one-shot data migration runs when a
reader actually resolves a path, not here.

options:
  --json    print one JSON object for scripting`

const PANEL_USAGE = `usage: wheelchair-agent panel [start|stop|status|sync | ui start|stop|status] [--port <n>] [--foreground]

The standalone wheelchair-agent panel is an instance of the shared "wca" dsh profile, running in tmux
session "wca-panel" with the panel overlay (<data root>/deployments/panel.yml). The overlay disables
the dsh-superagent service, its worker/router presets and wheelchair-spv, so the panel has no
orchestrator, no Sources and no queues: it only serves the same four sections (inbox, settings,
hooks, projects) the deployment webui mounts. It is not a deployment and never enters the
deployment registry; "service stop/start --all" include it (stopped after the deployments,
started last), and a panel failure never changes their exit code.

commands:
  start (default)              start in tmux like a deployment; idempotent; syncs the profiles first
                               and stops an older panel instance still holding the port
  stop                         stop this instance; other deployments are untouched
  status                       print the profile, drift, port, pid, URL and liveness
  sync                         align both profiles, the deployment registry and this overlay with
                               the install templates (same as "wheelchair-agent profiles sync")
  ui start|stop|status         manage the Rust SSR panel (tmux "wca-panel-ui", settings "panel.uiPort",
                               default 3086); status reports port, pid, token mode and HTTP

options:
  --port <n>                   override this run's port (default: settings.json "panel.port", 3080)
  --foreground                 run in this terminal instead of tmux (tests and debugging)

A person opens it with "wheelchair-agent service open".`

const PROFILES_USAGE = `usage: wheelchair-agent profiles <sync|check> [--port <n>]

The machine has four self-built dsh profiles, always installed and rendered from templates installed
with the preset:
  wca           the browser surface: panel + every deployment (dsh-superagent, webui, spv watcher)
  wca-spv-tui   the terminal SPV surface: the SPV session (dsh-tui), no deployments
  wca-spv-web   the browser-shaped SPV host: the SPV session in dsh Web UI (deployments/spv.yml)
  wca-subspv    a subspv host for one project

settings spv.surface only selects which host "wheelchair-agent spv" starts: "tui" (the default)
starts wca-spv-tui; "web" starts wca-spv-web on settings spv.webPort (default 3081). It never decides
what is installed.

"sync" migrates a legacy "superagent" profile and the old "wca-tui" terminal profile with whole
directory moves, aligns the profile package.json files, their cordis.patch.yml rows and their
node_modules links with the templates, points every deployment at "wca", writes
<data root>/deployments/panel.yml and <data root>/deployments/spv.yml.
"check" is read-only and exits 1 on drift.

options:
  --port <n>                   service port used by the wca and wca-subspv rows (default 3082);
                               spv.webPort is the port for wca-spv-web (default 3081)
  --preset-dir <dir>           installed preset that owns the SPV plugin files (install.sh passes it;
                               default: this package root)`

const SPV_USAGE = `usage: wheelchair-agent spv [dsh-tui args...]

Start the one global SPV session. Both hosts are always installed; settings spv.surface selects which
one runs:
  tui (spv.surface=tui, default)  start the terminal wca-spv-tui session (dsh-tui) in this terminal;
                 extra args go to dsh-tui
  web (spv.surface=web)  start the wca-spv-web browser host: dsh --profile wca-spv-web with the SPV overlay
                 <data root>/deployments/spv.yml, on settings spv.webPort (default 3081), without
                 opening a browser

It starts no backend: a deployment's instance starts on demand when a task is dispatched. The profiles
can be inspected with "wheelchair-agent profiles check".`

const RESTART_USAGE = `usage: wheelchair-agent restart-all [--dry-run] [--force] [--no-install] [--detach]
                                    [--session <id>] [--project <p>|--all]

Restart one deployment or the whole machine, then bring the SPV TUI back in the terminal that ran
"wheelchair-agent spv" (tmux session "dsh-spv" is only the fallback for a terminal that is gone).

With --project only that deployment is restarted: its own instance (profile plus --patch overlay) is stopped
and started, install.sh is skipped (the preset, webui, CLI and core are installed once for every deployment),
and the session it resumes is that deployment's own: --session when given, otherwise the record under its
stateDir. The global ~/.dsh-tui/resume.txt is never read here, because it belongs to whichever deployment
wrote it last and would resume another deployment's conversation.

With --all every registered deployment is stopped, the SPV session chain is stopped and its lease waited for,
install.sh runs once, every deployment is started, and the TUI is resumed. The install runs with an explicit
project: --project when given, otherwise the deployment whose checkout this command runs from when its
normalized GitHub origin (or the registered checkout path) identifies exactly one; otherwise the command
refuses before stopping anything and asks for --project. --project may be combined with --all to say which
checkout installs; it does not narrow the restart.

options:
  --dry-run     print the plan and change nothing (no log, no command, no signal)
  --force       interrupt running workers and queued tickets instead of refusing; prints what it interrupts
  --no-install  skip install.sh and only restart the service and the TUI
  --detach      arm a detached orchestrator and return; this is what /restart-wheelchair-agent uses, and the
                SPV session you run it from is about to end
  --session <id>
                the SPV session to bring back (the command handler passes the invoking session id); when it
                is absent or has no directory, the id in ~/.dsh-tui/resume.txt is used and the fallback is
                logged
  --project <p>
                restart only the deployment registered for project <p>; with --all, only select the
                deployment whose checkout runs install.sh (every deployment is still restarted)
  --all         restart every registered deployment: stop all instances, install once, start all
  --run         internal: run the orchestration in this process (used by --detach)
  --help        this text

--detach appends every step to <root>/logs/restart-all.log (default
~/.wheelchair-agent/logs/restart-all.log). The terminal that ran "wheelchair-agent spv" stays open across the
restart: it tails that log, prints each step, and starts the TUI again there, resumed into the same SPV
conversation: --session when it was passed, otherwise the id in ~/.dsh-tui/resume.txt (each fallback prints
one note; a missing or unusable id starts a fresh session). A session lease held by another terminal is not
preempted: after the bounded wait the launch starts a new session and says so. If that terminal is gone, the
orchestrator falls back to relaunching the TUI in tmux session "dsh-spv", resuming the same way.
`

const SESSION_USAGE = `usage: wheelchair-agent session release [--session <id>] [--dry-run]

Release the kernel write lease of one dsh session: the flock(2) on <session dir>/session.lock (together
with the open session.v4.jsonl.zstd) that makes dsh-tui refuse a resume with "it is mounted by another TUI
terminal". Holders are named by the kernel through /proc/<pid>/fd, never by a command-line guess, and only
live (non-zombie) holders count.

The session is the one named by --session <id>; without it, the id in ~/.dsh-tui/resume.txt (resolved across
project directories the same way restart-all does). If resume.txt names an id whose directory cannot be
found, the command fails instead of choosing another session. Only when resume.txt is absent, invalid or
unreadable does it use the newest session directory of the current workspace
(<sessions root>/<project key(cwd)>/). The root is DSH_TUI_SESSION_ROOT or DSH_HOME/sessions.

The superagent service is never signalled: if any holder is a service pid, the whole release is refused
before a signal (skipping it would leave the lease held), and --dry-run marks that holder. Stop the service
first, or pass the TUI session id, to release the TUI's lease. --dry-run also marks this process and its
ancestors, which are never signalled; if one of them still holds the lease after the others are gone, the
release fails instead of claiming success.

commands:
  release [--session <id>] [--dry-run]
                               SIGTERM the holders, wait, SIGKILL survivors, then confirm the lease is free

options:
  --session <id>    the session to release (default: resume.txt's session, else the newest of this workspace)
  --dry-run         list the session directory and every holder as "pid <pid>  <cmdline>"; send no signal
  --help            this text

When every holder is this process or its ancestor chain, nothing is signalled and the command fails: those
processes are the CLI itself and its terminal, and killing them would not free the lease.`

export { USAGE, SPV_USAGE, INBOX_USAGE, INBOX_ADD_USAGE, INBOX_WATCH_USAGE, WORK_USAGE, WORK_GC_USAGE, WORK_RESTORED_USAGE, WHERE_USAGE, PANEL_USAGE, PROFILES_USAGE, RESTART_USAGE, SESSION_USAGE }
