import { describe, test, expect } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ObservatoryStore } from '../src/observatory-store.ts';
import { EventStore } from '../src/store.ts';
import { normalizeCase, compareRuns } from '../src/benchmarks.ts';
import { weekWindow, buildWeeklyReview, saveWeeklyReview } from '../src/reviews.ts';
import { createImprovementHandler } from '../src/improvement-api.ts';
import { executeTrial } from '../src/benchmark-runner.ts';

const caseData = () => ({title:'验证脚本修复',prompt:'Fix the script',source:{commit:'abc123',path:'scripts/example.sh'},files:[{path:'input.txt',content:'hello'}],checks:[{name:'expected output',command:['sh','-c','test "$(cat output.txt)" = done']}],confirmed:true,sanitized:true,dataset:'core-v1',split:'development',environment:'bun-1',budget:{timeout_seconds:5},grader_version:'g1'});
const run = (config_id:string,trial:number,outcome:string,extra:any={}) => ({case_id:'c1',case_revision:1,config_id,config:{model:'fixed-model',skill_hash:'a'},trial,outcome,tokens:100,execution_seconds:2,dataset:'core-v1',grader_version:'g1',environment:'bun-1',budget:{timeout_seconds:5},...extra});

function event(event_type:string,ts:string,attrs:any={},outcome:any=null) {return {event_id:crypto.randomUUID(),schema_version:2,project_id:'p',actor_id:'a',actor_role:'dev',tool:'codex',milestone:'',skill:'sprint-develop',phase:'',event_type,ts,attrs,outcome} as any;}

describe('benchmark integrity',()=>{
 test('case selection requires human confirmation, safe fixture paths and deterministic hashes',()=>{
  expect(()=>normalizeCase({...caseData(),confirmed:false})).toThrow('人工确认');
  expect(()=>normalizeCase({...caseData(),files:[{path:'../secret',content:'x'}]})).toThrow('路径');
  const value=normalizeCase(caseData());
  expect(value.files[0].sha256).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  expect(()=>normalizeCase({...caseData(),files:[{path:'x',content:'hello',sha256:'wrong'}]})).toThrow('哈希');
 });
 test('comparison pairs trials without silently comparing different graders or losing infrastructure failures',()=>{
  const report=compareRuns([run('old',1,'pass'),run('new',1,'fail',{tokens:200}),run('old',2,'fail'),run('new',2,'pass'),run('old',3,'infrastructure_error',{tokens:50}),run('new',3,'pass'),run('new',4,'pass',{grader_version:'g2'})] as any,'old','new');
  expect(report.paired_trials).toBe(2);
  expect(report.regressions).toBe(1);
  expect(report.improvements).toBe(1);
  expect(report.baseline.infrastructure_errors).toBe(1);
  expect(report.baseline.total_tokens).toBe(250);
  expect(report.baseline.tokens_per_success).toBe(250);
  expect(report.unpaired_trials).toBe(2);
  expect(report.rows[0].baseline.attempts).toBe(3);
  expect(report.caveats.length).toBeGreaterThan(0);
 });
 test('missing usage stays unknown and reused trial IDs cannot masquerade as independent repetitions',()=>{
  const report=compareRuns([run('old',1,'pass',{tokens:null}),run('old',1,'pass',{tokens:4}),run('new',1,'pass')] as any,'old','new');
  expect(report.baseline.attempts).toBe(1);
  expect(report.baseline.total_tokens).toBe(null);
  expect(report.baseline.tokens_per_success).toBe(null);
 });
});

