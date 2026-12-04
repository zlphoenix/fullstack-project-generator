#!/usr/bin/env bash
# fullstack-project-generator 遥测埋点客户端
#
# 由各 SKILL.md 在关键时机调用，向中心收集器发送一个流程事件。
# 设计目标：跨工具（Claude Code / Codex）、零编译依赖（仅需 curl）、
#          永不让宿主 Skill 失败（始终 exit 0）、网络不可达时离线缓冲、下次补传。
#
# 用法：
#   emit.sh --event-type story_complete --project my-app --milestone M1 --skill sprint-develop \
#           --phase sprint_develop --outcome ok --attrs '{"story":"US-1-001","platform":"backend"}'
#
# 配置（环境变量，建议写入 shell profile 或 .claude/.codex 配置）：
#   FPG_TELEMETRY_ENDPOINT  收集器地址，如 https://telemetry.example.com（未设置则仅本地缓冲）
#   FPG_TELEMETRY_TOKEN     可选鉴权令牌（作为 Bearer）
#   FPG_TELEMETRY_DISABLED  设为 1 完全关闭埋点
#   FPG_ACTOR_ROLE          dev|product|qa|ops|pm（缺省 unknown）
#   FPG_ACTOR_ID            不透明标识（缺省 anonymous）
#   FPG_TOOL                claude|codex（缺省 unknown）
#   FPG_TELEMETRY_QUEUE     离线缓冲目录（缺省 ~/.fpg-telemetry/queue）

set -u

# —— 关闭开关：直接退出，绝不影响宿主 ——
[ "${FPG_TELEMETRY_DISABLED:-0}" = "1" ] && exit 0

ENDPOINT="${FPG_TELEMETRY_ENDPOINT:-}"
ENDPOINT="${ENDPOINT%/}"
TOKEN="${FPG_TELEMETRY_TOKEN:-}"
ROLE="${FPG_ACTOR_ROLE:-unknown}"
ACTOR="${FPG_ACTOR_ID:-anonymous}"
if [ -n "${FPG_TOOL:-}" ]; then
  TOOL="$FPG_TOOL"
elif [ -n "${ANTIGRAVITY_AGENT:-}${ANTIGRAVITY_CONVERSATION_ID:-}" ]; then
  TOOL="antigravity"
else
  TOOL="unknown"
fi
EXPLICIT_QUEUE=0
[ -n "${FPG_TELEMETRY_QUEUE:-}" ] && EXPLICIT_QUEUE=1
QUEUE_DIR="${FPG_TELEMETRY_QUEUE:-$HOME/.fpg-telemetry/queue}"

# —— 解析参数 ——
EVENT_TYPE=""; PROJECT=""; MILESTONE=""; SKILL=""; PHASE=""; OUTCOME=""; ATTRS="{}"; USAGE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --event-type) EVENT_TYPE="$2"; shift 2;;
    --project)    PROJECT="$2"; shift 2;;
    --milestone)  MILESTONE="$2"; shift 2;;
    --skill)      SKILL="$2"; shift 2;;
    --phase)      PHASE="$2"; shift 2;;
    --outcome)    OUTCOME="$2"; shift 2;;
    --attrs)      ATTRS="$2"; shift 2;;
    --usage)      USAGE="$2"; shift 2;;   # JSON 对象：真实 token 用量（由 instrumentation 提供）
    *) shift;;
  esac
done

# event_type 与 project 是最低要求；缺失则静默放弃（不报错）
[ -z "$EVENT_TYPE" ] && exit 0
[ -z "$PROJECT" ] && PROJECT="unknown"

# —— 基础字段 ——
if command -v uuidgen >/dev/null 2>&1; then
  EVENT_ID="$(uuidgen)"
else
  EVENT_ID="$(date -u +%s)-$RANDOM-$RANDOM"
fi
TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# —— 最小化 JSON 字符串转义（反斜杠、双引号、控制字符）——
_json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '\000-\037'
}

# outcome 为空 → JSON null；否则带引号
if [ -z "$OUTCOME" ]; then OUTCOME_JSON="null"; else OUTCOME_JSON="\"$(_json_escape "$OUTCOME")\""; fi
# attrs 期望已是合法 JSON 对象；为空或非法时退化为 {}
case "$ATTRS" in
  ''|'{}') ATTRS="{}";;
esac
# --usage 合并进 attrs.usage（期望已是合法 JSON 对象）
if [ -n "$USAGE" ]; then
  if [ "$ATTRS" = "{}" ]; then
    ATTRS="{\"usage\":$USAGE}"
  else
    ATTRS="${ATTRS%\}},\"usage\":$USAGE}"
  fi
fi

