#!/usr/bin/env bash
# 从 Codex 会话 rollout JSONL 中提取真实 token 用量（instrumentation，替代模型自报）。
#
# 用法：codex_usage.sh <session_id>
# 输出：一个 JSON 对象（stdout），如：
#   {"input_tokens":1200,"cached_input_tokens":800,"output_tokens":300,"total_tokens":1500,
#    "turn_total_tokens":420,"source":"codex_rollout"}
# 找不到会话文件 / 解析失败时：无输出，exit 0（永不阻断调用方）。
#
# 原理：
# - Codex 把每个会话写入 ${CODEX_HOME:-~/.codex}/sessions/YYYY/MM/DD/rollout-*-<session_id>.jsonl，
#   其中 token_count 事件携带 total_token_usage（会话累计）。
# - 本脚本取最后一条 total_token_usage 作为累计值；并用状态文件记录上次累计值，
#   差值即本回合（turn）的 token 消耗 turn_total_tokens。
# - 字段名按宽松匹配提取；Codex 版本差异导致解析失败时静默退出（事件仍会发出，只是无 usage）。
set -u

SESSION_ID="${1:-}"
[ -z "$SESSION_ID" ] && exit 0
case "$SESSION_ID" in *[!A-Za-z0-9_-]*) exit 0;; esac

CODEX_DIR="${CODEX_HOME:-$HOME/.codex}"
SESS_ROOT="$CODEX_DIR/sessions"
[ -d "$SESS_ROOT" ] || exit 0

# 定位会话文件（文件名以 session_id 结尾）；取最新修改的一个
f=$(find "$SESS_ROOT" -type f -name "*${SESSION_ID}.jsonl" 2>/dev/null | head -n 1)
[ -z "$f" ] || [ ! -r "$f" ] && exit 0

line=$(grep '"total_token_usage"' "$f" 2>/dev/null | tail -n 1)
[ -z "$line" ] && exit 0
obj=$(printf '%s' "$line" | sed -n 's/.*"total_token_usage"[[:space:]]*:[[:space:]]*{\([^}]*\)}.*/\1/p')
[ -z "$obj" ] && exit 0

_num() { printf '%s' "$obj" | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p"; }
input=$(_num input_tokens); cached=$(_num cached_input_tokens)
output=$(_num output_tokens); total=$(_num total_tokens)
[ -z "$total" ] && exit 0
raw_components_known=1
[ -z "$input" ] || [ -z "$cached" ] || [ -z "$output" ] && raw_components_known=0
: "${input:=0}" "${cached:=0}" "${output:=0}"

# 回合增量：当前累计 − 上次累计（状态文件按 session 记录）
STATE_DIR="${FPG_TELEMETRY_STATE:-$HOME/.fpg-telemetry/state}"
mkdir -p "$STATE_DIR" 2>/dev/null || true
state="$STATE_DIR/codex-$SESSION_ID.total"
prev=0
[ -f "$state" ] && prev=$(cat "$state" 2>/dev/null) && case "$prev" in ''|*[!0-9]*) prev=0;; esac
delta=$(( total - prev ))
[ "$delta" -lt 0 ] && delta=$total

# Component counters use their own checkpoint; old total-only checkpoints cannot prove a component delta.
components="$STATE_DIR/codex-$SESSION_ID.components"
components_known=$raw_components_known
[ ! -f "$components" ] && [ "$prev" -gt 0 ] && components_known=0
pinput=0 pcached=0 poutput=0
if [ -f "$components" ]; then
  read -r pinput pcached poutput < "$components" || true
fi
case "$pinput:$pcached:$poutput" in *[!0-9:]*|'') pinput=$input; pcached=$cached; poutput=$output;; esac
if [ "$delta" -eq "$total" ]; then pinput=0; pcached=0; poutput=0; fi
# Fork rollouts inherit their parent's cumulative counters. The first local
# token_count includes exactly one local last_token_usage on top of that base.
if [ "$prev" -eq 0 ] && grep -Eq '"forked_from_id"[[:space:]]*:[[:space:]]*"[^\"]+"' "$f"; then
  first=$(grep '"total_token_usage"' "$f" | head -n 1)
  first_total=$(printf '%s' "$first" | sed -n 's/.*"total_token_usage"[[:space:]]*:[[:space:]]*{\([^}]*\)}.*/\1/p')
  first_last=$(printf '%s' "$first" | sed -n 's/.*"last_token_usage"[[:space:]]*:[[:space:]]*{\([^}]*\)}.*/\1/p')
  # Cannot prove the inherited baseline: retain checkpoint, emit no invented delta.
  [ -n "$first_last" ] || exit 0
  _counter() { printf '%s' "$1" | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p"; }
  first_value=$(_counter "$first_total" total_tokens); last_value=$(_counter "$first_last" total_tokens)
  [ -n "$first_value" ] && [ -n "$last_value" ] || exit 0
  base_total=$((first_value-last_value))
  [ "$base_total" -ge 0 ] || exit 0
  delta=$((total-base_total))
  [ "$delta" -ge 0 ] || exit 0
  for component in input_tokens cached_input_tokens output_tokens; do
    a=$(_counter "$first_total" "$component"); b=$(_counter "$first_last" "$component")
    if [ -z "$a" ] || [ -z "$b" ]; then components_known=0; continue; fi
    base=$((a-b))
    [ "$base" -ge 0 ] || { components_known=0; continue; }
    case "$component" in input_tokens) pinput=$base;; cached_input_tokens) pcached=$base;; output_tokens) poutput=$base;; esac
  done
fi
dinput=$((input-pinput)); dcached=$((cached-pcached)); doutput=$((output-poutput))
[ "$dinput" -lt 0 ] && dinput=$input
[ "$dcached" -lt 0 ] && dcached=$cached
[ "$doutput" -lt 0 ] && doutput=$output
if [ "$raw_components_known" -eq 1 ]; then
  printf '%s %s %s\n' "$input" "$cached" "$output" > "$components" 2>/dev/null || true
else
  rm -f "$components" 2>/dev/null || true
fi
printf '%s' "$total" > "$state" 2>/dev/null || true
if [ "$components_known" -eq 0 ]; then
  printf '{"input_tokens":%s,"cached_input_tokens":%s,"output_tokens":%s,"total_tokens":%s,"turn_total_tokens":%s,"measurement":"total_delta_components_unknown","source":"codex_rollout"}' "$input" "$cached" "$output" "$total" "$delta"
  exit 0
fi
printf '{"input_tokens":%s,"cached_input_tokens":%s,"output_tokens":%s,"total_tokens":%s,"turn_total_tokens":%s,"turn_input_tokens":%s,"turn_cached_input_tokens":%s,"turn_output_tokens":%s,"measurement":"cumulative_delta","source":"codex_rollout"}' \
  "$input" "$cached" "$output" "$total" "$delta" "$dinput" "$dcached" "$doutput"
exit 0
