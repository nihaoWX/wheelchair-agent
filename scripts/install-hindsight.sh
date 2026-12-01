#!/usr/bin/env bash
# 安装 / 核对 Hindsight 自托管，并只给 spv 与 worker 两个 profile 挂记忆。
#
#   bash scripts/install-hindsight.sh              # 全量：镜像 + compose + .env + 启动 + 两个 profile 装插件 + 写 coding-agent.json
#   bash scripts/install-hindsight.sh --check      # 只读核对（不改任何文件、不重启容器）
#   bash scripts/install-hindsight.sh --env        # 只重建 ~/.hindsight/.env（换 key 时用）
#   bash scripts/install-hindsight.sh --plugin     # 只重新装两个 profile 的插件（install.sh / profiles sync 之后用）
#
# 背景与边界见 docs/setup/hindsight.md。这个脚本不做的事（也是设计的边界）：
#   * 不 stop / start 任何 wheelchair-agent 服务；插件只在下次拉起时生效。
#   * 不跑项目根目录的 install.sh，也不改它渲染出来的模板。
#   * 不碰 orchestrator（stateDir 本身）与面板（~/.wheelchair-agent/panel）的记忆开关：
#     coding-agent.json 的 optInPaths 只包含各 worker 的 <stateDir>/work 和 spv 的仓库根。
set -euo pipefail

HINDSIGHT_HOME="${HINDSIGHT_HOME:-$HOME/.hindsight}"
CONFIG_FILE="$HINDSIGHT_HOME/coding-agent.json"
COMPOSE_FILE="$HINDSIGHT_HOME/docker-compose.yml"
ENV_FILE="$HINDSIGHT_HOME/.env"
HINDSIGHT_IMAGE="ghcr.io/vectorize-io/hindsight:1.3.0"
HINDSIGHT_DIGEST="sha256:469ca4b49bf3863ec383cc0c509483bb58180def7c6ae0e6a592dc27369c9ff5"
PLUGIN_NAME="@vectorize-io/hindsight-coding-agents"
PLUGIN_VERSION="0.9.0"
LLM_MODEL="deepseek/deepseek-v4.1-flash"
LLM_BASE_URL="https://api.commandcode.ai/provider/v1"
CRED_REF="COMMANDCODE_API_KEY_3"
CREDENTIALS="$HOME/.dsh/.credentials.yaml"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILES=(wca wca-spv-tui)
DEPLOYMENTS_FILE="$HOME/.wheelchair-agent/deployments.json"
SPV_PROJECTS_FILE="$HOME/.wheelchair-agent/spv-projects.json"

MODE="install"
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --check) MODE="check" ;;
    --env) MODE="env" ;;
    --plugin) MODE="plugin" ;;
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$arg（--check / --env / --plugin / --force）" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
ok() { printf '   ok   %s\n' "$*"; }
warn() { printf '   warn %s\n' "$*"; }
die() { printf '   FAIL %s\n' "$*" >&2; exit 1; }

need() { command -v "$1" >/dev/null 2>&1 || die "缺少命令：$1"; }

mask_key() { # 只打印长度与首尾，不落盘完整 key
  python3 - "$1" <<'PY'
import sys
key = sys.argv[1]
print(f"{key[:4]}…{key[-4:]}（{len(key)} 字符）")
PY
}

read_credential() {
  [ -f "$CREDENTIALS" ] || die "找不到 $CREDENTIALS"
  python3 - "$CREDENTIALS" "$CRED_REF" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
m = re.search(r"(?ms)^\s*" + re.escape(sys.argv[2]) + r":\s*[\"']?([^\s\"']+)", text)
if not m:
    sys.exit(f"凭证文件里没有 {sys.argv[2]}")
print(m.group(1))
PY
}

# ---------------------------------------------------------------- env / compose
write_env() {
  step "写 $ENV_FILE"
  local key
  key="$(read_credential)" || exit 1
  [ -n "$key" ] || die "读到的 $CRED_REF 为空"
  umask 077
  cat > "$ENV_FILE" <<EOF
# Hindsight 自托管环境变量（chmod 600，含密钥，不要提交或贴到任何公开位置）
HINDSIGHT_API_LLM_PROVIDER=openai
HINDSIGHT_API_LLM_BASE_URL=$LLM_BASE_URL
HINDSIGHT_API_LLM_API_KEY=$key
HINDSIGHT_API_LLM_MODEL=$LLM_MODEL
EOF
  chmod 600 "$ENV_FILE"
  ok ".env 已写入，key = $(mask_key "$key")"
}

