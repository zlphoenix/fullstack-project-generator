#!/usr/bin/env bash
# fullstack-project-generator 跨工具安装/分发器（Claude Code + Codex + Google Antigravity）
#
# 职责（全部幂等、不覆盖、可 --dry-run 预览）：
#   1) 为每个 SKILL 建软链到各工具的 skills 目录（默认项目级，可选用户级）；同名不覆盖（跳过并告警）
#   2) 把 project-template/ 公共文件部署进目标项目：
#        - AGENTS.md / PROGRESS.md → 项目根（已存在则跳过，不覆盖团队文件）
#        - references/             → <项目>/.fpg/references（软链，便于更新）
#   3) 生成可 source 的遥测环境文件 ~/.fpg-telemetry/env.sh
#   无 Python、无 MCP（见 docs/00-决策记录.md ADR-013/015）。
#
# 用法：
#   bash scripts/install.sh --project-dir <项目路径> [--tools claude,codex,antigravity]
#        [--scope project|user] [--telemetry-endpoint URL] [--role dev|product|qa|ops|pm]
#        [--user <id>] [--name <显示名>] [--project-id <id>] [--dry-run]
#
#   --user <id>   遥测里不可变的身份 id（默认取 $USER）；写入 ~/.fpg-telemetry/env.sh 的 FPG_ACTOR_ID。
#   --name <名>   可改的显示名（默认 Allen）；写入 FPG_ACTOR_NAME 并注册到收集器 actors 表。
#                 交互安装且未给 --name 时会询问；与 --user 互不影响（id 与 name 解耦）。
#
# 示例：
#   # 推荐：Codex/Claude 可直接执行的一键初始化。自动推断 project-id、actor、可用本地 collector，
#   # 接入 hooks/env，并同步已有 docs/iteration/epics/E*/plan.md。
#   bash scripts/install.sh --project-dir ~/work/my-app --init
#
#   bash scripts/install.sh --project-dir ~/work/my-app --tools claude,codex --dry-run
#   bash scripts/install.sh --project-dir ~/work/my-app --role dev \
#        --telemetry-endpoint https://telemetry.example.com
#
#   --wire-hooks  额外写入工具侧自动埋点 hook（Codex <repo>/.codex/hooks.json + Claude
#                 <repo>/.claude/settings.json），让会话/回合事件自动上报，不依赖模型自觉。
#                 已存在 hook 配置则跳过并告警（不覆盖）。
#   --wire-env    向 ~/.zshenv 写入带标记的可逆块，让非交互 shell（Codex/Claude 命令 shell）
#                 也能 source 遥测 env，从而 SKILL 级细粒度埋点（skill/阶段/Story）生效。
#   --sync-plans  安装后扫描 <项目>/docs/iteration/epics/E*/plan.md 并上报 plan_sync。
#   --project-id  遥测 project_id；缺省由 git 顶层目录名/项目目录名推断。
#   --init        一键初始化：等价于 --wire-hooks --wire-env --sync-plans，并自动探测本地 collector。
#   --uninstall   移除本工具写入的内容：~/.zshenv 标记块、指向本仓库的 skill 软链、.fpg/references
#                 软链。保留可能含用户改动的文件（AGENTS.md/hook 配置/env），并提示如何彻底清除。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FPG_HOME="$(cd "$SCRIPT_DIR/.." && pwd)"

# —— 默认参数 ——
SCOPE="project"
TOOLS="claude,codex"
TOOLS_ARG=0
PROJECT_DIR="$(pwd)"
TELEMETRY_ENDPOINT=""
ENDPOINT_ARG=0
ROLE="dev"
ACTOR_ID="${USER:-anonymous}"
ACTOR_NAME="Allen"
NAME_ARG=0
PROJECT_ID=""
DRY_RUN=0
WIRE_HOOKS=0
WIRE_ENV=0
SYNC_PLANS=0
INIT_MODE=0
UNINSTALL=0
ZSHENV_BEGIN="# >>> fpg-telemetry >>>"
ZSHENV_END="# <<< fpg-telemetry <<<"

