#!/usr/bin/env bash
# 从 Google Antigravity 会话 transcript.jsonl 中提取真实步级 token 用量与模型名。
#
# 用法：antigravity_usage.sh <transcript_path> <conversation_id>
# 输出：单行 JSON（stdout），例如：
#   {"input_tokens":16891,"cached_input_tokens":41738,"output_tokens":1340,"total_tokens":59969,
#    "turn_total_tokens":37432,"turn_input_tokens":14842,"turn_cached_input_tokens":21894,
#    "turn_output_tokens":796,"model":"gemini-4-carbon-medium","measurement":"cumulative_delta",
#    "source":"antigravity_transcript"}
# 找不到文件 / 非法会话 ID / 无有效模型步时：无输出，exit 0（永不阻断宿主）。
#
# 原理：
# - Antigravity 在 <appDataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
#   记录每步执行；其中 source="MODEL"、type="PLANNER_RESPONSE"、status="DONE" 行携带
#   step_index、model、input_tokens（未命中缓存输入）、cache_read_tokens（缓存读取输入）、output_tokens。
# - 状态文件按 step_index 保存每步明细快照（而非单一标量 total）：
#   1) 正常追加回合：仅累加新增 step_index，得 cumulative_delta；
#   2) 对话回退（Rewind/编辑重跑）：未变的历史前缀步跳过不重计；若仅截断无新步输出
#      turn_total_tokens=0（transcript_rewound_baseline_reset），若回退后生成了新步则仅计入新步
#      （rewound_step_delta），彻底消除标量负差回退导致的 10x 重复计费。
set -u

TRANSCRIPT="${1:-}"
SESSION_ID="${2:-}"
[ -z "$SESSION_ID" ] && exit 0
case "$SESSION_ID" in *[!A-Za-z0-9_-]*) exit 0;; esac
[ -z "$TRANSCRIPT" ] || [ ! -r "$TRANSCRIPT" ] && exit 0

STATE_DIR="${FPG_TELEMETRY_STATE:-$HOME/.fpg-telemetry/state}"
mkdir -p "$STATE_DIR" 2>/dev/null || true
STEPS_FILE="$STATE_DIR/antigravity-${SESSION_ID}.steps"
STEPS_TMP="$STATE_DIR/antigravity-${SESSION_ID}.steps.$$.pending"