write_compose() {
  step "写 $COMPOSE_FILE"
  mkdir -p "$HINDSIGHT_HOME"
  if [ -f "$COMPOSE_FILE" ] && [ "$FORCE" -eq 0 ]; then
    ok "已存在，未覆盖（要重写用 --force）"
    return
  fi
  cat > "$COMPOSE_FILE" <<'EOF'
# Hindsight 自托管（vectorize-io/hindsight），只绑本机回环。
#   API      : http://127.0.0.1:8888
#   维护 UI  : http://127.0.0.1:9999
# 启动 / 升级 / 备份命令见 docs/setup/hindsight.md。
name: hindsight

services:
  hindsight:
    image: __IMAGE__
    # 拉取时校验的镜像 digest（1.3.0）：__DIGEST__
    container_name: hindsight
    restart: unless-stopped
    # 官方要求：低于 75s 会在写库中途被硬杀，损坏 pg0 数据。
    stop_grace_period: 75s
    ports:
      - "127.0.0.1:8888:8888"
      - "127.0.0.1:9999:9999"
    env_file:
      - .env
    volumes:
      # 容器内用户是 hindsight(uid 1000)，HOME=/home/hindsight；两个目录镜像里都已存在。
      - hindsight-pg0:/home/hindsight/.pg0
      - hindsight-hf-cache:/home/hindsight/.cache/huggingface
    healthcheck:
      test:
        - CMD
        - python
        - -c
        - |-
          import sys, urllib.request
          sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8888/health', timeout=5).status == 200 else 1)
      interval: 15s
      timeout: 10s
      retries: 20
      start_period: 120s

  # 可选：本地构建。默认注释掉——正常情况直接拉 ghcr 镜像。
  # HTTP(S)_PROXY 指向宿主机上真正能访问外网的代理；172.29.240.1 是本机 docker 网桥网关。
  # 取消下面两行注释（并把你本机的代理地址填进去）后执行：
  #   docker compose --profile local-build build
  #   docker compose --profile local-build up -d
  # local-build:
  #   profiles: ["local-build"]
  #   image: local/local-hindsight:1.3.0
  #   build:
  #     context: https://github.com/vectorize-io/hindsight.git#v1.3.0
  #     args:
  #       HTTP_PROXY: http://172.29.240.1:7892
  #       HTTPS_PROXY: http://172.29.240.1:7892
  #   restart: "no"

volumes:
  hindsight-pg0:
    name: hindsight-pg0
  hindsight-hf-cache:
    name: hindsight-hf-cache
EOF
  sed -i "s|__IMAGE__|$HINDSIGHT_IMAGE|; s|__DIGEST__|$HINDSIGHT_DIGEST|" "$COMPOSE_FILE"
  ok "compose 已写入（镜像 $HINDSIGHT_IMAGE）"
}

start_container() {
  step "启动 Hindsight"
  [ -f "$ENV_FILE" ] || die "缺少 $ENV_FILE（先跑 --env）"
  ( cd "$HINDSIGHT_HOME" && docker compose up -d ) || die "docker compose up 失败，看 docker compose logs hindsight"
  local i code
  for i in $(seq 1 45); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:8888/health 2>/dev/null || true)"
    [ "$code" = "200" ] && { ok "健康检查通过（${i}x4s）"; return 0; }
    sleep 4
  done
  die "180s 内 /health 未就绪，看 docker compose logs hindsight"
}

# ---------------------------------------------------------------- profile 插件
plugin_installed() { # profile 是否已经有插件行（含 bundle）
  local profile="$1"
  dsh --profile "$profile" --dump-config 2>/dev/null | grep -q "hindsight-coding-agents"
}

json_edit() { # json_edit <file> dep_set|bundle_add
  python3 - "$@" <<'PY'
import json, sys, pathlib
path, action, name, spec = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
p = pathlib.Path(path)
data = json.loads(p.read_text())
changed = False
if action == "dep_set":
    deps = data.setdefault("dependencies", {})
    if deps.get(name) != spec:
        deps[name] = spec
        data["dependencies"] = dict(sorted(deps.items()))
        changed = True
elif action == "bundle_add":
    bundles = data.setdefault("dsh", {}).setdefault("profile", {}).setdefault("bundles", [])
    if name not in bundles:
        bundles.append(name)
        changed = True
else:
    sys.exit(f"unknown action {action}")
if changed:
    p.write_text(json.dumps(data, indent=2) + "\n")
    print("updated")
else:
    print("unchanged")
PY
}