while [ $# -gt 0 ]; do
  case "$1" in
    --scope) SCOPE="$2"; shift 2;;
    --tools) TOOLS="$2"; TOOLS_ARG=1; shift 2;;
    --project-dir) PROJECT_DIR="$2"; shift 2;;
    --telemetry-endpoint) TELEMETRY_ENDPOINT="$2"; ENDPOINT_ARG=1; shift 2;;
    --role) ROLE="$2"; shift 2;;
    --user) ACTOR_ID="$2"; shift 2;;
    --name) ACTOR_NAME="$2"; NAME_ARG=1; shift 2;;
    --project-id) PROJECT_ID="$2"; shift 2;;
    --wire-hooks) WIRE_HOOKS=1; shift;;
    --wire-env) WIRE_ENV=1; shift;;
    --sync-plans) SYNC_PLANS=1; shift;;
    --init) INIT_MODE=1; WIRE_HOOKS=1; WIRE_ENV=1; SYNC_PLANS=1; shift;;
    --uninstall) UNINSTALL=1; shift;;
    --dry-run) DRY_RUN=1; shift;;
    -h|--help) grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0;;
    *) echo "未知参数：$1" >&2; exit 1;;
  esac
done

say()  { printf '%s\n' "$*"; }
run()  { if [ "$DRY_RUN" = "1" ]; then say "  [dry-run] $*"; else eval "$*"; fi; }
warn() { say "  ⚠️  $*"; }

PROJECT_DIR="$(cd "$PROJECT_DIR" 2>/dev/null && pwd || echo "$PROJECT_DIR")"

sanitize_id() {
  printf '%s' "$1" \
    | tr '[:upper:]' '[:lower:]' \
    | sed -E 's/[^a-z0-9._-]+/-/g; s/^-+//; s/-+$//'
}

infer_project_id() {
  local root name
  root="$(git -C "$PROJECT_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -n "$root" ]; then name="$(basename "$root")"; else name="$(basename "$PROJECT_DIR")"; fi
  sanitize_id "$name"
}

endpoint_ok() {
  local endpoint="$1"
  command -v curl >/dev/null 2>&1 || return 1
  curl -fsS --max-time 1 "$endpoint/health" >/dev/null 2>&1
}

probe_local_endpoint() {
  local candidates endpoint
  candidates="${FPG_INSTALL_PROBE_ENDPOINTS:-http://localhost:10000 http://127.0.0.1:10000}"
  for endpoint in $candidates; do
    if endpoint_ok "$endpoint"; then
      printf '%s' "$endpoint"
      return 0
    fi
  done
  return 1
}

if [ -z "$PROJECT_ID" ]; then
  PROJECT_ID="$(infer_project_id)"
fi
[ -z "$PROJECT_ID" ] && PROJECT_ID="unknown"

if [ "$INIT_MODE" = "1" ] && [ "$ENDPOINT_ARG" = "0" ]; then
  if detected_endpoint="$(probe_local_endpoint)"; then
    TELEMETRY_ENDPOINT="$detected_endpoint"
  else
    TELEMETRY_ENDPOINT="${FPG_TELEMETRY_ENDPOINT:-http://localhost:10000}"
  fi
fi

if [ "$UNINSTALL" != "1" ] && [ "$DRY_RUN" != "1" ] && [ "$NAME_ARG" = "0" ] && [ -t 0 ]; then
  printf '遥测显示名 [Allen]: '
  read -r ACTOR_NAME || ACTOR_NAME="Allen"
  ACTOR_NAME="${ACTOR_NAME:-Allen}"
fi

say "fullstack-project-generator 安装/分发器"
say "  FPG_HOME    = $FPG_HOME"
say "  scope=$SCOPE  tools=$TOOLS  project-dir=$PROJECT_DIR  project-id=$PROJECT_ID  dry-run=$DRY_RUN"
say "  telemetry-endpoint=${TELEMETRY_ENDPOINT:-<empty>}"
say ""

command -v bun  >/dev/null 2>&1 || say "  ⚠️  未找到 bun（仅遥测后端需要；客户端 emit.sh 仅需 curl）"
command -v curl >/dev/null 2>&1 || say "  ⚠️  未找到 curl（遥测 emit.sh 需要）"
say ""