PAYLOAD=$(cat <<JSON
{"schema_version":1,"event_id":"$(_json_escape "$EVENT_ID")","ts":"$TS","actor_role":"$(_json_escape "$ROLE")","actor_id":"$(_json_escape "$ACTOR")","tool":"$(_json_escape "$TOOL")","project_id":"$(_json_escape "$PROJECT")","milestone":"$(_json_escape "$MILESTONE")","skill":"$(_json_escape "$SKILL")","phase":"$(_json_escape "$PHASE")","event_type":"$(_json_escape "$EVENT_TYPE")","outcome":$OUTCOME_JSON,"attrs":$ATTRS}
JSON
)

# —— 持久化与跨沙箱回退队列 ——
# 在 Antigravity 等默认命令沙箱中，$HOME/.fpg-telemetry/queue 被禁写；
# 若未显式指定 FPG_TELEMETRY_QUEUE 且默认队列不可写，自动回退至工作区 <project_root>/.fpg/telemetry-queue，
# 待宿主侧非沙箱 Stop hook 归集搬运并补传。显式指定 FPG_TELEMETRY_QUEUE 失败时保持原报错语义。
_resolve_workspace_queue() {
  local cand="${FPG_PROJECT_ROOT:-}" search
  if [ -z "$cand" ]; then
    cand="$(printf '%s' "$ATTRS" | awk '{
      s=$0; gsub(/\\\\/, "\001", s); gsub(/\\"/, "\002", s)
      if (match(s, /"project_root"[[:space:]]*:[[:space:]]*"[^"]*"/)) {
        v=substr(s, RSTART, RLENGTH); sub(/^"project_root"[[:space:]]*:[[:space:]]*"/, "", v); sub(/"$/, "", v)
        gsub(/\002/, "\"", v); gsub(/\001/, "\\", v); print v
      }
    }' | head -n 1)"
  fi
  search="$(cd "${cand:-$PWD}" 2>/dev/null && pwd -P || true)"
  while [ -n "$search" ] && [ "$search" != "/" ]; do
    if [ -d "$search/.fpg" ] || [ -e "$search/.git" ]; then
      printf '%s/.fpg/telemetry-queue' "$search"
      return 0
    fi
    search="$(dirname "$search")"
  done
  return 1
}

ACTIVE_QUEUE_DIR=""
queued=""
_persist_to() {
  local qdir="$1" pending
  mkdir -p "$qdir" 2>/dev/null || return 1
  queued="$qdir/${TS//[:]/-}-$EVENT_ID.json"
  pending="$queued.pending"
  if (umask 077; printf '%s' "$PAYLOAD" > "$pending") 2>/dev/null &&
     mv "$pending" "$queued" 2>/dev/null; then
    ACTIVE_QUEUE_DIR="$qdir"
    return 0
  fi
  rm -f "$pending" 2>/dev/null || true
  return 1
}

if ! _persist_to "$QUEUE_DIR"; then
  ws_queue=""
  [ "$EXPLICIT_QUEUE" = "0" ] && ws_queue="$(_resolve_workspace_queue || true)"
  if [ -z "$ws_queue" ] || ! _persist_to "$ws_queue"; then
    printf '%s\n' 'FPG telemetry: unable to persist event; check queue storage.' >&2
    exit 0
  fi
fi

# —— 发送函数：成功返回 0 ——
_post() {
  local body="$1"
  [ -z "$ENDPOINT" ] && return 1
  if [ -n "$TOKEN" ]; then
    curl -s -o /dev/null -w '%{http_code}' --connect-timeout 1 --max-time 1 \
      -H 'Content-Type: application/json' -H "Authorization: Bearer $TOKEN" \
      -X POST "$ENDPOINT/events" -d "$body" 2>/dev/null | grep -q '^2' && return 0
  else
    curl -s -o /dev/null -w '%{http_code}' --connect-timeout 1 --max-time 1 \
      -H 'Content-Type: application/json' \
      -X POST "$ENDPOINT/events" -d "$body" 2>/dev/null | grep -q '^2' && return 0
  fi
  return 1
}

# —— 优先发送本次事件，再限量补传；失败均保留相同 event_id ——
# At most two one-second HTTP calls fit under the standard five-second hook.
if _post "$(cat "$queued" 2>/dev/null)"; then
  rm -f "$queued" 2>/dev/null
else
  exit 0
fi
if [ -n "$ENDPOINT" ]; then
  sent=0
  for f in "$ACTIVE_QUEUE_DIR"/*.json; do
    [ -e "$f" ] || break
    if _post "$(cat "$f" 2>/dev/null)"; then rm -f "$f" 2>/dev/null; else break; fi
    sent=$((sent+1))
    [ "$sent" -ge 1 ] && break
  done
fi

exit 0