install_plugin_wca() {
  local profile="wca" dir="$DSH_HOME/profiles/wca" pkg_json dep_path
  pkg_json="$dir/package.json"
  [ -f "$pkg_json" ] || die "找不到 profile $profile（$dir/package.json）"
  if plugin_installed "$profile"; then
    ok "$profile 已加载插件"
    return 0
  fi
  if dsh plugin --profile "$profile" add "$PLUGIN_NAME@$PLUGIN_VERSION" >/dev/null 2>&1; then
    ok "$profile：dsh plugin add 成功"
  else
    # pnpm 解析失败时（例如 registry 上缺少某个 @deepseek-ai/* 版本），退回手工接线：
    # 只要 node_modules 里已经有一份包，就只补 package.json 的 dep + bundle。
    dep_path="$dir/node_modules/$PLUGIN_NAME"
    [ -d "$dep_path" ] || die "$profile：dsh plugin add 失败且 node_modules 里没有 $PLUGIN_NAME，请手动排查网络/registry"
    warn "$profile：dsh plugin add 失败，改用现有 node_modules + package.json 接线"
  fi
  json_edit "$pkg_json" dep_set "$PLUGIN_NAME" "$PLUGIN_VERSION"
  json_edit "$pkg_json" bundle_add "$PLUGIN_NAME" ""
  plugin_installed "$profile" && ok "$profile：--dump-config 已包含插件" || die "$profile：--dump-config 仍未包含插件"
}

install_plugin_wca_spv_tui() {
  local profile="wca-spv-tui" dir="$DSH_HOME/profiles/wca-spv-tui" pkg_json="$DSH_HOME/profiles/wca-spv-tui/package.json"
  local donor="$DSH_HOME/profiles/wca/node_modules/@vectorize-io/hindsight-coding-agents"
  [ -f "$pkg_json" ] || die "找不到 profile $profile（$pkg_json）"
  if plugin_installed "$profile"; then
    ok "$profile 已加载插件"
    return 0
  fi
  # 这是一个 linked profile：node_modules/@deepseek-harness-tui、@mars-sea 等都是符号链接，
  # 由 profiles.js 的 links 逻辑维护，没有 pnpm-lock.yaml，pnpm add 必然重解析整棵树而失败。
  [ -d "$donor" ] || die "$profile：找不到借用的包 $donor（先把 wca 装好）"
  mkdir -p "$dir/node_modules"
  ln -sfn "$DSH_HOME/profiles/wca/node_modules/@vectorize-io" "$dir/node_modules/@vectorize-io"
  json_edit "$pkg_json" dep_set "$PLUGIN_NAME" "$PLUGIN_VERSION"
  json_edit "$pkg_json" bundle_add "$PLUGIN_NAME" ""
  plugin_installed "$profile" && ok "$profile：借用 wca 的包 + package.json 接线完成" || die "$profile：--dump-config 仍未包含插件"
}

install_plugins() {
  step "装插件到 profile：${PROFILES[*]}"
  need dsh
  install_plugin_wca
  install_plugin_wca_spv_tui
  say "   注意：插件只在下次拉起这些 profile 时生效，本脚本不重启任何服务。"
}