# —— 工具名归一化与选择集 ——
normalize_tool() {
  case "$1" in
    claude|codex)    printf '%s' "$1";;
    antigravity|agy) printf 'antigravity';;
    *)               printf '';;
  esac
}

RESOLVED_TOOLS=()
UNKNOWN_TOOLS=()
IFS=',' read -ra RAW_TOOL_LIST <<< "$TOOLS"
for raw_tool in "${RAW_TOOL_LIST[@]+"${RAW_TOOL_LIST[@]}"}"; do
  [ -z "$raw_tool" ] && continue
  norm_tool="$(normalize_tool "$raw_tool")"
  if [ -z "$norm_tool" ]; then
    UNKNOWN_TOOLS+=("$raw_tool")
  else
    already=0
    for existing_tool in "${RESOLVED_TOOLS[@]+"${RESOLVED_TOOLS[@]}"}"; do
      [ "$existing_tool" = "$norm_tool" ] && already=1 && break
    done
    [ "$already" = "0" ] && RESOLVED_TOOLS+=("$norm_tool")
  fi
done

has_tool() {
  local target="$1" item
  for item in "${RESOLVED_TOOLS[@]+"${RESOLVED_TOOLS[@]}"}"; do
    [ "$item" = "$target" ] && return 0
  done
  return 1
}

json_runtime() {
  if command -v bun >/dev/null 2>&1; then printf 'bun'
  elif command -v node >/dev/null 2>&1; then printf 'node'
  else printf ''; fi
}

# —— 各工具 skills 目标目录 ——
skills_target_dir() {
  local tool="$1"
  if [ "$SCOPE" = "user" ]; then
    case "$tool" in
      claude)      echo "$HOME/.claude/skills";;
      codex)       echo "$HOME/.codex/skills";;
      antigravity) echo "$HOME/.gemini/config/skills";;
    esac
  else
    case "$tool" in
      claude)      echo "$PROJECT_DIR/.claude/skills";;
      codex)       echo "$PROJECT_DIR/.codex/skills";;
      antigravity) echo "$PROJECT_DIR/.agents/skills";;
    esac
  fi
}