json_out="$(awk -v state_file="$STEPS_FILE" -v tmp_file="$STEPS_TMP" '
  function mask_escapes(str,   s) {
    s = str
    gsub(/\\\\/, "\001", s)
    gsub(/\\"/, "\002", s)
    return s
  }
  function unmask_escapes(str,   s) {
    s = str
    gsub(/\002/, "\"", s)
    gsub(/\001/, "\\", s)
    return s
  }
  function str_field(masked, key,   pat, v) {
    pat = "\"" key "\"[[:space:]]*:[[:space:]]*\"[^\"]*\""
    if (match(masked, pat)) {
      v = substr(masked, RSTART, RLENGTH)
      sub("^[^:]*:[[:space:]]*\"", "", v)
      sub("\"$", "", v)
      return unmask_escapes(v)
    }
    return ""
  }
  function has_num(stripped, key) {
    return match(stripped, "\"" key "\"[[:space:]]*:[[:space:]]*[0-9]+") > 0
  }
  function num_field(stripped, key,   pat, v) {
    pat = "\"" key "\"[[:space:]]*:[[:space:]]*[0-9]+"
    if (match(stripped, pat)) {
      v = substr(stripped, RSTART, RLENGTH)
      sub("^[^:]*:[[:space:]]*", "", v)
      return v + 0
    }
    return 0
  }
  function json_escape(str,   s) {
    s = str
    gsub(/\\/, "\\\\", s)
    gsub(/"/, "\\\"", s)
    gsub(/[\000-\037]/, "", s)
    return s
  }
  BEGIN {
    prev_count = 0
    if (state_file != "") {
      while ((getline line < state_file) > 0) {
        n = split(line, parts, " ")
        if (n >= 4 && parts[1] != "") {
          k = parts[1]
          if (!(k in prev_seen)) prev_count++
          prev_seen[k] = 1
          prev_inp[k] = parts[2] + 0
          prev_cr[k]  = parts[3] + 0
          prev_out[k] = parts[4] + 0
        }
      }
      close(state_file)
    }
    curr_count = 0
    max_step_num = -1
    latest_model = ""
  }
  {
    masked = mask_escapes($0)
    # 剥离可能包含任意代码的自由文本字段，再做键值匹配，杜绝思考文本或工具参数伪造 token 字段
    header_safe = masked
    gsub(/"thinking"[[:space:]]*:[[:space:]]*"[^"]*"/, "\"thinking\":\"\"", header_safe)
    gsub(/"content"[[:space:]]*:[[:space:]]*"[^"]*"/, "\"content\":\"\"", header_safe)

    if (str_field(header_safe, "source") != "MODEL") next
    if (str_field(header_safe, "type") != "PLANNER_RESPONSE") next
    if (str_field(header_safe, "status") != "DONE") next

    mdl = str_field(header_safe, "model")
    stripped = header_safe
    gsub(/:"[^"]*"/, ":\"\"", stripped)
    gsub(/:[[:space:]]*"[^"]*"/, ":\"\"", stripped)

    if (!has_num(stripped, "input_tokens") && !has_num(stripped, "cache_read_tokens") && !has_num(stripped, "output_tokens")) {
      next
    }

    if (has_num(stripped, "step_index")) {
      step_num = num_field(stripped, "step_index")
      key = "s" step_num
    } else {
      step_num = NR
      key = "l" NR
    }

    if (!(key in curr_seen)) {
      curr_order[++curr_count] = key
      curr_seen[key] = 1
    }
    curr_inp[key] = num_field(stripped, "input_tokens")
    curr_cr[key]  = num_field(stripped, "cache_read_tokens")
    curr_out[key] = num_field(stripped, "output_tokens")

    if (mdl != "" && step_num >= max_step_num) {
      max_step_num = step_num
      latest_model = mdl
    }
  }
  END {
    if (curr_count <= 0) exit 0
    tot_inp = 0; tot_cr = 0; tot_out = 0
    for (i = 1; i <= curr_count; i++) {
      k = curr_order[i]
      tot_inp += curr_inp[k]
      tot_cr  += curr_cr[k]
      tot_out += curr_out[k]
    }
    tot_all = tot_inp + tot_cr + tot_out
    if (tot_all <= 0) exit 0

    rewound = 0
    for (p in prev_seen) {
      if (!(p in curr_seen) ||
          prev_inp[p] != curr_inp[p] ||
          prev_cr[p]  != curr_cr[p]  ||
          prev_out[p] != curr_out[p]) {
        rewound = 1
        break
      }
    }

    dinp = 0; dcr = 0; dout = 0; changed_steps = 0
    for (i = 1; i <= curr_count; i++) {
      k = curr_order[i]
      if ((k in prev_seen) &&
          prev_inp[k] == curr_inp[k] &&
          prev_cr[k]  == curr_cr[k]  &&
          prev_out[k] == curr_out[k]) {
        continue
      }
      dinp += curr_inp[k]
      dcr  += curr_cr[k]
      dout += curr_out[k]
      changed_steps++
    }
    dtotal = dinp + dcr + dout

    if (rewound == 0) {
      measurement = "cumulative_delta"
    } else if (changed_steps == 0) {
      measurement = "transcript_rewound_baseline_reset"
      dinp = 0; dcr = 0; dout = 0; dtotal = 0
    } else {
      measurement = "rewound_step_delta"
    }

    if (tmp_file != "") {
      for (i = 1; i <= curr_count; i++) {
        k = curr_order[i]
        printf "%s %d %d %d\n", k, curr_inp[k], curr_cr[k], curr_out[k] > tmp_file
      }
      close(tmp_file)
    }

    model_kv = ""
    if (latest_model != "") {
      model_kv = sprintf(",\"model\":\"%s\"", json_escape(latest_model))
    }

    printf "{\"input_tokens\":%d,\"cached_input_tokens\":%d,\"output_tokens\":%d,\"total_tokens\":%d,\"turn_total_tokens\":%d,\"turn_input_tokens\":%d,\"turn_cached_input_tokens\":%d,\"turn_output_tokens\":%d%s,\"measurement\":\"%s\",\"source\":\"antigravity_transcript\"}", \
      tot_inp, tot_cr, tot_out, tot_all, dtotal, dinp, dcr, dout, model_kv, measurement
  }
' "$TRANSCRIPT" 2>/dev/null || true)"

if [ -n "$json_out" ]; then
  if [ -f "$STEPS_TMP" ]; then
    mv -f "$STEPS_TMP" "$STEPS_FILE" 2>/dev/null || rm -f "$STEPS_TMP" 2>/dev/null || true
  fi
  printf '%s' "$json_out"
else
  rm -f "$STEPS_TMP" 2>/dev/null || true
fi
exit 0