# ---------------------------------------------------------------- coding-agent.json
write_coding_agent_config() {
  step "写 $CONFIG_FILE"
  need python3
  python3 - "$CONFIG_FILE" "$DEPLOYMENTS_FILE" "$SPV_PROJECTS_FILE" <<'PY'
import json, os, sys, pathlib

config_path, deployments_path, spv_path = sys.argv[1:4]
deployments = json.loads(pathlib.Path(deployments_path).read_text())["deployments"]
pairs = []
for spec in deployments:
    state_dir = pathlib.Path(spec["stateDir"]).expanduser()
    pairs.append((spec["project"].split("/")[-1], str(state_dir / "work")))
spv_spec = json.loads(pathlib.Path(spv_path).read_text())
spv_root = pathlib.Path(spv_spec["spvProjects"][0]["root"]).expanduser()
pairs.append(("spv", str(spv_root)))

# 部署的 stateDir 必须存在；worker 的 work/ 目录可能还没建（首个 worker 时才创建），只提示。
bad_state = [spec for spec in deployments
             if not pathlib.Path(spec["stateDir"]).expanduser().is_dir()]
if bad_state:
    sys.exit("这些部署的 stateDir 不存在，拒绝写配置（说明配置推导错了）：\n"
             + "\n".join(f"  {s['project']}: {s['stateDir']}" for s in bad_state))
if not spv_root.is_dir():
    sys.exit(f"spv 根目录不存在：{spv_root}")
for n, p in pairs:
    if not pathlib.Path(p).is_dir():
        print(f"   warn {n} 的 work 目录还不存在，首个 worker 时会创建：{p}")

# master 部署（stateDir == .../superagent）排最前，其余按名字，spv 仓库根最后。
pairs.sort(key=lambda item: (item[0] != "wheelchair-agent", item[0] == "spv", item[0]))
paths = [p for _, p in pairs]
banks = {p: f"wca::{n}" for n, p in pairs}

# 安全闸：orchestrator 的 workspace 是 stateDir 本身，面板在 ~/.wheelchair-agent/panel，
# 两者都不能被任何 opt-in 前缀覆盖。宁可失败也不要把记忆发给它们。
blocked = [str(pathlib.Path(spec["stateDir"]).expanduser()) for spec in deployments]
blocked.append(str(pathlib.Path("~/.wheelchair-agent/panel").expanduser()))
for prefix in paths:
    for target in blocked:
        if target == prefix or target.startswith(prefix.rstrip("/") + "/"):
            sys.exit(f"opt-in 前缀 {prefix} 覆盖了不该有记忆的目录 {target}，拒绝写入")

config = {
    "serverMode": "self-hosted",
    "apiUrl": "http://127.0.0.1:8888",
    "optInOnly": True,
    "optInPaths": paths,
    "mapPathToBank": banks,
}
out = pathlib.Path(config_path)
out.parent.mkdir(parents=True, exist_ok=True)
old = out.read_text() if out.exists() else ""
new = json.dumps(config, indent=2) + "\n"
out.write_text(new)
out.chmod(0o600)
print("   ok   " + ("内容未变" if old == new else "已更新（600）"))
for p in paths:
    print(f"        {p}  ->  {banks[p]}")
PY
}

# ---------------------------------------------------------------- check
check_all() {
  local failures=0
  step "核对镜像 / 容器"
  if docker image inspect "$HINDSIGHT_IMAGE" >/dev/null 2>&1; then
    local digest
    digest="$(docker image inspect "$HINDSIGHT_IMAGE" --format '{{.Id}}')"
    [ "$digest" = "$HINDSIGHT_DIGEST" ] && ok "镜像 $HINDSIGHT_IMAGE digest 匹配" || warn "镜像 digest 已变：$digest（不是记录的 $HINDSIGHT_DIGEST）"
  else
    warn "镜像 $HINDSIGHT_IMAGE 不在本地"; failures=$((failures + 1))
  fi
  if docker inspect -f '{{.State.Running}}' hindsight 2>/dev/null | grep -q true; then
    ok "容器 hindsight 在运行：$(docker inspect -f '{{.State.Status}}' hindsight)"
    docker compose -f "$COMPOSE_FILE" exec -T hindsight sh -lc 'test -d ~/.pg0 && test -d ~/.cache/huggingface' \
      && ok "两个卷挂载点都存在" || { warn "pg0 / HF 缓存卷挂载点缺失"; failures=$((failures + 1)); }
  else
    warn "容器 hindsight 未运行"; failures=$((failures + 1))
  fi
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8888/health 2>/dev/null || true)"
  [ "$code" = "200" ] && ok "http://127.0.0.1:8888/health -> 200" || { warn "/health -> ${code:-无响应}"; failures=$((failures + 1)); }
  # 端口必须只绑回环
  if ss -ltnp 2>/dev/null | grep -E ':(8888|9999)\b' | grep -v '127.0.0.1' | grep -q .; then
    warn "8888/9999 存在非回环监听"; failures=$((failures + 1))
  else
    ok "8888/9999 只绑 127.0.0.1"
  fi

  step "核对 $ENV_FILE"
  if [ -f "$ENV_FILE" ]; then
    [ "$(stat -c '%a' "$ENV_FILE")" = "600" ] && ok ".env 权限 600" || { warn ".env 权限是 $(stat -c '%a' "$ENV_FILE")，应为 600"; failures=$((failures + 1)); }
    local key
    key="$(read_credential 2>/dev/null || true)"
    if [ -n "$key" ] && grep -qF "$key" "$ENV_FILE"; then
      ok "key 与 $CRED_REF 一致（$(mask_key "$key")）"
    else
      warn ".env 里的 key 与 $CRED_REF 不一致"; failures=$((failures + 1))
    fi
  else
    warn "缺少 $ENV_FILE"; failures=$((failures + 1))
  fi

  step "核对 profile 插件"
  local profile
  for profile in "${PROFILES[@]}"; do
    if plugin_installed "$profile"; then
      ok "$profile：--dump-config 含插件行"
    else
      warn "$profile：插件行缺失（很可能被 install.sh / profiles sync 的模板渲染冲掉了，跑 --plugin）"
      failures=$((failures + 1))
    fi
  done

  step "核对 $CONFIG_FILE"
  if [ -f "$CONFIG_FILE" ]; then
    python3 - "$CONFIG_FILE" "$DEPLOYMENTS_FILE" "$SPV_PROJECTS_FILE" <<'PY' || failures=$((failures + 1))