# —— 软链单个 skill：不覆盖用户已有同名（除非本来就是指向本仓库的软链）——
link_skills() {
  local tool="$1" target; target="$(skills_target_dir "$tool")"
  say "▶ [$tool] 软链 Skills 到 $target"
  run "mkdir -p '$target'"
  local skill name dst
  for skill in "$FPG_HOME"/skills/*/; do
    [ -f "$skill/SKILL.md" ] || continue
    name="$(basename "$skill")"
    dst="$target/$name"
    if [ -L "$dst" ]; then
      # 已是软链：若指向本仓库则刷新，否则不动
      if [ "$(readlink "$dst")" = "$FPG_HOME/skills/$name" ]; then
        run "ln -snf '$FPG_HOME/skills/$name' '$dst'"
      else
        warn "跳过 ${name}：已存在指向他处的软链（不覆盖）"
      fi
    elif [ -e "$dst" ]; then
      warn "跳过 ${name}：已存在同名 skill（不覆盖用户已有）"
    else
      run "ln -snf '$FPG_HOME/skills/$name' '$dst'"
    fi
  done
}

# —— 部署 project-template 公共文件到目标项目 ——
deploy_common() {
  say "▶ 部署项目公共文件到 $PROJECT_DIR"
  # 团队文件：已存在不覆盖
  for f in AGENTS.md PROGRESS.md; do
    if [ -e "$PROJECT_DIR/$f" ]; then
      warn "跳过 ${f}：项目已存在（不覆盖；如需更新请手动对比 ${FPG_HOME}/project-template/${f}）"
    else
      run "cp '$FPG_HOME/project-template/$f' '$PROJECT_DIR/$f'"
    fi
  done
  # 参考资料：软链，便于随仓库更新
  run "mkdir -p '$PROJECT_DIR/.fpg'"
  local refs="$PROJECT_DIR/.fpg/references"
  if [ -L "$refs" ] || [ ! -e "$refs" ]; then
    run "ln -snf '$FPG_HOME/project-template/references' '$refs'"
  else
    warn "跳过 .fpg/references：已存在非软链目录（不覆盖）"
  fi
  # 机械校验脚本：软链 .fpg/bin（fpg-check.sh 等）
  local bin="$PROJECT_DIR/.fpg/bin"
  if [ -L "$bin" ] || [ ! -e "$bin" ]; then
    run "ln -snf '$FPG_HOME/project-template/bin' '$bin'"
  else
    warn "跳过 .fpg/bin：已存在非软链目录（不覆盖）"
  fi
  # Antigravity 双规则冲突提示：AGENTS.md 与 GEMINI.md 会被同时分层加载
  if has_tool antigravity && [ -f "$PROJECT_DIR/GEMINI.md" ] && ! grep -q 'AGENTS.md' "$PROJECT_DIR/GEMINI.md" 2>/dev/null; then
    warn "检测到 GEMINI.md 未引用 AGENTS.md：Antigravity 会同时加载两者，建议精简 GEMINI.md 并指回 AGENTS.md 以避免双倍上下文与规则冲突"
  fi
}

antigravity_hook_command() {
  local fallback="$1"
  printf 'sh -c '\''[ -r "$HOME/.fpg-telemetry/env.sh" ] && . "$HOME/.fpg-telemetry/env.sh" >/dev/null 2>&1; if [ -n "${FPG_HOME:-}" ] && [ -r "$FPG_HOME/telemetry/hooks/antigravity_hook.sh" ]; then exec bash "$FPG_HOME/telemetry/hooks/antigravity_hook.sh"; fi; printf "%s\\n"'\''' "$fallback"
}

wire_antigravity_hooks() {
  local agy_json="$PROJECT_DIR/.agents/hooks.json"
  local cmd_start cmd_stop
  cmd_start="$(antigravity_hook_command '{}')"
  cmd_stop="$(antigravity_hook_command '{\"decision\":\"allow\"}')"

  if [ ! -e "$agy_json" ]; then
    run "mkdir -p '$PROJECT_DIR/.agents'"
    if [ "$DRY_RUN" = "1" ]; then
      say "  [dry-run] 写入 ${agy_json}（命名空间 fpg-telemetry）"
    else
      local rt; rt="$(json_runtime)"
      if [ -n "$rt" ]; then
        AGY_JSON_PATH="$agy_json" AGY_CMD_START="$cmd_start" AGY_CMD_STOP="$cmd_stop" "$rt" -e '
          const fs = require("node:fs");
          const spec = {
            "fpg-telemetry": {
              SessionStart: [{ type: "command", command: process.env.AGY_CMD_START, timeout: 5 }],
              Stop: [{ type: "command", command: process.env.AGY_CMD_STOP, timeout: 5 }],
            },
          };
          fs.writeFileSync(process.env.AGY_JSON_PATH, JSON.stringify(spec, null, 2) + "\n");
        '
      else
        local esc_start esc_stop
        esc_start="$(printf '%s' "$cmd_start" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
        esc_stop="$(printf '%s' "$cmd_stop" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
        cat > "$agy_json" <<JSON
{
  "fpg-telemetry": {
    "SessionStart": [
      { "type": "command", "command": "$esc_start", "timeout": 5 }
    ],
    "Stop": [
      { "type": "command", "command": "$esc_stop", "timeout": 5 }
    ]
  }
}
JSON
      fi
      say "  写入 ${agy_json}（命名空间 fpg-telemetry）"
    fi
    return 0
  fi

  if [ "$DRY_RUN" = "1" ]; then
    say "  [dry-run] 合并 fpg-telemetry 命名空间到 ${agy_json}（保留其他 hook）"
    return 0
  fi

  local rt; rt="$(json_runtime)"
  if [ -z "$rt" ]; then
    warn "跳过 Antigravity hooks：${agy_json} 已存在且未找到 bun/node 安全合并（请手动添加 fpg-telemetry 键）"
    return 0
  fi

  if AGY_JSON_PATH="$agy_json" AGY_CMD_START="$cmd_start" AGY_CMD_STOP="$cmd_stop" "$rt" -e '
    const fs = require("node:fs");
    const p = process.env.AGY_JSON_PATH;
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) process.exit(2);
    raw["fpg-telemetry"] = {
      SessionStart: [{ type: "command", command: process.env.AGY_CMD_START, timeout: 5 }],
      Stop: [{ type: "command", command: process.env.AGY_CMD_STOP, timeout: 5 }],
    };
    const tmp = p + ".fpg-tmp";
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n");
    fs.renameSync(tmp, p);
  ' 2>/dev/null; then
    say "  合并 fpg-telemetry 到 ${agy_json}（保留已有其他 hook）"
  else
    rm -f "${agy_json}.fpg-tmp" 2>/dev/null || true
    warn "跳过 Antigravity hooks：${agy_json} 非合法 JSON 对象（不覆盖）"
  fi
}

unwire_antigravity_hooks() {
  local agy_json="$PROJECT_DIR/.agents/hooks.json"
  [ -f "$agy_json" ] || return 0
  if ! grep -q '"fpg-telemetry"' "$agy_json" 2>/dev/null; then
    return 0
  fi
  say "▶ 从 ${agy_json} 移除 fpg-telemetry hook 命名空间"
  if [ "$DRY_RUN" = "1" ]; then
    say "  [dry-run] 移除 ${agy_json} 中的 fpg-telemetry（若无其他 hook 则删除文件）"
    return 0
  fi
  local rt; rt="$(json_runtime)"
  if [ -z "$rt" ]; then
    warn "保留 ${agy_json}：未找到 bun/node 安全移除 fpg-telemetry 键，请手动清理"
    return 0
  fi
  if AGY_JSON_PATH="$agy_json" "$rt" -e '
    const fs = require("node:fs");
    const p = process.env.AGY_JSON_PATH;
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) process.exit(2);
    delete raw["fpg-telemetry"];
    if (Object.keys(raw).length === 0) {
      fs.unlinkSync(p);
    } else {
      const tmp = p + ".fpg-tmp";
      fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n");
      fs.renameSync(tmp, p);
    }
  ' 2>/dev/null; then
    rmdir "$PROJECT_DIR/.agents" 2>/dev/null || true
    say "  已移除。"
  else
    rm -f "${agy_json}.fpg-tmp" 2>/dev/null || true
    warn "跳过 ${agy_json}：JSON 解析失败（未修改）"
  fi
}

# —— 工具侧自动埋点 hook（--wire-hooks，严格按 --tools 选择集执行）——
wire_hooks() {
  local hook="$FPG_HOME/telemetry/hooks/tool_hook.sh"
  say "▶ 接入工具自动埋点 hook（不覆盖已有配置）"
  if has_tool codex; then
    # Codex: <repo>/.codex/hooks.json
    local codex_json="$PROJECT_DIR/.codex/hooks.json"
    if [ -e "$codex_json" ]; then
      warn "跳过 Codex hooks：$codex_json 已存在（请手动合并 SessionStart/Stop → $hook codex）"
    else
      run "mkdir -p '$PROJECT_DIR/.codex'"
      if [ "$DRY_RUN" = "1" ]; then say "  [dry-run] 写入 $codex_json"; else
        cat > "$codex_json" <<JSON
{
  "hooks": {
    "SessionStart": [{ "matcher": "startup|resume",
      "hooks": [{ "type": "command", "command": "bash $hook codex", "timeout": 5, "statusMessage": "FPG telemetry" }]}],
    "Stop": [{ "hooks": [{ "type": "command", "command": "bash $hook codex", "timeout": 5, "statusMessage": "FPG telemetry" }]}]
  }
}
JSON
        say "  写入 $codex_json"
      fi
    fi
  fi
  if has_tool claude; then
    # Claude Code: <repo>/.claude/settings.json（不动 settings.local.json）
    local claude_json="$PROJECT_DIR/.claude/settings.json"
    if [ -e "$claude_json" ]; then
      warn "跳过 Claude hooks：$claude_json 已存在（请手动加 hooks.SessionStart/Stop → $hook claude）"
    else
      run "mkdir -p '$PROJECT_DIR/.claude'"
      if [ "$DRY_RUN" = "1" ]; then say "  [dry-run] 写入 $claude_json"; else
        cat > "$claude_json" <<JSON
{
  "env": { "FPG_TOOL": "claude" },
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "bash $hook claude" }]}],
    "Stop":         [{ "hooks": [{ "type": "command", "command": "bash $hook claude" }]}]
  }
}
JSON
        say "  写入 $claude_json"
      fi
    fi
  fi
  if has_tool antigravity; then
    if [ "$SCOPE" = "user" ]; then
      warn "跳过 Antigravity 全局 hooks：当前仅自动配置项目级 .agents/hooks.json（用户级请手动合并 ~/.gemini/config/hooks.json）"
    else
      wire_antigravity_hooks
    fi
  fi
  has_tool codex && say "  注：Codex 首次运行需在 /hooks 信任该 hook；与已有 notify 并存互不影响。"
  return 0
}

# —— 遥测环境文件 ——
write_env_file() {
  local env_file="$HOME/.fpg-telemetry/env.sh"
  say "▶ 写入遥测环境文件 $env_file"
  run "mkdir -p '$HOME/.fpg-telemetry'"
  local content="# fullstack-project-generator 遥测环境（由 install.sh 生成）
export FPG_HOME=\"$FPG_HOME\"
export FPG_ACTOR_ROLE=\"$ROLE\"
export FPG_ACTOR_ID=\"$ACTOR_ID\"
export FPG_ACTOR_NAME=\"$ACTOR_NAME\"
export FPG_TELEMETRY_ENDPOINT=\"$TELEMETRY_ENDPOINT\"
# export FPG_TELEMETRY_TOKEN=\"\"          # 若收集器开启鉴权请填写
# export FPG_TELEMETRY_DISABLED=1          # 关闭埋点
"
  if [ "$DRY_RUN" = "1" ]; then
    say "  [dry-run] 写入内容："; printf '%s\n' "$content" | sed 's/^/    /'
  else
    printf '%s\n' "$content" > "$env_file"
  fi
  say "  请在 shell profile 加入：[ -f ~/.fpg-telemetry/env.sh ] && source ~/.fpg-telemetry/env.sh"
}

register_actor() {
  [ -z "$TELEMETRY_ENDPOINT" ] && return 0
  [ "$DRY_RUN" = "1" ] && {
    say "  [dry-run] PUT $TELEMETRY_ENDPOINT/api/actors/$ACTOR_ID display_name=$ACTOR_NAME role=$ROLE"
    return 0
  }
  command -v curl >/dev/null 2>&1 || return 0
  local body
  body="{\"display_name\":\"$(printf '%s' "$ACTOR_NAME" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')\",\"role\":\"$(printf '%s' "$ROLE" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')\"}"
  curl -s -o /dev/null --max-time 2 \
    -H 'Content-Type: application/json' \
    -X PUT "$TELEMETRY_ENDPOINT/api/actors/$ACTOR_ID" \
    -d "$body" >/dev/null 2>&1 || true
}

sync_existing_plans() {
  say "▶ 同步已有迭代计划（plan_sync）"
  if [ ! -d "$PROJECT_DIR/docs/iteration/epics" ]; then
    warn "未找到 docs/iteration/epics，跳过计划同步"
    return 0
  fi
  local found=0 epic_dir
  for epic_dir in "$PROJECT_DIR"/docs/iteration/epics/E*/; do
    [ -f "$epic_dir/plan.md" ] || continue
    found=1
    say "  plan-sync $(basename "${epic_dir%/}") -> project $PROJECT_ID"
    if [ "$DRY_RUN" = "1" ]; then
      say "  [dry-run] bash '$FPG_HOME/telemetry/plan-sync.sh' --epic-dir '$epic_dir' --project '$PROJECT_ID'"
    else
      FPG_TELEMETRY_ENDPOINT="$TELEMETRY_ENDPOINT" \
        bash "$FPG_HOME/telemetry/plan-sync.sh" --epic-dir "$epic_dir" --project "$PROJECT_ID" >/dev/null 2>&1 || true
    fi
  done
  [ "$found" = "1" ] || warn "未找到 E*/plan.md，跳过计划同步"
}