describe('weekly observations',()=>{
 test('project weeks respect DST and reject a non-Monday start',()=>{
  expect(weekWindow('2026-03-02','America/Los_Angeles')).toEqual({start:'2026-03-02T08:00:00.000Z',end:'2026-03-09T07:00:00.000Z'});
  expect(()=>weekWindow('2026-03-03','Asia/Shanghai')).toThrow('周一');
 });
 test('weekly success denominators and usage coverage preserve unknown values and previous-week cohorts',()=>{
  const events=[event('turn_complete','2026-10-20T00:00:00Z',{session_id:'s',usage:{turn_total_tokens:100},epic:'E001',sprint:'S001',task:'T001'}),event('turn_complete','2026-10-21T00:00:00Z',{session_id:'s',usage:{total_tokens:1000}}),event('verification','2026-10-20T01:00:00Z',{kind:'ac',epic:'E001',sprint:'S001',task:'T001'},'fail'),event('verification','2026-10-20T02:00:00Z',{kind:'ac',epic:'E001',sprint:'S001',task:'T001'},'ok'),event('story_start','2026-10-19T00:00:00Z',{story:'US1'}),event('story_complete','2026-10-20T00:00:00Z',{story:'US1'}),event('turn_complete','2026-10-13T00:00:00Z',{usage:{turn_total_tokens:70}})];
  const report=buildWeeklyReview(events,[],'p','2026-10-19','UTC','2026-10-28T00:00:00Z');
  expect(report.current.known_tokens).toBe(100);
  expect(report.current.token_coverage).toEqual({known:1,total:2,ratio:0.5});
  expect(report.current.first_ac).toEqual({passed:0,total:1,ratio:0});
  expect(report.current.lead_time_hours).toEqual({count:1,p50:24,p90:24});
  expect(report.previous.known_tokens).toBe(70);
  expect(report.current.tokens_per_success).toBe(null);
  expect(report.candidates.length).toBeGreaterThan(0);
 });
});

describe('improvement API durability',()=>{
 test('rejects unauthorized/malformed imports and stores immutable case/run/report/decision versions',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fpg-improve-'));
  const records=new ObservatoryStore(join(dir,'records.db'));const events=new EventStore(':memory:');
  try {
   const handle=createImprovementHandler(events,records,'secret');
   const request=(path:string,body?:any,auth=true)=>handle(new Request('http://local/api/observatory/'+path,{method:body?'POST':'GET',headers:{...(auth?{authorization:'Bearer secret'}:{}),'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})}));
   expect((await request('cases',undefined,false))!.status).toBe(401);
   expect((await request('cases',{id:'c1',project_id:'p',data:{...caseData(),sanitized:false}}))!.status).toBe(400);
   expect((await request('cases',{id:'c1',project_id:'p',data:caseData()}))!.status).toBe(201);
   expect((await request('runs',{id:'r1',project_id:'p',data:run('old',1,'pass',{checks:[{name:'expected output',passed:true}]})}))!.status).toBe(201);
   expect((await request('runs',{id:'r2',project_id:'p',data:run('new',1,'fail',{case_revision:99})}))!.status).toBe(400);
   const weekly=await request('weekly',{project_id:'p',week:'2026-10-19',timezone:'UTC',facts:['observed'],hypotheses:['verify'],actions:['add test']});
   expect(weekly!.status).toBe(201);
   expect(records.list('weekly','p').length).toBe(1);
   const decision=await request('decisions',{project_id:'p',data:{outcome:'observe',reason:'sample too small',evidence:['r1'],actions:['collect more']}});
   expect(decision!.status).toBe(201);
   expect(records.list('decision','p')[0].data.reason).toBe('sample too small');
   expect((await handle(new Request('http://local/api/observatory/runs',{method:'POST',headers:{authorization:'Bearer secret'},body:'{' })))!.status).toBe(400);
  } finally { records.close();events.close();await rm(dir,{recursive:true,force:true}); }
 });
});

describe('explicit isolated runner',()=>{
 test('executes fixture with external graders and never exposes checks to the agent workspace',async()=>{
  const c=normalizeCase(caseData());
  const result=await executeTrial(c,{command:['sh','-c','test -f input.txt && test ! -e checks.json && printf done > output.txt'],timeout_seconds:5});
  expect(result.outcome).toBe('pass');expect(result.checks[0].passed).toBe(true);expect(result.tokens).toBe(null);
 });
 test('reports timeout rather than success on an unfinished agent command',async()=>{
  const result=await executeTrial(normalizeCase(caseData()),{command:['sh','-c','sleep 2'],timeout_seconds:0.05});
  expect(result.outcome).toBe('timeout');
 });
});

test('timeouts remain in success denominator and cross-project comparison requires an explicit scope',async()=>{
 const report=compareRuns([run('old',1,'pass'),run('new',1,'timeout')] as any,'old','new');
 expect(report.candidate.success_rate).toBe(0);expect(report.candidate.scored).toBe(1);expect(report.regressions).toBe(1);
 const records=new ObservatoryStore(':memory:');const events=new EventStore(':memory:');
 try{const res=await createImprovementHandler(events,records,'')(new Request('http://local/api/observatory/compare?baseline=old&candidate=new'));expect(res!.status).toBe(400);}finally{records.close();events.close();}
});

test('imported success requires actual named check evidence',async()=>{
 const records=new ObservatoryStore(':memory:');const events=new EventStore(':memory:');
 try{
  const handle=createImprovementHandler(events,records,'');records.put('case','c1','p',normalizeCase(caseData()));
  const res=await handle(new Request('http://local/api/observatory/runs',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'r',project_id:'p',data:run('new',1,'pass')})}));
  expect(res!.status).toBe(400);
 }finally{records.close();events.close();}
});

