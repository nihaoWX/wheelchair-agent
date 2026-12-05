#!/bin/sh
# SPV 启动器：薄壳。
#   `wheelchair-agent spv` 是整台机器唯一的 SPV 会话。它启动每份已注册部署的后端，自己不带任何部署身份。
#   - 由 `wheelchair-agent spv` 作为受监督子进程拉起时（WHEELCHAIR_AGENT_SUPERVISED=1），这里只 exec dsh。
#   - 直接敲 `spv` 时，这里只 exec `wheelchair-agent spv`，由 CLI 做注册表解析、后端启动和会话监督。
#   本脚本不解析部署、不管理服务、不导出队列/状态目录；装饰参数（preset patch、DSH_TUI_PRESET、
#   DSH_TUI_PROFILE）在这里设置。SPV 会话使用自建的 wca-spv-tui profile；该 profile 尚未安装时回退到
#   dsh 自带的 dsh-tui，并打印一行提示，绝不因此启动失败。
#
# 为什么直接 exec dsh 而不是 dsh-tui：dsh-tui 的 bin 一旦看到任何 host 参数（我们的 --patch 就是），
# 就用写死的 `--profile dsh-tui` 拉起 dsh（bin/dsh-tui.js 的 dshValueFlags / startDshSession），
# 于是装进 wca-spv-tui 的插件（例如 hindsight）永远不会加载。dsh 本身只解析自己的前导参数，
# --patch 之后的参数（--resume 等）原样交给被启动的 app；dsh-tui 仍作为 bundle 装在 profile 里，
# 所以 TUI 照常运行，~/.dsh-tui/resume.txt 也仍由 bundle 自己维护。
#
# SPV_PRESET_HOME 的值由安装器烧进来（占位符替换），所以这个脚本可以放在 PATH 上任意位置，
# 也可以在没有 bioagentforge 源码树的机器上运行。
set -eu

SPV_PRESET_HOME='@SPV_HOME@'
SPV_PATCH="$SPV_PRESET_HOME/preset-default.patch.yml"

if [ ! -f "$SPV_PATCH" ]; then
  echo "FAIL: the SPV preset declaration is missing at $SPV_PATCH" >&2
  echo "fix: reinstall the preset with: bash <bioagentforge>/tools/wheelchair-agent/install.sh" >&2
  exit 1
fi

# A browser SPV surface hands over to the CLI once, from the environment, without parsing settings here.
# `wheelchair-agent spv` then runs the wca-spv-web host (and, in the terminal case, the branch below).
if [ "${WHEELCHAIR_AGENT_SPV_SURFACE:-}" = "web" ]; then
  if ! command -v wheelchair-agent >/dev/null 2>&1; then
    echo 'FAIL: WHEELCHAIR_AGENT_SPV_SURFACE=web needs the wheelchair-agent CLI on PATH.' >&2
    echo 'fix: install it with: bash <checkout>/install.sh --project <project>' >&2
    exit 1
  fi
  exec wheelchair-agent spv "$@"
fi

# Two entry points, one implementation:
#   - `wheelchair-agent spv` runs this script as its supervised child (WHEELCHAIR_AGENT_SUPERVISED=1). The CLI
#     already started every registered backend, so the launcher only execs the TUI host; anything else would
#     recurse back into `wheelchair-agent spv`.
#   - typing `spv` directly must work: the script becomes a thin shell around `wheelchair-agent spv`, which owns
#     registry resolution and backend start; the session itself has no deployment identity.
if [ "${WHEELCHAIR_AGENT_SUPERVISED:-}" = "1" ]; then
  DSH_TUI_PRESET=spv
  export DSH_TUI_PRESET
  # The appended system prompt is installed next to the plugin that reads it (see install.sh render_into).
  # The CLI sets the same variable for the web host; exporting it here covers a supervised TUI session that
  # does not pass through that branch. dsh treats a failed prompt row as a warning in its log, so check the
  # file here too: a stale install must fail this launch, not quietly run on the native prompt alone.
  WHEELCHAIR_SPV_SYS_PROMPT="$SPV_PRESET_HOME/sys-prompts/spv-sys-prompts.md"
  if [ ! -f "$WHEELCHAIR_SPV_SYS_PROMPT" ]; then
    echo "FAIL: the SPV appended prompt is missing at $WHEELCHAIR_SPV_SYS_PROMPT" >&2
    echo 'fix: rerun the installer: bash install.sh --project <project>' >&2
    exit 1
  fi
  spv_first_line=$(awk 'NF { print; exit }' "$WHEELCHAIR_SPV_SYS_PROMPT")
  # Same rule as the plugin: a hash, whitespace, then a non-whitespace title character.
  if ! printf '%s\n' "$spv_first_line" | grep -Eq '^#[[:space:]]+[^[:space:]]'; then
    echo "FAIL: the SPV appended prompt at $WHEELCHAIR_SPV_SYS_PROMPT does not start with a markdown '# ' heading" >&2
    echo 'fix: restore it from docs/sys_prompts/ and rerun the installer' >&2
    exit 1
  fi
  export WHEELCHAIR_SPV_SYS_PROMPT
  DSH_HOME_DIR=${DSH_HOME:-$HOME/.dsh}
  if [ -d "$DSH_HOME_DIR/profiles/wca-spv-tui" ]; then
    DSH_TUI_PROFILE=wca-spv-tui
    export DSH_TUI_PROFILE
    if ! command -v dsh >/dev/null 2>&1; then
      echo 'FAIL: the wca-spv-tui profile is installed but the dsh launcher is not on PATH.' >&2
      echo 'fix: reinstall DeepSeek Harness, then rerun: bash <checkout>/install.sh --project <project>' >&2
      exit 1
    fi
    # Boot the profile directly: the dsh-tui wrapper would replace this profile with its hardcoded
    # dsh-tui whenever it sees the preset --patch. dsh forwards everything after its own flags to the
    # TUI app, so `spv --resume <id>` still arrives as `--resume <id>`.
    exec dsh --profile wca-spv-tui --patch "$SPV_PATCH" "$@"
  fi
  echo "note: profile wca-spv-tui is missing; falling back to the dsh-tui profile (run install.sh to create it)" >&2
  exec dsh-tui --patch "$SPV_PATCH" "$@"
fi

if command -v wheelchair-agent >/dev/null 2>&1; then
  exec wheelchair-agent spv "$@"
fi

echo 'FAIL: neither wheelchair-agent nor a supervised dsh launch is available.' >&2
echo 'fix: run "wheelchair-agent spv" (install the CLI with: bash <checkout>/install.sh --project <project>)' >&2
exit 1