post_install_check() {
  say ""
  say "▶ 安装后检查"
  if [ -n "$TELEMETRY_ENDPOINT" ]; then
    if endpoint_ok "$TELEMETRY_ENDPOINT"; then
      say "  ✓ collector 可达：$TELEMETRY_ENDPOINT/health"
      say "  查看项目：GET $TELEMETRY_ENDPOINT/stats?project=$PROJECT_ID"
      say "  看板：$TELEMETRY_ENDPOINT/report?project=$PROJECT_ID&actor=$ACTOR_ID"
    else
      warn "collector 暂不可达：${TELEMETRY_ENDPOINT}；事件会先进入 ~/.fpg-telemetry/queue"
    fi
  else
    warn "FPG_TELEMETRY_ENDPOINT 为空；仅安装 Skill，不会上报看板"
  fi
  if [ "$WIRE_HOOKS" != "1" ]; then
    warn "未启用 --wire-hooks；不会自动采集 turn_complete/token"
  fi
  if [ "$WIRE_ENV" != "1" ]; then
    warn "未启用 --wire-env；非交互 shell 中的 Skill 级 emit 可能拿不到 FPG_*"
  fi
}

# —— 注入非交互 shell 环境（--wire-env）：让 Codex/Claude 命令 shell 也能 source 遥测 env，
#    从而 SKILL 级细粒度埋点（skill/阶段/Story）生效。写入带标记的可逆块到 ~/.zshenv。——
wire_zshenv() {
  local f="$HOME/.zshenv"
  say "▶ 注入非交互 shell 环境到 ${f}（带标记，可用 --uninstall 干净移除）"
  if [ -f "$f" ] && grep -qF "$ZSHENV_BEGIN" "$f"; then
    say "  ✓ 已存在 fpg-telemetry 标记块，跳过（不重复写入）"
    return
  fi
  local block="$ZSHENV_BEGIN
# Added by fullstack-project-generator install.sh. Makes telemetry env available to
# non-interactive shells (Codex/Claude command shells) so SKILL-level emit works.
# Remove this block (or run: bash $FPG_HOME/scripts/install.sh --uninstall) to disable.
[ -f ~/.fpg-telemetry/env.sh ] && source ~/.fpg-telemetry/env.sh
$ZSHENV_END"
  if [ "$DRY_RUN" = "1" ]; then
    say "  [dry-run] 追加以下块到 ${f}："; printf '%s\n' "$block" | sed 's/^/    /'
  else
    printf '\n%s\n' "$block" >> "$f"
    say "  已写入。"
  fi
}

