// Weekly immutable observations. Calendar boundaries use the project's IANA time zone.
import type { TelemetryEvent } from './schema.ts';
import type { EventStore } from './store.ts';
import type { ObservatoryStore } from './observatory-store.ts';
import { taskRefs } from './insights.ts';

function zonedMidnight(date:string,timezone:string):Date {
  const wanted=new Date(date+'T00:00:00Z').getTime();let guess=wanted;
  const fmt=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  for(let i=0;i<4;i++){
    const p=Object.fromEntries(fmt.formatToParts(new Date(guess)).map(p=>[p.type,p.value]));
    const shown=Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);const delta=wanted-shown;
    guess+=delta;if(!delta)break;
  }
  return new Date(guess);
}
function shift(date:string,days:number){const d=new Date(date+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+days);return d.toISOString().slice(0,10);}
export function weekWindow(week:string,timezone:string){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(week)||!Number.isFinite(Date.parse(week+'T00:00:00Z'))||new Date(week+'T00:00:00Z').toISOString().slice(0,10)!==week)throw new Error('week 必须为有效 YYYY-MM-DD');
  if(new Date(week+'T00:00:00Z').getUTCDay()!==1)throw new Error('week 必须为周一');
  try{return {start:zonedMidnight(week,timezone).toISOString(),end:zonedMidnight(shift(week,7),timezone).toISOString()};}catch{throw new Error('timezone 必须为有效 IANA 时区');}
}
export function projectWeek(now:Date,timezone:string):string {
  const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).map(p=>[p.type,p.value]));
  const date=`${p.year}-${p.month}-${p.day}`;return shift(date,-((new Date(date+'T00:00:00Z').getUTCDay()+6)%7));
}
function quantile(values:number[],p:number){if(!values.length)return null;const s=[...values].sort((a,b)=>a-b);return s[Math.max(0,Math.ceil(p*s.length)-1)];}
function task(e:TelemetryEvent):string {const refs=taskRefs(e);if(refs.length===1)return refs[0];if(refs.length>1||Array.isArray(e.attrs.task_refs))return '';const a=e.attrs;return a.story?[e.project_id,a.epic??'',a.sprint??'',a.story].join('/'):'';}
function meaningfulTask(e:TelemetryEvent){return !!task(e)&&e.attrs.attribution_valid!==false&&e.attrs.attribution_valid!=='false';}
function metrics(all:TelemetryEvent[],window:{start:string;end:string},cutoff:string){
  const end=Math.min(Date.parse(window.end),Date.parse(cutoff));
  const selected=all.filter(e=>Date.parse(e.ts)>=Date.parse(window.start)&&Date.parse(e.ts)<end);
  const turns=selected.filter(e=>e.event_type==='turn_complete');
  const measured=turns.filter(e=>typeof (e.attrs.usage as any)?.turn_total_tokens==='number'&&Number.isFinite((e.attrs.usage as any).turn_total_tokens)&&(e.attrs.usage as any).turn_total_tokens>=0);
  const known_tokens=measured.reduce((s,e)=>s+(e.attrs.usage as any).turn_total_tokens,0);
  const firstAC=new Map<string,TelemetryEvent>();
  // First-ever AC for each task, not the first rerun observed this week.
  for(const e of [...all].sort((a,b)=>Date.parse(a.ts)-Date.parse(b.ts)))if(e.event_type==='verification'&&e.attrs.kind==='ac'&&meaningfulTask(e)&&['ok','fail'].includes(e.outcome??''))if(!firstAC.has(task(e)))firstAC.set(task(e),e);
  const ac=[...firstAC.values()].filter(e=>Date.parse(e.ts)>=Date.parse(window.start)&&Date.parse(e.ts)<end);
  const starts=new Map<string,TelemetryEvent>();const durations:number[]=[];const completed=new Set<string>();
  for(const e of [...all].sort((a,b)=>Date.parse(a.ts)-Date.parse(b.ts))){
    if(!meaningfulTask(e))continue;const k=task(e);
    if(e.event_type==='story_start'&&!starts.has(k))starts.set(k,e);
    if(e.event_type==='story_complete'&&Date.parse(e.ts)>=Date.parse(window.start)&&Date.parse(e.ts)<end&&!completed.has(k)){
      completed.add(k);const s=starts.get(k);if(s&&Date.parse(e.ts)>=Date.parse(s.ts))durations.push((Date.parse(e.ts)-Date.parse(s.ts))/3600000);
    }
  }
  const fail=selected.filter(e=>e.outcome==='fail');
  const assigned=turns.filter(e=>taskRefs(e).length===1&&meaningfulTask(e));
  const versioned=turns.filter(e=>!!(e.attrs.runtime as any)?.model||!!e.attrs.model);
  const tokenRatio=turns.length?measured.length/turns.length:null;
  const cohortTurns=all.filter(e=>e.event_type==='turn_complete'&&completed.has(task(e))&&Date.parse(e.ts)<end);
  const cohortKnown=cohortTurns.filter(e=>typeof (e.attrs.usage as any)?.turn_total_tokens==='number'&&Number.isFinite((e.attrs.usage as any).turn_total_tokens)&&(e.attrs.usage as any).turn_total_tokens>=0);
  const allAttributed=turns.every(e=>meaningfulTask(e));
  return {events:selected.length,turns:turns.length,known_tokens,token_coverage:{known:measured.length,total:turns.length,ratio:tokenRatio},
    first_ac:{passed:ac.filter(e=>e.outcome==='ok').length,total:ac.length,ratio:ac.length?ac.filter(e=>e.outcome==='ok').length/ac.length:null},
    completed_stories:completed.size,lead_time_hours:{count:durations.length,p50:quantile(durations,.5),p90:quantile(durations,.9)},
    tokens_per_success:completed.size&&cohortTurns.length&&cohortKnown.length===cohortTurns.length&&measured.length===turns.length&&allAttributed?cohortKnown.reduce((s,e)=>s+(e.attrs.usage as any).turn_total_tokens,0)/completed.size:null,
    delivery_cost_cohort:{completed:completed.size,turns:cohortTurns.length,known_turns:cohortKnown.length,unit:'tokens',scope:'本周完成任务在截止时间前的已归因全部回合；存在未知周内用量或未归因则不可得'},
    attribution_coverage:{known:assigned.length,total:turns.length,ratio:turns.length?assigned.length/turns.length:null},
    model_coverage:{known:versioned.length,total:turns.length,ratio:turns.length?versioned.length/turns.length:null},
    reopens:selected.filter(e=>e.event_type==='story_reopen').length,contract_changes:selected.filter(e=>e.event_type==='contract_change').length,
    failures:fail.length,interventions:selected.filter(e=>!!e.attrs.intervention_type).length,
    failure_categories:fail.reduce((acc,e)=>{const key=String(e.attrs.error_category??e.attrs.failure_type??'unknown');acc[key]=(acc[key]??0)+1;return acc;},{} as Record<string,number>)};
}
export function buildWeeklyReview(events:TelemetryEvent[],runs:any[],project:string,week:string,timezone:string,cutoff=new Date().toISOString()){
  if(!Number.isFinite(Date.parse(cutoff)))throw new Error('cutoff 非法');
  const window=weekWindow(week,timezone),previousWindow=weekWindow(shift(week,-7),timezone);
  const all=events.filter(e=>e.project_id===project&&Date.parse(e.ts)<=Date.parse(cutoff));
  const current=metrics(all,window,cutoff),previous=metrics(all,previousWindow,cutoff);
  const recent=Array.from({length:4},(_,i)=>{const w=shift(week,-7*(i+1));return {week:w,...metrics(all,weekWindow(w,timezone),cutoff)};});
  const selected=all.filter(e=>e.ts>=window.start&&e.ts<window.end);
  const candidates=selected.filter(e=>e.outcome==='fail').slice(0,5).map(e=>({event_id:e.event_id,type:'failure',task_ref:meaningfulTask(e)?task(e):null,reason:'失败事件待人工判断是否可重现'}));
  const success=selected.find(e=>e.event_type==='verification'&&e.outcome==='ok');if(success)candidates.push({event_id:success.event_id,type:'success_control',task_ref:meaningfulTask(success)?task(success):null,reason:'保留成功对照，避免案例仅包含失败'});
  if(!candidates.length&&selected.length)candidates.push({event_id:selected[0].event_id,type:'representative',task_ref:meaningfulTask(selected[0])?task(selected[0]):null,reason:'选取代表事件，尚未人工确认'});
  const counts:Record<string,number>={};for(const e of selected.filter(e=>e.event_type==='turn_complete')){const k=JSON.stringify(e.attrs.runtime??{model:e.attrs.model??'unknown',skill:e.skill});counts[k]=(counts[k]??0)+1;}
  return {project_id:project,week,timezone,window,previous_window:previousWindow,cutoff,metric_version:'fpg-observatory-weekly-v1',current,previous,recent_baseline:recent,
    benchmark_runs:runs.filter(r=>r.project_id===project&&(r.created_at??'')>=window.start&&(r.created_at??'')<window.end).length,
    configuration_distribution:Object.entries(counts).map(([configuration,turns])=>({configuration:JSON.parse(configuration),turns})),
    candidates,caveats:['周同比是观察信号，任务类型/范围/数据覆盖变化可能影响结果，不能直接归因模型或 Skill。','交付历时来自明确 story_start/story_complete；未完成任务不计入完成时长分位数。','未接生产部署证据，DORA 生产变更失败率/恢复时间不可得。'],facts:[],hypotheses:[],actions:[]};
}
export function saveWeeklyReview(events:EventStore,records:ObservatoryStore,project:string,week:string,timezone:string,annotations:any={}){
  const id=`${project}/${week}`;const prior=records.get('weekly',id);
  const report=buildWeeklyReview(events.all(),records.list('run',project),project,week,timezone);
  return records.put('weekly',id,project,{...report,facts:annotations.facts??prior?.data.facts??[],hypotheses:annotations.hypotheses??prior?.data.hypotheses??[],actions:annotations.actions??prior?.data.actions??[]});
}
export function startReviewScheduler(events:EventStore,records:ObservatoryStore,options:{interval_ms?:number;now?:()=>Date}={}){
  let stopped=false;
  const tick=()=>{if(stopped)return;for(const p of records.list('project')){
    const timezone=typeof p.data.timezone==='string'?p.data.timezone:'Asia/Shanghai';
    try{const current=projectWeek(options.now?.()??new Date(),timezone);const week=shift(current,-7);const id=`${p.project_id}/${week}`;
      if(!records.get('weekly',id))saveWeeklyReview(events,records,p.project_id,week,timezone);
    }catch{/* invalid project configuration is surfaced by project validation */}
  }};
  const timer=setInterval(tick,options.interval_ms??60000);timer.unref?.();tick();return()=>{stopped=true;clearInterval(timer);};
}
