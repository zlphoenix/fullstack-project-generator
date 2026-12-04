#!/usr/bin/env bash
# 统一工具 hook → FPG 遥测（Codex Hooks 与 Claude Code hooks 通用）。
# 自动在会话开始 / 每个回合结束时上报，不依赖模型在 SKILL 里自觉调用 emit。
#
# 用法（在工具 hook 配置的 command 里）：
#   bash /ABS/PATH/telemetry/hooks/tool_hook.sh codex      # Codex
#   bash /ABS/PATH/telemetry/hooks/tool_hook.sh claude     # Claude Code
#
# 两个工具都通过 STDIN 传 JSON（字段近似）：
#   {"hook_event_name":"Stop"|"SessionStart"|"SubagentStop", "cwd":"...", "session_id":"...", "turn_id":"..."}
#
# 自动附带（instrumentation，模型零参与）：
#   1. token 用量：Codex 从会话 rollout JSONL 提取真实累计/回合 token（codex_usage.sh）；
#      Claude Code 从 transcript 读取并按消息 ID 去重。
#   2. E/S/T 归因：读 <cwd>/.fpg/current-task 标记文件（k=v 每行，由 Skill 每回合写，Stop 采集后清理），
#      epic/sprint/task/story/platform 进 attrs；skill/phase/milestone 覆盖事件同名字段。
#
# 铁律：永不阻断工具——始终 exit 0、快速、失败静默、无 stdout（避免被当作决策输出）。
set -u

# 自带环境：hook 进程不一定继承到 shell profile，从安装生成的 env 文件加载
[ -f "$HOME/.fpg-telemetry/env.sh" ] && . "$HOME/.fpg-telemetry/env.sh" 2>/dev/null
export FPG_TOOL="${1:-${FPG_TOOL:-unknown}}"
[ -z "${FPG_HOME:-}" ] && exit 0                      # 未安装遥测 → 静默退出
[ "${FPG_TELEMETRY_DISABLED:-0}" = "1" ] && exit 0

input=$(cat 2>/dev/null)
# 屏蔽字符串内转义引号后再提取 JSON 字段，避免 lastUserInput 中的转义 JSON 伪造 hookEventName/cwd
_field() {
  printf '%s' "$input" | awk -v key="$1" '{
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
_num_field() {
  printf '%s' "$input" | awk -v key="$1" '{
    s=$0; gsub(/\\\\/, "\001", s); gsub(/\\"/, "\002", s)
    gsub(/"[^"]*"/, "\"\"", s)
    pat="\"" key "\"[[:space:]]*:[[:space:]]*[0-9]+"
    if (match(s, pat)) {
      v=substr(s, RSTART, RLENGTH); sub("^[^:]*:[[:space:]]*", "", v)
      print v; exit
    }
  }'
}
ev=$(_field hook_event_name)
[ -z "$ev" ] && ev=$(_field hookEventName)
cwd=$(_field cwd)
turnid=$(_field turn_id)
if [ -z "$turnid" ]; then
  exec_num=$(_num_field executionNum)
  [ -n "$exec_num" ] && turnid="exec-$exec_num"
fi
sessid=$(_field session_id)
[ -z "$sessid" ] && sessid=$(_field conversationId)
tpath=$(_field transcript_path)
[ -z "$tpath" ] && tpath=$(_field transcriptPath)
# Resolve the nearest project boundary, including nested repositories/worktrees.
project_root="$(cd "${cwd:-$PWD}" 2>/dev/null && pwd -P)"
search_root="$project_root"
while [ -n "$search_root" ] && [ "$search_root" != / ]; do
  if [ -d "$search_root/.fpg" ] || [ -e "$search_root/.git" ]; then
    project_root="$search_root"
    break
  fi
  search_root="$(dirname "$search_root")"
done
proj="${FPG_PROJECT:-$(basename "$project_root")}"

case "$ev" in
  SessionStart)       etype="session_start";;
  Stop)              etype="turn_complete";;
  # SubagentStop carries parent session/transcript in several hosts. Counting
  # that as another parent turn can double count and consume its attribution.
  *)                  exit 0;;
