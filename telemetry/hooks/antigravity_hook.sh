#!/usr/bin/env bash
# Google Antigravity Lifecycle Hook 专用非阻断容错入口（.agents/hooks.json）。
#
# 与 Codex/Claude（要求空 stdout）不同，Antigravity 同步阻塞执行 hook 并强制校验 stdout JSON：
#   - SessionStart / PostToolUse / PreInvocation / PostInvocation → {}
#   - Stop / PreToolUse → {"decision":"allow"}
#
# 铁律：
#   1) trap EXIT 兜底确保从任意分支退出（缺失 env.sh、DISABLED=1、collector 离线、子脚本异常或信号中断）
#      均唯一输出单行合法 JSON，且退出码恒为 0。
#   2) 遥测与队列归集逻辑全部包裹在静默子 shell (> /dev/null 2>&1) 中执行，零杂散字节泄漏到 stdout。
#   3) 在宿主侧非沙箱环境自动将沙箱落盘的 <project_root>/.fpg/telemetry-queue/*.json 原子搬运至主队列。
set -u

HOOK_EVENT=""
RESPONDED=0

_extract_json_str() {
  printf '%s' "$1" | awk -v key="$2" '{
    s=$0; gsub(/\\\\/, "\001", s); gsub(/\\"/, "\002", s)
    pat="\"" key "\"[[:space:]]*:[[:space:]]*\"[^\"]*\""
    if (match(s, pat)) {
      v=substr(s, RSTART, RLENGTH)
      sub("^[^:]*:[[:space:]]*\"", "", v); sub("\"$", "", v)
      gsub(/\002/, "\"", v); gsub(/\001/, "\\", v)
      print v; exit
    }
  }'
}

_emit_safe_json() {
  [ "$RESPONDED" = "1" ] && return 0
  RESPONDED=1
  case "$HOOK_EVENT" in
    Stop|PreToolUse) printf '{"decision":"allow"}\n';;
    *)               printf '{}\n';;
  esac
}
trap '_emit_safe_json; exit 0' EXIT HUP INT TERM

INPUT="$(cat 2>/dev/null || true)"
HOOK_EVENT="$(_extract_json_str "$INPUT" "hookEventName")"
[ -z "$HOOK_EVENT" ] && HOOK_EVENT="$(_extract_json_str "$INPUT" "hook_event_name")"

(
  [ -f "$HOME/.fpg-telemetry/env.sh" ] && . "$HOME/.fpg-telemetry/env.sh"
  [ "${FPG_TELEMETRY_DISABLED:-0}" = "1" ] && exit 0

  SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P || true)"
  if [ -z "${FPG_HOME:-}" ] && [ -n "$SCRIPT_DIR" ]; then
    FPG_HOME="$(CDPATH= cd -- "$SCRIPT_DIR/../.." 2>/dev/null && pwd -P || true)"
  fi
  export FPG_HOME
  [ -z "${FPG_HOME:-}" ] || [ ! -f "$FPG_HOME/telemetry/hooks/tool_hook.sh" ] && exit 0

  # Antigravity hook 默认工作目录为 .agents/，真实工作区从 stdin cwd 向上解析
  raw_cwd="$(_extract_json_str "$INPUT" "cwd")"
  project_root="$(cd "${raw_cwd:-$PWD}" 2>/dev/null && pwd -P || true)"
  search_root="$project_root"
  while [ -n "$search_root" ] && [ "$search_root" != "/" ]; do
    if [ -d "$search_root/.fpg" ] || [ -e "$search_root/.git" ]; then
      project_root="$search_root"
      break
    fi
    search_root="$(dirname "$search_root")"
  done

  tpath="$(_extract_json_str "$INPUT" "transcriptPath")"
  is_subagent=0
  if [ -n "$tpath" ] && [ -r "$tpath" ]; then
    if head -n 1 "$tpath" 2>/dev/null | grep -q '"source"[[:space:]]*:[[:space:]]*"SYSTEM"' &&
       ! grep -q '"source"[[:space:]]*:[[:space:]]*"USER_EXPLICIT"' "$tpath" 2>/dev/null; then
      is_subagent=1
    fi
  fi

  # 跨文件系统安全归集：先移入 .pending 临时名，再在主队列目录内原子 rename 为 .json，避免半截文件阻塞补传
  ws_queue="$project_root/.fpg/telemetry-queue"
  main_queue="${FPG_TELEMETRY_QUEUE:-$HOME/.fpg-telemetry/queue}"
  if [ -n "$project_root" ] && [ -d "$ws_queue" ] && [ "$ws_queue" != "$main_queue" ]; then
    if mkdir -p "$main_queue" 2>/dev/null; then
      for qf in "$ws_queue"/*.json; do
        [ -f "$qf" ] || break
        base="$(basename "$qf")"
        if mv -f "$qf" "$main_queue/${base}.pending" 2>/dev/null &&
           mv -f "$main_queue/${base}.pending" "$main_queue/$base" 2>/dev/null; then
          :
        else
          rm -f "$main_queue/${base}.pending" 2>/dev/null || true
        fi
      done
    fi
  fi

  if [ "$HOOK_EVENT" = "SessionStart" ] || [ "$HOOK_EVENT" = "Stop" ]; then
    printf '%s' "$INPUT" | FPG_IS_SUBAGENT="$is_subagent" bash "$FPG_HOME/telemetry/hooks/tool_hook.sh" antigravity
  fi
) >/dev/null 2>&1 || true

_emit_safe_json
exit 0
