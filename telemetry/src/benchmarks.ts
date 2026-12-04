// Frozen, human-selected cases and paired evaluation. No model calls or implicit execution.
import { createHash } from 'node:crypto';

export interface CaseFile { path: string; content: string; sha256: string }
export interface BenchmarkCase {
  title: string; prompt: string; source: Record<string, unknown>; files: CaseFile[];
  checks: { name: string; command: string[] }[]; confirmed: true; sanitized: true;
  dataset: string; split: 'development' | 'holdout'; environment: string;
  budget: { timeout_seconds: number; max_tokens?: number }; grader_version: string;
  expected?: string; constraints?: string[]; tags?: string[];
}
export const OUTCOMES = ['pass','fail','timeout','infrastructure_error','grader_error'] as const;
export interface TrialRun {
  case_id: string; case_revision: number; config_id: string; config: Record<string, unknown>;
  trial: number; outcome: typeof OUTCOMES[number]; tokens: number | null;
  execution_seconds: number | null; dataset: string; grader_version: string;
  environment: string; budget: { timeout_seconds: number; max_tokens?: number };
  checks?: {name:string;passed:boolean}[]; source?: Record<string, unknown>;
}
export function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('需要 JSON 对象');
  return value as Record<string, any>;
}
export function required(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 不能为空`);
  return value.trim();
}
function command(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.some(v => typeof v !== 'string' || v.includes('\0'))) throw new Error('command 必须为非空字符串数组');
  return value;
}
function budget(value: unknown) {
  const b=object(value);
  if (!Number.isFinite(b.timeout_seconds) || b.timeout_seconds <= 0 || b.timeout_seconds > 86400) throw new Error('timeout_seconds 必须在 (0,86400]');
  if (b.max_tokens !== undefined && (!Number.isInteger(b.max_tokens) || b.max_tokens <= 0)) throw new Error('max_tokens 必须为正整数');
  return {timeout_seconds:b.timeout_seconds,...(b.max_tokens === undefined?{}:{max_tokens:b.max_tokens})};
}
export function normalizeCase(raw: unknown): BenchmarkCase {
  const d=object(raw);
  if (d.confirmed !== true) throw new Error('案例必须经人工确认');
  if (d.sanitized !== true) throw new Error('必须确认重现材料已经脱敏');
  if (!Array.isArray(d.files) || !d.files.length || d.files.length > 100) throw new Error('需要 1–100 个最小重现文件');
  const paths=new Set<string>();let bytes=0;
  const files=d.files.map((item:unknown)=>{
    const file=object(item);const path=required(file.path,'文件路径');
    if (path.startsWith('/') || path.includes('\\') || path.includes('\0') || /^[A-Za-z]:/.test(path) || path.split('/').some(p=>!p || p==='.' || p==='..') || paths.has(path)) throw new Error('文件路径非法或重复');
    paths.add(path);
    if (typeof file.content !== 'string') throw new Error('fixture 仅支持文本内容');
    bytes+=Buffer.byteLength(file.content);if(bytes>1024*1024) throw new Error('最小重现材料上限 1 MiB');
    const sha256=createHash('sha256').update(file.content).digest('hex');
    if(file.sha256 !== undefined && file.sha256 !== sha256) throw new Error('fixture 哈希不匹配');
    return {path,content:file.content,sha256};
  });
  if (!Array.isArray(d.checks) || !d.checks.length || d.checks.length>100) throw new Error('需要必要结果检查器');
  const names=d.checks.map((c:unknown)=>required(object(c).name,'检查名称'));if(new Set(names).size!==names.length)throw new Error('检查名称不能重复');
  const source=object(d.source);required(source.commit,'source.commit');
  if(d.split !== 'development' && d.split !== 'holdout') throw new Error('split 必须为 development/holdout');
  return {title:required(d.title,'title'),prompt:required(d.prompt,'prompt'),source,files,
    checks:d.checks.map((c:unknown)=>{const x=object(c);return {name:required(x.name,'检查名称'),command:command(x.command)};}),
    confirmed:true,sanitized:true,dataset:required(d.dataset,'dataset'),split:d.split,
    environment:required(d.environment,'environment'),budget:budget(d.budget),grader_version:required(d.grader_version,'grader_version'),
    ...(typeof d.expected==='string'?{expected:d.expected}:{}),
    ...(Array.isArray(d.constraints)?{constraints:d.constraints.map((v:unknown)=>required(v,'constraint'))}:{}),
    ...(Array.isArray(d.tags)?{tags:d.tags.map((v:unknown)=>required(v,'tag'))}:{})};
}
export function normalizeRun(raw:unknown):TrialRun {
  const d=object(raw);
  rejectCredentials(d.config);
  if(Array.isArray(d.checks)){const names=d.checks.map((c:unknown)=>required(object(c).name,'check.name'));if(new Set(names).size!==names.length)throw new Error('check.name 不能重复');}
  if(!Number.isInteger(d.case_revision)||d.case_revision<1||!Number.isInteger(d.trial)||d.trial<1) throw new Error('case_revision/trial 必须为正整数');
  if(!OUTCOMES.includes(d.outcome)) throw new Error('outcome 非法');
  for(const key of ['tokens','execution_seconds']) if(d[key]!==null && (typeof d[key]!=='number'||!Number.isFinite(d[key])||d[key]<0)) throw new Error(`${key} 必须为非负数或 null`);
  if(d.tokens!==null && !Number.isInteger(d.tokens)) throw new Error('tokens 必须为整数');
  return {case_id:required(d.case_id,'case_id'),case_revision:d.case_revision,config_id:required(d.config_id,'config_id'),config:object(d.config),trial:d.trial,outcome:d.outcome,tokens:d.tokens,execution_seconds:d.execution_seconds,dataset:required(d.dataset,'dataset'),grader_version:required(d.grader_version,'grader_version'),environment:required(d.environment,'environment'),budget:budget(d.budget),...(Array.isArray(d.checks)?{checks:d.checks.map((v:unknown)=>{const c=object(v);if(typeof c.passed!=='boolean')throw new Error('check.passed 必须为 boolean');return {name:required(c.name,'check.name'),passed:c.passed};})}:{}),...(d.source?{source:object(d.source)}:{})};
}
export function stable(value:any):string {
  if(Array.isArray(value))return '['+value.map(stable).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stable(value[k])).join(',')+'}';
  return JSON.stringify(value);
}
export function trialIdentity(r:TrialRun):string {return stable([r.case_id,r.case_revision,r.dataset,r.grader_version,r.environment,r.budget,r.trial]);}
function summary(runs:TrialRun[]) {
  const valid=runs.filter(r=>r.outcome==='pass'||r.outcome==='fail'||r.outcome==='timeout');
  const successes=valid.filter(r=>r.outcome==='pass').length;
  const known=runs.filter(r=>r.tokens!==null);const known_seconds=runs.filter(r=>r.execution_seconds!==null);
  const total=known.length===runs.length && runs.length?known.reduce((s,r)=>s+r.tokens!,0):null;
  const seconds=known_seconds.length===runs.length && runs.length?known_seconds.reduce((s,r)=>s+r.execution_seconds!,0):null;
  const grouped=new Map<string,TrialRun[]>();for(const r of runs){const k=stable([r.case_id,r.case_revision,r.dataset,r.grader_version,r.environment,r.budget]);grouped.set(k,[...(grouped.get(k)??[]),r]);}
  const repeated=[...grouped.values()].filter(g=>g.length>=2);
  return {attempts:runs.length,scored:valid.length,successes,success_rate:valid.length?successes/valid.length:null,
    infrastructure_errors:runs.filter(r=>r.outcome==='infrastructure_error').length,grader_errors:runs.filter(r=>r.outcome==='grader_error').length,timeouts:runs.filter(r=>r.outcome==='timeout').length,
    known_tokens:known.reduce((s,r)=>s+r.tokens!,0),token_coverage:{known:known.length,total:runs.length},total_tokens:total,tokens_per_success:successes&&total!==null?total/successes:null,
    total_execution_seconds:seconds,seconds_per_success:successes&&seconds!==null?seconds/successes:null,
    repeated_cases:repeated.length,all_trials_successful:repeated.filter(g=>g.every(r=>r.outcome==='pass')).length};
}
export function compareRuns(input:TrialRun[],baseline:string,candidate:string) {
  if(!baseline||!candidate||baseline===candidate)throw new Error('需要两个不同的配置标识');
  const seen=new Set<string>();const runs=input.filter(r=>{const key=r.config_id+'\0'+trialIdentity(r);if(seen.has(key))return false;seen.add(key);return true;});
  const old=runs.filter(r=>r.config_id===baseline),next=runs.filter(r=>r.config_id===candidate);
  const mixed=new Set([baseline,candidate].filter(id=>new Set(runs.filter(r=>r.config_id===id).map(r=>stable(r.config))).size>1));
  const om=new Map(old.map(r=>[trialIdentity(r),r])),nm=new Map(next.map(r=>[trialIdentity(r),r]));
  const keys=new Set([...om.keys(),...nm.keys()]);let regressions=0,improvements=0,paired=0,unpaired=0;
  const pairs=[...keys].map(key=>{const a=om.get(key),b=nm.get(key);const comparable=!mixed.has(baseline)&&!mixed.has(candidate)&&!!a&&!!b&&['pass','fail','timeout'].includes(a.outcome)&&['pass','fail','timeout'].includes(b.outcome);let change='unpaired';
    if(comparable){paired++;change=a!.outcome===b!.outcome||a!.outcome!=='pass'&&b!.outcome!=='pass'?'unchanged':a!.outcome==='pass'?'regression':'improvement';if(change==='regression')regressions++;if(change==='improvement')improvements++;}else unpaired++;
    return {case_id:(a??b)!.case_id,case_revision:(a??b)!.case_revision,trial:(a??b)!.trial,baseline:a??null,candidate:b??null,comparable,change};});
  const caseIds=new Set(runs.filter(r=>r.config_id===baseline||r.config_id===candidate).map(r=>r.case_id));
  const rows=[...caseIds].map(case_id=>({case_id,baseline:summary(old.filter(r=>r.case_id===case_id)),candidate:summary(next.filter(r=>r.case_id===case_id)),pairs:pairs.filter(p=>p.case_id===case_id)}));
  const caveats=['比较为固定案例内的描述统计；小样本不证明因果或总体显著性。','成本包含同批失败、重试与环境错误；未知用量不按零填补。'];
  if(unpaired)caveats.push('存在未配对、环境/评分错误或版本/预算不一致的试验，未计入配对改善数。');
  for(const [id,list] of [[baseline,old],[candidate,next]] as const) if(new Set(list.map(r=>stable(r.config))).size>1)caveats.push(`${id} 包含多种运行配置快照，仅保留诊断数据，不参与配对结论。`);
  const a=old[0]?.config,b=next[0]?.config;
  if(a&&b){const changed=[...new Set([...Object.keys(a),...Object.keys(b)])].filter(k=>stable(a[k])!==stable(b[k]));if(changed.length>1)caveats.push(`同时改变 ${changed.join('、')}，仅能评价整个组合。`);}
  return {baseline:summary(old),candidate:summary(next),paired_baseline:summary(pairs.filter(p=>p.comparable).map(p=>p.baseline!)),paired_candidate:summary(pairs.filter(p=>p.comparable).map(p=>p.candidate!)),paired_trials:paired,unpaired_trials:unpaired,regressions,improvements,rows,caveats};
}

function rejectCredentials(value:unknown):void {
  if(Array.isArray(value)){for(const v of value)rejectCredentials(v);return;}
  if(!value||typeof value!=='object')return;
  for(const [key,v]of Object.entries(value)){
    if(/(?:^|_)(?:api_?key|access_?token|refresh_?token|secret|password|authorization|credential)(?:$|_)/i.test(key)&&!/(?:_env|_ref|_hash|_version)$/.test(key))throw new Error('运行配置不能包含凭据，请使用环境变量引用');
    rejectCredentials(v);
  }
}