esac

# —— E/S/T 归因标记（Skill 写入，hook 附带）——
_clean() { printf '%s' "$1" | tr -d '\000-\037"\\' ; }
_attr() { attrs_extra="$attrs_extra,\"$1\":\"$(_clean "$2")\""; }
_is_epic_id() { printf '%s' "$1" | grep -Eq '^E[0-9][0-9][0-9]$'; }
_is_sprint_id() { printf '%s' "$1" | grep -Eq '^S[0-9][0-9][0-9]$'; }
_is_task_id() { printf '%s' "$1" | grep -Eq '^T[0-9][0-9][0-9]$'; }
_table_has_id() { [ -f "$1" ] && grep -Eq "^[|][[:space:]]*$2[[:space:]]*[|]" "$1" 2>/dev/null; }

_project_file() {
  local rel="$1" abs real_project real_file
  [ -n "$rel" ] || return 1
  case "$rel" in
    /*) abs="$rel";;
    *) abs="$project_root/$rel";;
  esac
  [ -f "$abs" ] || return 1
  real_project="$(cd "$project_root" 2>/dev/null && pwd -P)" || return 1
  real_file="$(cd "$(dirname "$abs")" 2>/dev/null && pwd -P)/$(basename "$abs")" || return 1
  case "$real_file" in
    "$real_project"/*) printf '%s' "$real_file";;
    *) return 1;;
  esac
}

_find_epic_plan() {
  local f
  f="$(_project_file "$m_epic_path" 2>/dev/null || true)"
  [ -n "$f" ] && { printf '%s' "$f"; return; }
  for f in "$project_root"/docs/iteration/epics/"$m_epic"-*/plan.md; do
    [ -f "$f" ] && { printf '%s' "$f"; return; }
  done
}

_find_sprint_plan() {
  local f
  f="$(_project_file "$m_sprint_path" 2>/dev/null || true)"
  [ -n "$f" ] && { printf '%s' "$f"; return; }
  for f in "$project_root"/docs/iteration/epics/"$m_epic"-*/sprints/"$m_sprint"-*/plan.md; do
    [ -f "$f" ] && { printf '%s' "$f"; return; }
  done
}

attrs_extra=""
m_skill="${FPG_SKILL:-}"; m_phase="turn"; m_milestone="${FPG_MILESTONE:-}"
m_epic=""; m_sprint=""; m_task=""; m_story=""; m_platform=""
m_epic_name=""; m_sprint_name=""; m_task_name=""
m_epic_path=""; m_sprint_path=""; m_task_path=""
is_subagent="${FPG_IS_SUBAGENT:-0}"
if [ "$is_subagent" != "1" ] && [ "$FPG_TOOL" = "antigravity" ] && [ -n "$tpath" ] && [ -r "$tpath" ]; then
  if head -n 1 "$tpath" 2>/dev/null | grep -q '"source"[[:space:]]*:[[:space:]]*"SYSTEM"' &&
     ! grep -q '"source"[[:space:]]*:[[:space:]]*"USER_EXPLICIT"' "$tpath" 2>/dev/null; then
    is_subagent=1
  fi
fi

