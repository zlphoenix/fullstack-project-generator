#!/usr/bin/env bash
# 从 Claude Code 会话 transcript JSONL 中提取真实 token 用量（instrumentation，替代模型自报）。
#
# 用法：claude_usage.sh <transcript_path> <session_id>
# 输出：一个 JSON 对象（stdout），如：
#   {"input_tokens":1200,"cache_creation_input_tokens":253593,"cached_input_tokens":11306,
#    "output_tokens":1355,"total_tokens":266150,"turn_total_tokens":266150,"source":"claude_transcript"}
# 找不到文件 / 解析失败时：无输出，exit 0（永不阻断调用方）。
#
# 原理：
# - Claude Code 的 Stop hook payload 带 transcript_path，指向整段会话的 JSONL。
# - 每条 type=assistant 的 message.usage 含 input/cache_creation/cache_read/output_tokens；
#   累加全部 assistant 消息得会话累计用量（每次 API 调用都重发上下文，累加即真实吞吐/计费量）。
# - 用状态文件记录上次累计，差值 = 本回合（turn）增量 turn_total_tokens。
# - awk 单遍解析：每行只取 message.usage 顶层第一次出现的字段（避开 iterations 数组里的重复）。
set -u

TRANSCRIPT="${1:-}"
SESSION_ID="${2:-}"
case "$SESSION_ID" in *[!A-Za-z0-9_-]*) exit 0;; esac
[ -z "$TRANSCRIPT" ] || [ ! -r "$TRANSCRIPT" ] && exit 0

# 单遍累加：每条 assistant 行，取 "usage":{ 之后、第一个嵌套 { 之前的扁平段里的 4 个字段
sums=$(awk '
  function num(str, key,   t) {
    if (match(str, "\"" key "\"[[:space:]]*:[[:space:]]*[0-9]+")) {
      t = substr(str, RSTART, RLENGTH); sub(/^[^:]*:[[:space:]]*/, "", t); return t + 0
    }
    return 0
  }
  /"type"[[:space:]]*:[[:space:]]*"assistant"/ && /"usage"[[:space:]]*:[[:space:]]*\{/ {
    # One API message may appear once per content block/stream update.
    # Keep its latest usage snapshot instead of charging each block again.
    msg=$0; sub(/.*"message"[[:space:]]*:[[:space:]]*\{/, "", msg)
    id="line-" NR
    if (match(msg, /"id"[[:space:]]*:[[:space:]]*"[^"]+"/)) {
      id=substr(msg,RSTART,RLENGTH); sub(/^[^:]*:[[:space:]]*"/, "", id); sub(/"$/, "", id)
    }
    # 整行取每个字段第一次出现：message.usage 在 iterations 数组之前，首次出现即顶层值
    inputs[id] = num($0, "input_tokens")
    creations[id] = num($0, "cache_creation_input_tokens")
    reads[id] = num($0, "cache_read_input_tokens")
    outputs[id] = num($0, "output_tokens")
  }
  END { for(id in inputs){inp+=inputs[id];cc+=creations[id];cr+=reads[id];out+=outputs[id]}
    printf "%d %d %d %d", inp, cc, cr, out }
' "$TRANSCRIPT" 2>/dev/null)

set -- $sums
inp="${1:-0}"; cc="${2:-0}"; cr="${3:-0}"; out="${4:-0}"
total=$(( inp + cc + cr + out ))
[ "$total" -le 0 ] && exit 0

# 回合增量：当前累计 − 上次累计（状态文件按 session 记录）
STATE_DIR="${FPG_TELEMETRY_STATE:-$HOME/.fpg-telemetry/state}"
mkdir -p "$STATE_DIR" 2>/dev/null || true
state="$STATE_DIR/claude-${SESSION_ID:-default}.total"
prev=0
[ -f "$state" ] && prev=$(cat "$state" 2>/dev/null) && case "$prev" in ''|*[!0-9]*) prev=0;; esac
delta=$(( total - prev ))
[ "$delta" -lt 0 ] && delta=$total
version="$STATE_DIR/claude-${SESSION_ID:-default}.measurement"
migrating=0
# An old block-counted checkpoint cannot be subtracted from deduplicated usage.
# Establish a new baseline, explicitly leaving the transition turn unknown.
if [ -f "$state" ] && [ ! -f "$version" ]; then migrating=1; delta=0; fi
printf '%s' "$total" > "$state" 2>/dev/null || true
printf '%s' message_id_v2 > "$version" 2>/dev/null || true

components="$STATE_DIR/claude-${SESSION_ID:-default}.components"
components_known=1
[ ! -f "$components" ] && [ "$prev" -gt 0 ] && components_known=0
pinp=0 pcc=0 pcr=0 pout=0
if [ -f "$components" ]; then read -r pinp pcc pcr pout < "$components" || true; fi
case "$pinp:$pcc:$pcr:$pout" in *[!0-9:]*|'') pinp=$inp; pcc=$cc; pcr=$cr; pout=$out;; esac
if [ "$delta" -eq "$total" ]; then pinp=0; pcc=0; pcr=0; pout=0; fi
if [ "$migrating" = 1 ]; then pinp=$inp; pcc=$cc; pcr=$cr; pout=$out; fi
dinp=$((inp-pinp)); dcc=$((cc-pcc)); dcr=$((cr-pcr)); dout=$((out-pout))
[ "$dinp" -lt 0 ] && dinp=$inp
[ "$dcc" -lt 0 ] && dcc=$cc
[ "$dcr" -lt 0 ] && dcr=$cr
[ "$dout" -lt 0 ] && dout=$out
printf '%s %s %s %s\n' "$inp" "$cc" "$cr" "$out" > "$components" 2>/dev/null || true
if [ "$migrating" = 1 ]; then
  printf '{"input_tokens":%s,"cache_creation_input_tokens":%s,"cached_input_tokens":%s,"output_tokens":%s,"total_tokens":%s,"measurement":"checkpoint_migration_unknown","source":"claude_transcript"}' "$inp" "$cc" "$cr" "$out" "$total"
  exit 0
fi
if [ "$components_known" -eq 0 ]; then
  printf '{"input_tokens":%s,"cache_creation_input_tokens":%s,"cached_input_tokens":%s,"output_tokens":%s,"total_tokens":%s,"turn_total_tokens":%s,"measurement":"total_delta_components_unknown","source":"claude_transcript"}' "$inp" "$cc" "$cr" "$out" "$total" "$delta"
  exit 0
fi
printf '{"input_tokens":%s,"cache_creation_input_tokens":%s,"cached_input_tokens":%s,"output_tokens":%s,"total_tokens":%s,"turn_total_tokens":%s,"turn_input_tokens":%s,"turn_cache_creation_input_tokens":%s,"turn_cached_input_tokens":%s,"turn_output_tokens":%s,"measurement":"cumulative_delta","source":"claude_transcript"}' \
  "$inp" "$cc" "$cr" "$out" "$total" "$delta" "$dinp" "$dcc" "$dcr" "$dout"
exit 0