import json, pathlib, sys
cfg = json.loads(pathlib.Path(sys.argv[1]).read_text())
paths = cfg.get("optInPaths") or []
banks = cfg.get("mapPathToBank") or {}
deployments = json.loads(pathlib.Path(sys.argv[2]).read_text())["deployments"]
spv_root = json.loads(pathlib.Path(sys.argv[3]).read_text())["spvProjects"][0]["root"]
bad = 0
if cfg.get("serverMode") != "self-hosted" or cfg.get("apiUrl") != "http://127.0.0.1:8888" or cfg.get("optInOnly") is not True:
    print("   warn serverMode/apiUrl/optInOnly 与预期不符"); bad = 1
want = {str(pathlib.Path(s["stateDir"]).expanduser() / "work") for s in deployments}
want.add(str(pathlib.Path(spv_root).expanduser()))
for spec in deployments:
    if not pathlib.Path(spec["stateDir"]).expanduser().is_dir():
        print(f"   warn 部署 stateDir 不存在：{spec['stateDir']}"); bad = 1
for p in paths:
    if not pathlib.Path(p).is_dir():
        print(f"   warn opt-in 目录还不存在（首个 worker 时创建）：{p}")
    if p not in banks:
        print(f"   warn 缺少 bank 映射：{p}"); bad = 1
for p in want - set(paths):
    print(f"   warn 漏了 worker/spv 目录：{p}"); bad = 1
# 反向闸：orchestrator workspace 与面板不得命中
blocked = [str(pathlib.Path(s["stateDir"]).expanduser()) for s in deployments]
blocked.append(str(pathlib.Path("~/.wheelchair-agent/panel").expanduser()))
for prefix in paths:
    for target in blocked:
        if target == prefix or target.startswith(prefix.rstrip("/") + "/"):
            print(f"   warn opt-in 前缀 {prefix} 覆盖了 {target}"); bad = 1
if bad:
    sys.exit(1)
print(f"   ok   {len(paths)} 个 opt-in 目录，bank 映射齐全，orchestrator/面板未被覆盖")
PY
  else
    warn "缺少 $CONFIG_FILE"; failures=$((failures + 1))
  fi

  step "核对 profile 渲染漂移风险"
  say "   install.sh / profiles sync 会把 profile 的 bundles 按模板重渲染，hindsight 行会被冲掉；"
  say "   模板 preset/profiles/{wca,wca-spv-tui}.package.json 不包含本插件（有意不加），所以每次同步后要跑 --plugin。"

  if [ "$failures" -gt 0 ]; then
    die "存在 $failures 项问题（见上）"
  fi
  ok "全部核对通过"
}

# ---------------------------------------------------------------- main
need docker
need curl
need python3
docker compose version >/dev/null 2>&1 || die "需要 docker compose v2"

case "$MODE" in
  check) check_all ;;
  env) write_env ;;
  plugin) install_plugins; plugin_installed wca >/dev/null || die "wca 插件未生效" ;;
  install)
    write_env
    write_compose
    start_container
    install_plugins
    write_coding_agent_config
    step "完成"
    say "   容器：hindsight（127.0.0.1:8888 API / 127.0.0.1:9999 维护 UI）"
    say "   记忆只对 worker 与 spv 生效；orchestrator 与面板不 opt-in。"
    say "   插件要下次拉起 dsh 会话才加载——不要为此重启任何正在跑的服务，见 docs/setup/hindsight.md。"
    ;;
esac