marker="$project_root/.fpg/current-task"
marker_snapshot=$(cat "$marker" 2>/dev/null || true)
marker_owned=1
marker_session=$(sed -n 's/^session_id=//p' "$marker" 2>/dev/null | head -n 1)
[ -n "$marker_session" ] && [ "$marker_session" != "$sessid" ] && marker_owned=0
# Antigravity 并行 Subagent 不得清理或冒领未显式绑定给该 Subagent 的主会话归因标记
[ "$is_subagent" = "1" ] && [ -z "$marker_session" ] && marker_owned=0
# A marker belongs to one observed turn. Skills leave it for Stop to consume.
[ "$etype" = session_start ] && [ "$marker_owned" = 1 ] && rm -f "$marker" 2>/dev/null
[ -n "$project_root" ] && _attr "project_root" "$project_root"
[ "$is_subagent" = "1" ] && _attr "is_subagent" "true"
if [ -f "$marker" ] && [ "$marker_owned" = 1 ]; then
  while IFS='=' read -r k v; do
    [ -z "$k" ] && continue
    v=$(_clean "$v")
    case "$k" in
      skill)     m_skill="$v";;
      phase)     m_phase="$v";;
      milestone) m_milestone="$v";;
      epic)       m_epic="$v";;
      sprint)     m_sprint="$v";;
      task)       m_task="$v";;
      story)      m_story="$v";;
      platform)   m_platform="$v";;
      epic_name)  m_epic_name="$v";;
      sprint_name) m_sprint_name="$v";;
      task_name)  m_task_name="$v";;
      epic_path)  m_epic_path="$v";;
      sprint_path) m_sprint_path="$v";;
      task_path)  m_task_path="$v";;
    esac
  done < "$marker"

  attribution_error=""
  epic_plan=""; sprint_plan=""
  if [ -n "$m_epic" ] && ! _is_epic_id "$m_epic"; then
    attribution_error="epic must match E###: $m_epic"
  elif [ -n "$m_sprint" ] && ! _is_sprint_id "$m_sprint"; then
    attribution_error="sprint must match S###: $m_sprint"
  elif [ -n "$m_task" ] && ! _is_task_id "$m_task"; then
    attribution_error="task must match T###: $m_task"
  elif [ -n "$m_epic" ]; then
    epic_plan="$(_find_epic_plan 2>/dev/null || true)"
    if [ -z "$epic_plan" ]; then
      attribution_error="epic plan not found: $m_epic"
    elif [ -n "$m_sprint" ]; then
      sprint_plan="$(_find_sprint_plan 2>/dev/null || true)"
      if [ -z "$sprint_plan" ]; then
        attribution_error="sprint plan not found: $m_epic/$m_sprint"
      elif ! _table_has_id "$epic_plan" "$m_sprint"; then
        attribution_error="sprint not listed in epic plan: $m_sprint"
      elif [ -n "$m_task" ] && ! _table_has_id "$sprint_plan" "$m_task"; then
        attribution_error="task not listed in sprint plan: $m_task"
      fi
    fi
  fi

  if [ -n "$attribution_error" ]; then
    _attr "attribution_error" "$attribution_error"
    _attr "attribution_valid" "false"
  else
    [ -n "$m_epic" ] && _attr "epic" "$m_epic"
    [ -n "$m_sprint" ] && _attr "sprint" "$m_sprint"
    [ -n "$m_task" ] && _attr "task" "$m_task"
    [ -n "$m_story" ] && _attr "story" "$m_story"
    [ -n "$m_platform" ] && _attr "platform" "$m_platform"
    [ -n "$m_epic_name" ] && _attr "epic_name" "$m_epic_name"
    [ -n "$m_sprint_name" ] && _attr "sprint_name" "$m_sprint_name"
    [ -n "$m_task_name" ] && _attr "task_name" "$m_task_name"
    [ -n "$m_epic_path" ] && _attr "epic_path" "$m_epic_path"
    [ -n "$m_sprint_path" ] && _attr "sprint_path" "$m_sprint_path"
    [ -n "$m_task_path" ] && _attr "task_path" "$m_task_path"
  fi
else
  if [ "$marker_owned" = 0 ]; then _attr attribution_missing marker_session_mismatch
  else _attr attribution_missing no_current_task; fi
fi