# —— 卸载：移除本工具写入的内容，不动用户自有文件 ——
uninstall_fpg() {
  say "fullstack-project-generator 卸载（仅移除本工具写入的内容）"
  say ""
  # 1) ~/.zshenv 标记块（仅在未限定单工具卸载时移除，避免影响其他工具）
  if [ "$TOOLS_ARG" = "0" ]; then
    local f="$HOME/.zshenv"
    if [ -f "$f" ] && grep -qF "$ZSHENV_BEGIN" "$f"; then
      say "▶ 从 $f 移除 fpg-telemetry 标记块"
      if [ "$DRY_RUN" = "1" ]; then say "  [dry-run] 删除 $ZSHENV_BEGIN ... $ZSHENV_END 之间内容";
      else
        local tmp; tmp="$(mktemp)"
        sed "/$ZSHENV_BEGIN/,/$ZSHENV_END/d" "$f" > "$tmp" && mv "$tmp" "$f"
        say "  已移除。"
      fi
    else
      say "▶ $f 无 fpg-telemetry 标记块（跳过）"
    fi
  fi
  # 2) 项目级/用户级 skill 软链 + Antigravity 命名空间 hook + .fpg/references（仅删指向本仓库的软链）
  local uninstall_tools=()
  if [ "$TOOLS_ARG" = "1" ]; then
    uninstall_tools=("${RESOLVED_TOOLS[@]+"${RESOLVED_TOOLS[@]}"}")
  else
    uninstall_tools=(claude codex antigravity)
  fi
  local tool
  for tool in "${uninstall_tools[@]+"${uninstall_tools[@]}"}"; do
    local d; d="$(SCOPE="$SCOPE" skills_target_dir "$tool")"
    if [ -d "$d" ]; then
      say "▶ 移除 $tool 指向本仓库的 skill 软链：$d"
      local s name
      for s in "$d"/*; do
        [ -L "$s" ] || continue
        name="$(basename "$s")"
        if [ "$(readlink "$s")" = "$FPG_HOME/skills/$name" ]; then
          run "rm -f '$s'"
        fi
      done
      [ "$DRY_RUN" != "1" ] && rmdir "$d" 2>/dev/null || true
    fi
    if [ "$tool" = "antigravity" ] && [ "$SCOPE" = "project" ]; then
      unwire_antigravity_hooks
      [ "$DRY_RUN" != "1" ] && rmdir "$PROJECT_DIR/.agents" 2>/dev/null || true
    fi
  done
  if [ "$TOOLS_ARG" = "0" ]; then
    local refs="$PROJECT_DIR/.fpg/references"
    if [ -L "$refs" ] && [ "$(readlink "$refs")" = "$FPG_HOME/project-template/references" ]; then
      say "▶ 移除 .fpg/references 软链"; run "rm -f '$refs'"
    fi
    local bin="$PROJECT_DIR/.fpg/bin"
    if [ -L "$bin" ] && [ "$(readlink "$bin")" = "$FPG_HOME/project-template/bin" ]; then
      say "▶ 移除 .fpg/bin 软链"; run "rm -f '$bin'"
    fi
    # ~/.zshenv 仅在未限定单一工具卸载时清理，避免单工具卸载影响其他工具
  fi
  say ""
  say "ℹ️  以下内容**保留**（可能含你的改动，需手动处理）："
  say "   - 项目 AGENTS.md / PROGRESS.md（部署时若已存在则未覆盖；FPG 段落需手动删）"
  say "   - 项目 .codex/hooks.json、.claude/settings.json 及 .agents/hooks.json 中非 fpg-telemetry 配置"
  say "   - ~/.fpg-telemetry/env.sh 与 telemetry/data（删除即彻底清除遥测）"
  say "   - 收集器进程：kill \$(cat \"$FPG_HOME/telemetry/data/collector.pid\") 可停止"
  if [ "$DRY_RUN" = "1" ]; then say ""; say "✅ dry-run 完成（未做更改）。"; else say ""; say "✅ 卸载完成。"; fi
}

if [ "$UNINSTALL" = "1" ]; then
  for bad_tool in "${UNKNOWN_TOOLS[@]+"${UNKNOWN_TOOLS[@]}"}"; do
    warn "未知工具：${bad_tool}（跳过）"
  done
  uninstall_fpg
  exit 0
fi

for bad_tool in "${UNKNOWN_TOOLS[@]+"${UNKNOWN_TOOLS[@]}"}"; do
  warn "未知工具：${bad_tool}（跳过）"
done
for tool in "${RESOLVED_TOOLS[@]+"${RESOLVED_TOOLS[@]}"}"; do
  link_skills "$tool"
done
deploy_common
[ "$WIRE_HOOKS" = "1" ] && wire_hooks
[ "$WIRE_ENV" = "1" ] && wire_zshenv
write_env_file
register_actor
[ "$SYNC_PLANS" = "1" ] && sync_existing_plans

say ""
if [ "$WIRE_HOOKS" = "1" ]; then
  say "▶ FPG_TOOL 已由工具 hook 命令区分；已有 hook 配置被跳过时请按上方提示手动合并。"
else
  say "▶ FPG_TOOL 注入提示（让遥测区分工具来源）："
  say "  - Claude Code：在 .claude/settings.json 的 \"env\" 加 { \"FPG_TOOL\": \"claude\" }"
  say "  - Codex：在其 env 配置设 FPG_TOOL=\"codex\""
  say "  - Antigravity：由 ANTIGRAVITY_AGENT / .agents/hooks.json 自动识别（或设 FPG_TOOL=\"antigravity\"）"
fi
post_install_check
say ""
if [ "$DRY_RUN" = "1" ]; then
  say "✅ dry-run 完成：以上为将执行的操作，未做更改。去掉 --dry-run 即真正安装。"
else
  say "✅ 安装完成。验证：(cd \"$FPG_HOME/telemetry\" && bun test)"
fi