test('weekly late-data revision preserves human annotations',()=>{
 const records=new ObservatoryStore(':memory:');const events=new EventStore(':memory:');
 try{
  const first=saveWeeklyReview(events,records,'p','2026-10-19','UTC',{facts:['manual fact'],hypotheses:['cause?'],actions:['check']});
  events.insert(event('turn_complete','2026-10-20T00:00:00Z',{usage:{turn_total_tokens:10}}));
  const next=saveWeeklyReview(events,records,'p','2026-10-19','UTC');
  expect(next.revision).toBe(2);expect(next.data.facts).toEqual(['manual fact']);expect(next.data.current.known_tokens).toBe(10);
  expect(records.history('weekly',first.id).length).toBe(2);
 }finally{records.close();events.close();}
});

test('headline paired summaries exclude unmatched versions and retain all-attempt cost separately',()=>{
 const r=compareRuns([run('old',1,'pass'),run('new',1,'fail'),run('new',2,'pass',{grader_version:'different'})] as any,'old','new');
 expect(r.paired_baseline.attempts).toBe(1);expect(r.paired_candidate.attempts).toBe(1);expect(r.paired_candidate.success_rate).toBe(0);expect(r.candidate.success_rate).toBe(0.5);
});

test('weekly cost per successful delivery uses its lifetime task cohort rather than unrelated weekly spending',()=>{
 const e=[event('story_start','2026-10-10T00:00:00Z',{story:'A'}),event('turn_complete','2026-10-11T00:00:00Z',{story:'A',usage:{turn_total_tokens:20}}),event('turn_complete','2026-10-20T00:00:00Z',{story:'A',usage:{turn_total_tokens:30}}),event('story_complete','2026-10-21T00:00:00Z',{story:'A'}),event('turn_complete','2026-10-22T00:00:00Z',{story:'B',usage:{turn_total_tokens:1000}})];
 const r=buildWeeklyReview(e,[],'p','2026-10-19','UTC','2026-10-28T00:00:00Z');
 expect(r.current.tokens_per_success).toBe(50);expect(r.current.known_tokens).toBe(1030);
});

test('runtime snapshots reject inline credentials instead of archiving secrets',async()=>{
 const records=new ObservatoryStore(':memory:');const events=new EventStore(':memory:');
 try{
  records.put('case','c1','p',normalizeCase(caseData()));
  const h=createImprovementHandler(events,records,'');
  const response=await h(new Request('http://local/api/observatory/runs',{method:'POST',body:JSON.stringify({project_id:'p',data:run('new',1,'fail',{config:{model:'fixed',provider:{api_key:'secret'}}})})}));
  expect(response!.status).toBe(400);expect(records.list('run','p').length).toBe(0);
 }finally{records.close();events.close();}
});

test('benchmark runner --help explains explicit execution without executing a trial',async()=>{
 const child=Bun.spawn([process.execPath,'run','src/benchmark-runner.ts','--help'],{stdout:'pipe',stderr:'pipe'});
 const out=await new Response(child.stdout).text();
 expect(await child.exited).toBe(0);
 expect(out).toContain('--allow-execution');
 expect(out).toContain('--output');
});

test('trial upload retries identical payload for 429 and network errors, but stops on validation errors',async()=>{
 const {uploadTrial}=await import('../src/benchmark-runner.ts');let requests:any[]=[];
 const mock=async(_url:any,init:any)=>{requests.push(init.body);if(requests.length===1)throw new Error('offline');return new Response('{}',{status:requests.length===2?429:201});};
 await uploadTrial({id:'same'},'http://local',undefined,{fetch:mock as any,retryDelayMs:0});
 expect(requests).toEqual(['{"id":"same"}','{"id":"same"}','{"id":"same"}']);
 let rejected=0;await expect(uploadTrial({},'http://local',undefined,{fetch:(async()=>{rejected++;return new Response('{}',{status:400});}) as any,retryDelayMs:0})).rejects.toThrow('400');expect(rejected).toBe(1);
});