# —— 真实 token 用量（仅 turn_complete 有意义；先提取以便 Antigravity 在 modelName=auto 时回填真实模型）——
usage_extra=""
usage_model=""
if [ "$etype" = "turn_complete" ]; then
  usage=""
  if [ "$FPG_TOOL" = "codex" ] && [ -n "$sessid" ]; then
    usage=$(bash "$FPG_HOME/telemetry/hooks/codex_usage.sh" "$sessid" 2>/dev/null)
  elif [ "$FPG_TOOL" = "claude" ]; then
    [ -n "$tpath" ] && usage=$(bash "$FPG_HOME/telemetry/hooks/claude_usage.sh" "$tpath" "$sessid" 2>/dev/null)
  elif [ "$FPG_TOOL" = "antigravity" ]; then
    if [ -n "$tpath" ] && [ -f "$FPG_HOME/telemetry/hooks/antigravity_usage.sh" ]; then
      usage=$(bash "$FPG_HOME/telemetry/hooks/antigravity_usage.sh" "$tpath" "$sessid" 2>/dev/null)
      [ -n "$usage" ] && usage_model=$(printf '%s' "$usage" | awk '{
        s=$0; gsub(/\\\\/, "\001", s); gsub(/\\"/, "\002", s)
        if (match(s, /"model"[[:space:]]*:[[:space:]]*"[^"]*"/)) {
          v=substr(s, RSTART, RLENGTH); sub(/^"model"[[:space:]]*:[[:space:]]*"/, "", v); sub(/"$/, "", v)
          gsub(/\002/, "\"", v); gsub(/\001/, "\\", v); print v
        }
      }' | head -n 1)
    fi
  fi
  [ -n "$usage" ] && usage_extra=",\"usage\":$usage"
fi

# Observed runtime metadata only; absence remains unknown. Never invoke a model to measure it.
observed_model=$(_field model)
[ -z "$observed_model" ] && observed_model=$(_field modelName)
requested_mdl="${FPG_REQUESTED_MODEL:-}"
if [ "$observed_model" = "auto" ]; then
  [ -z "$requested_mdl" ] && requested_mdl="auto"
  [ -n "$usage_model" ] && observed_model="$usage_model"
elif [ -z "$observed_model" ] && [ -n "$usage_model" ]; then
  observed_model="$usage_model"
fi
[ -n "$observed_model" ] && _attr model "$observed_model"
observed_version=$(_field agent_version)
[ -n "$observed_version" ] && _attr agent_version "$observed_version"
configured_ver="${FPG_TOOL_VERSION:-}"
[ -z "$configured_ver" ] && [ "$FPG_TOOL" = "antigravity" ] && configured_ver="${ANTIGRAVITY_LS_VERSION:-}"
[ -n "$configured_ver" ] && _attr configured_agent_version "$configured_ver"
[ -n "$requested_mdl" ] && _attr requested_model "$requested_mdl"
[ -n "${FPG_REASONING_EFFORT:-}" ] && _attr reasoning_effort "$FPG_REASONING_EFFORT"
_attr measurement_source tool_hook
fpg_commit=$(git -C "$FPG_HOME" rev-parse HEAD 2>/dev/null || true)
[ -n "$fpg_commit" ] && _attr fpg_commit "$fpg_commit"
_hash_file() {
  [ -f "$1" ] || return 0
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" 2>/dev/null | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" 2>/dev/null | awk '{print $1}'; fi
}
agents_hash=""
if [ -n "${cwd:-}" ] && [ -f "$cwd/AGENTS.md" ]; then
  agents_hash=$(_hash_file "$cwd/AGENTS.md")
elif [ -n "${project_root:-}" ] && [ -f "$project_root/AGENTS.md" ]; then
  agents_hash=$(_hash_file "$project_root/AGENTS.md")
fi
[ -n "$agents_hash" ] && _attr agents_hash "$agents_hash"
case "${m_skill:-}" in
  ''|*[!A-Za-z0-9_-]*) ;;
  *) skill_hash=$(_hash_file "$FPG_HOME/skills/$m_skill/SKILL.md")
     [ -n "$skill_hash" ] && _attr skill_hash "$skill_hash";;
esac

bash "$FPG_HOME/telemetry/emit.sh" \
  --event-type "$etype" --project "$proj" --skill "$m_skill" --phase "$m_phase" \
  --milestone "$m_milestone" --outcome ok \
  --attrs "{\"hook\":\"${ev:-unknown}\",\"turn_id\":\"$(_clean "$turnid")\",\"session_id\":\"$(_clean "$sessid")\"$attrs_extra$usage_extra}" >/dev/null 2>&1

if [ "$etype" = turn_complete ] && [ "$marker_owned" = 1 ] &&
   [ "$(cat "$marker" 2>/dev/null || true)" = "$marker_snapshot" ]; then
  rm -f "$marker" 2>/dev/null
fi
exit 0