test('weekly explicit task refs form a single cohort while shared refs remain unallocated',()=>{
 const ref={task_refs:['p/E001/S001/T001']};const events=[event('story_start','2026-10-19T01:00:00Z',ref),event('turn_complete','2026-10-20T01:00:00Z',{...ref,usage:{turn_total_tokens:100}}),event('story_complete','2026-10-21T01:00:00Z',ref)];
 const report=buildWeeklyReview(events,[],'p','2026-10-19','UTC','2026-10-28T00:00:00Z');expect(report.current.completed_stories).toBe(1);expect(report.current.attribution_coverage.known).toBe(1);expect(report.current.tokens_per_success).toBe(100);expect(report.current.lead_time_hours.p50).toBe(48);
 const shared=buildWeeklyReview([...events,event('turn_complete','2026-10-21T02:00:00Z',{task_refs:['p/E001/S001/T001','p/E001/S001/T002'],usage:{turn_total_tokens:30}})],[],'p','2026-10-19','UTC','2026-10-28T00:00:00Z');expect(shared.current.attribution_coverage.known).toBe(1);expect(shared.current.tokens_per_success).toBeNull();
});
test('check names are unique in frozen cases and imported evidence',()=>{
 expect(()=>normalizeCase({...caseData(),checks:[{name:'required',command:['true']},{name:'required',command:['false']}]})).toThrow('重复');
});
test('a project config id cannot mix runtime snapshots and historical mixtures are diagnostic only',async()=>{
 const r=new ObservatoryStore(':memory:'),e=new EventStore(':memory:');const h=createImprovementHandler(e,r,'');
 const post=(body:any)=>h(new Request('http://local/api/observatory/runs',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}));
 try{r.put('case','c1','p',normalizeCase(caseData()));expect((await post({id:'r1',project_id:'p',data:run('old',1,'fail')}))!.status).toBe(201);expect((await post({id:'r2',project_id:'p',data:run('old',2,'fail',{config:{model:'changed'}})}))!.status).toBe(400);
 const mixed=compareRuns([run('old',1,'pass'),run('old',2,'pass',{config:{model:'changed'}}),run('new',1,'pass'),run('new',2,'pass')] as any,'old','new');expect(mixed.paired_trials).toBe(0);expect(mixed.baseline.attempts).toBe(2);
 }finally{r.close();e.close();}
});

test('contradictory duplicate run check names cannot certify pass',async()=>{
 const {normalizeRun}=await import('../src/benchmarks.ts');
 expect(()=>normalizeRun(run('old',1,'pass',{checks:[{name:'required',passed:true},{name:'required',passed:false}]}))).toThrow('重复');
});

test('CLI preserves completed trial on disk when result upload fails',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fpg-cli-durable-'));let requests=0;
 const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch(){requests++;return new Response('{}',{status:503});}});
 try{
  const c=normalizeCase({...caseData(),checks:[{name:'required',command:['sh','-c','true']}]});
  await Bun.write(join(dir,'case.json'),JSON.stringify({id:'c',project_id:'p',revision:1,data:c}));
  await Bun.write(join(dir,'config.json'),JSON.stringify({config_id:'old',config:{model:'same'}}));
  const path=join(dir,'results.json');
  const child=Bun.spawn([process.execPath,'run','src/benchmark-runner.ts','--case',join(dir,'case.json'),'--config',join(dir,'config.json'),'--output',path,'--endpoint',server.url.toString(),'--allow-execution','--','sh','-c','true'],{stdout:'pipe',stderr:'pipe',env:{...process.env,FPG_TELEMETRY_TOKEN:''}});
  const stderr=await new Response(child.stderr).text();
  expect(await child.exited).toBe(1);expect(requests).toBe(3);expect(stderr).toContain(path);
  const saved=await Bun.file(path).json();expect(saved.items[0].data.outcome).toBe('pass');expect(saved.items[0].data.config_id).toBe('old');
 }finally{server.stop(true);await rm(dir,{recursive:true,force:true});}
});
