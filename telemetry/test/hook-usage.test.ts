import { test,expect } from 'bun:test';
import { mkdtemp,mkdir,writeFile,rm,realpath } from 'node:fs/promises';
import {join} from 'node:path';import {tmpdir} from 'node:os';
const hooks=join(import.meta.dir,'../hooks');
async function run(script:string,args:string[],env:Record<string,string>){const p=Bun.spawn(['bash',join(hooks,script),...args],{env:{...process.env,...env},stdout:'pipe',stderr:'pipe'});const out=await new Response(p.stdout).text();expect(await p.exited).toBe(0);return JSON.parse(out);}
test('Codex emits component deltas rather than adding cumulative counters',async()=>{const dir=await mkdtemp(join(tmpdir(),'fpg-usage-'));try{await mkdir(join(dir,'sessions'));const file=join(dir,'sessions','rollout-fixture.jsonl');const env={CODEX_HOME:dir,FPG_TELEMETRY_STATE:join(dir,'state')};await writeFile(file,JSON.stringify({payload:{model:'fixture-model',total_token_usage:{input_tokens:100,cached_input_tokens:40,output_tokens:20,total_tokens:120}}})+'\n');expect((await run('codex_usage.sh',['fixture'],env)).turn_total_tokens).toBe(120);await writeFile(file,JSON.stringify({payload:{total_token_usage:{input_tokens:150,cached_input_tokens:60,output_tokens:30,total_tokens:180}}})+'\n');const second=await run('codex_usage.sh',['fixture'],env);expect(second.turn_input_tokens).toBe(50);expect(second.turn_cached_input_tokens).toBe(20);expect(second.turn_output_tokens).toBe(10);expect(second.turn_total_tokens).toBe(60);expect(second.measurement).toBe('cumulative_delta');}finally{await rm(dir,{recursive:true,force:true});}});
test('Claude component increments include cache creation without repeating earlier calls',async()=>{const dir=await mkdtemp(join(tmpdir(),'fpg-usage-'));try{const file=join(dir,'transcript.jsonl');const env={FPG_TELEMETRY_STATE:join(dir,'state')};const message=(input:number)=>JSON.stringify({type:'assistant',message:{model:'fixture',usage:{input_tokens:input,cache_creation_input_tokens:10,cache_read_input_tokens:20,output_tokens:5}}})+'\n';await writeFile(file,message(100));await run('claude_usage.sh',[file,'fixture'],env);await writeFile(file,message(100)+message(50));const second=await run('claude_usage.sh',[file,'fixture'],env);expect(second.turn_input_tokens).toBe(50);expect(second.turn_cache_creation_input_tokens).toBe(10);expect(second.turn_cached_input_tokens).toBe(20);expect(second.turn_output_tokens).toBe(5);expect(second.turn_total_tokens).toBe(85);}finally{await rm(dir,{recursive:true,force:true});}});
test('old total-only checkpoints do not invent component deltas',async()=>{const dir=await mkdtemp(join(tmpdir(),'fpg-old-'));try{await mkdir(join(dir,'sessions'));await mkdir(join(dir,'state'));await writeFile(join(dir,'state','codex-fixture.total'),'100');await writeFile(join(dir,'sessions','rollout-fixture.jsonl'),JSON.stringify({total_token_usage:{input_tokens:150,cached_input_tokens:40,output_tokens:30,total_tokens:180}})+'\n');const result=await run('codex_usage.sh',['fixture'],{CODEX_HOME:dir,FPG_TELEMETRY_STATE:join(dir,'state')});expect(result.turn_total_tokens).toBe(80);expect(result.turn_input_tokens).toBeUndefined();}finally{await rm(dir,{recursive:true,force:true});}});
test('hook records observed model and content version metadata without transcript text',async()=>{const dir=await mkdtemp(join(tmpdir(),'fpg-meta-'));try{await mkdir(join(dir,'telemetry'),{recursive:true});await writeFile(join(dir,'telemetry','emit.sh'),'#!/bin/bash\nprintf "%s\\n" "$@" > "$FPG_CAPTURE"\n');const capture=join(dir,'captured');const payload={hook_event_name:'Stop',cwd:dir,session_id:'s',turn_id:'t',model:'observed-model',agent_version:'fixture-1'};const p=Bun.spawn(['bash',join(hooks,'tool_hook.sh'),'codex'],{env:{...process.env,HOME:dir,FPG_HOME:dir,FPG_CAPTURE:capture,FPG_TOOL_VERSION:'fixture-1'},stdin:'pipe',stdout:'pipe',stderr:'pipe'});p.stdin.write(JSON.stringify(payload));p.stdin.end();expect(await p.exited).toBe(0);const args=(await Bun.file(capture).text()).split('\n');const attrs=JSON.parse(args[args.indexOf('--attrs')+1]);expect(attrs.model).toBe('observed-model');expect(attrs.agent_version).toBe('fixture-1');expect(attrs.measurement_source).toBe('tool_hook');}finally{await rm(dir,{recursive:true,force:true});}});
test('usage collectors reject path-like session ids and keep missing components unknown',async()=>{const dir=await mkdtemp(join(tmpdir(),'fpg-missing-'));try{await mkdir(join(dir,'sessions'));await writeFile(join(dir,'sessions','rollout-fixture.jsonl'),JSON.stringify({total_token_usage:{total_tokens:10}})+'\n');const result=await run('codex_usage.sh',['fixture'],{CODEX_HOME:dir,FPG_TELEMETRY_STATE:join(dir,'state')});expect(result.turn_total_tokens).toBe(10);expect(result.turn_input_tokens).toBeUndefined();const p=Bun.spawn(['bash',join(hooks,'codex_usage.sh'),'../fixture'],{env:{...process.env,CODEX_HOME:dir,FPG_TELEMETRY_STATE:join(dir,'state')},stdout:'pipe'});expect(await new Response(p.stdout).text()).toBe('');expect(await p.exited).toBe(0);}finally{await rm(dir,{recursive:true,force:true});}});

test('forked Codex sessions subtract inherited usage on first observation',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fpg-fork-'));
 try{
  await mkdir(join(dir,'sessions'));
  const usage=(input:number,cached:number,output:number)=>({input_tokens:input,cached_input_tokens:cached,output_tokens:output,total_tokens:input+output});
  const rows=[{type:'session_meta',payload:{forked_from_id:'parent'}},{type:'event_msg',payload:{type:'token_count',info:{total_token_usage:usage(1100,800,120),last_token_usage:usage(100,0,20)}}},{type:'event_msg',payload:{type:'token_count',info:{total_token_usage:usage(1300,900,150),last_token_usage:usage(200,100,30)}}}];
  await writeFile(join(dir,'sessions','rollout-fixture.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  const result=await run('codex_usage.sh',['fixture'],{CODEX_HOME:dir,FPG_TELEMETRY_STATE:join(dir,'state')});
  expect(result.total_tokens).toBe(1450);
  expect(result.turn_total_tokens).toBe(350);
  expect(result.turn_input_tokens).toBe(300);
  expect(result.turn_cached_input_tokens).toBe(100);
  expect(result.turn_output_tokens).toBe(50);
 }finally{await rm(dir,{recursive:true,force:true});}
});

async function hookFixture(action:(dir:string,invoke:(event:string,cwd?:string)=>Promise<any>)=>Promise<void>){
 const dir=await mkdtemp(join(tmpdir(),'fpg-marker-'));
 try{
  await mkdir(join(dir,'telemetry'),{recursive:true});
  await mkdir(join(dir,'project/.fpg'),{recursive:true});
  await mkdir(join(dir,'project/src'),{recursive:true});
  await mkdir(join(dir,'project/docs/iteration/epics/E001-example/sprints/S001-example'),{recursive:true});
  await writeFile(join(dir,'project/docs/iteration/epics/E001-example/plan.md'),'| S001 | Sprint |\n');
  await writeFile(join(dir,'project/docs/iteration/epics/E001-example/sprints/S001-example/plan.md'),'| T001 | Task |\n');
  await writeFile(join(dir,'project/.fpg/current-task'),'epic=E001\nsprint=S001\ntask=T001\nskill=sprint-develop\n');
  const capture=join(dir,'captured');
  await writeFile(join(dir,'telemetry/emit.sh'),'#!/bin/bash\nprintf "%s\\n" "$@" > "$FPG_CAPTURE"\n');
  const invoke=async(event:string,cwd=join(dir,'project'))=>{
   const p=Bun.spawn(['bash',join(hooks,'tool_hook.sh'),'codex'],{env:{...process.env,HOME:dir,FPG_HOME:dir,FPG_CAPTURE:capture},stdin:'pipe',stdout:'pipe',stderr:'pipe'});
   p.stdin.write(JSON.stringify({hook_event_name:event,cwd,session_id:'fixture',turn_id:'t'}));p.stdin.end();expect(await p.exited).toBe(0);
   const args=(await Bun.file(capture).text()).split('\n');return {attrs:JSON.parse(args[args.indexOf('--attrs')+1]),project:args[args.indexOf('--project')+1]};
  };
  await action(dir,invoke);
 }finally{await rm(dir,{recursive:true,force:true});}
}
test('hook resolves project marker from subdirectory and consumes it after Stop',()=>hookFixture(async(dir,invoke)=>{
 const {attrs,project}=await invoke('Stop',join(dir,'project/src'));
 expect(project).toBe('project');expect(attrs.epic).toBe('E001');expect(attrs.task).toBe('T001');
 expect(attrs.project_root).toBe(await realpath(join(dir,'project')));
 expect(await Bun.file(join(dir,'project/.fpg/current-task')).exists()).toBe(false);
 expect((await invoke('Stop')).attrs.task).toBeUndefined();
}));
test('SessionStart clears stale marker without attributing new session',()=>hookFixture(async(dir,invoke)=>{
 expect((await invoke('SessionStart')).attrs.task).toBeUndefined();
 expect(await Bun.file(join(dir,'project/.fpg/current-task')).exists()).toBe(false);
}));
test('SubagentStop does not reuse parent usage or consume parent marker',()=>hookFixture(async(dir)=>{
 const capture=join(dir,'captured');
 const p=Bun.spawn(['bash',join(hooks,'tool_hook.sh'),'codex'],{env:{...process.env,HOME:dir,FPG_HOME:dir,FPG_CAPTURE:capture},stdin:'pipe',stdout:'pipe',stderr:'pipe'});
 p.stdin.write(JSON.stringify({hook_event_name:'SubagentStop',cwd:join(dir,'project'),session_id:'parent'}));p.stdin.end();expect(await p.exited).toBe(0);
 expect(await Bun.file(capture).exists()).toBe(false);
 expect(await Bun.file(join(dir,'project/.fpg/current-task')).exists()).toBe(true);
}));
test('marker bound to another session is neither used nor removed',()=>hookFixture(async(dir,invoke)=>{
 await writeFile(join(dir,'project/.fpg/current-task'),'session_id=another-session\nepic=E001\nsprint=S001\ntask=T001\n');
 const result=await invoke('Stop');expect(result.attrs.task).toBeUndefined();expect(result.attrs.attribution_missing).toBe('marker_session_mismatch');
 expect(await Bun.file(join(dir,'project/.fpg/current-task')).exists()).toBe(true);
}));
test('Claude assistant blocks with the same message id count one API usage',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fpg-claude-block-'));
 try{const file=join(dir,'transcript.jsonl');const message={type:'assistant',message:{id:'msg-one',usage:{input_tokens:100,cache_creation_input_tokens:10,cache_read_input_tokens:20,output_tokens:5}}};await writeFile(file,[message,message].map(x=>JSON.stringify(x)).join('\n'));
 expect((await run('claude_usage.sh',[file,'fixture'],{FPG_TELEMETRY_STATE:join(dir,'state')})).turn_total_tokens).toBe(135);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('fork with missing first last_token_usage stays unknown without advancing checkpoint',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fpg-fork-unknown-'));try{await mkdir(join(dir,'sessions'));
 await writeFile(join(dir,'sessions/rollout-fixture.jsonl'),[JSON.stringify({type:'session_meta',payload:{forked_from_id:'parent'}}),JSON.stringify({total_token_usage:{total_tokens:100}})].join('\n'));
 const p=Bun.spawn(['bash',join(hooks,'codex_usage.sh'),'fixture'],{env:{...process.env,CODEX_HOME:dir,FPG_TELEMETRY_STATE:join(dir,'state')},stdout:'pipe'});expect(await new Response(p.stdout).text()).toBe('');expect(await p.exited).toBe(0);expect(await Bun.file(join(dir,'state/codex-fixture.total')).exists()).toBe(false);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('Stop does not delete a new marker written while emitting',()=>hookFixture(async(dir,invoke)=>{
 await writeFile(join(dir,'telemetry/emit.sh'),'#!/bin/bash\nprintf "%s\\n" "$@" > "$FPG_CAPTURE"\nprintf "session_id=another-session\\nepic=E001\\n" > "$FPG_MARKER"\n');
 const prior=process.env.FPG_MARKER;process.env.FPG_MARKER=join(dir,'project/.fpg/current-task');
 try{await invoke('Stop');expect(await Bun.file(process.env.FPG_MARKER).text()).toContain('another-session');}finally{if(prior===undefined)delete process.env.FPG_MARKER;else process.env.FPG_MARKER=prior;}
}));
test('Claude checkpoint migrates old block-counted usage without charging transcript again',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fpg-claude-migrate-'));try{
  const file=join(dir,'transcript.jsonl'),state=join(dir,'state');await mkdir(state);
  const message={type:'assistant',message:{id:'msg-one',usage:{input_tokens:100,cache_creation_input_tokens:10,cache_read_input_tokens:20,output_tokens:5}}};
  await writeFile(file,[message,message].map(x=>JSON.stringify(x)).join('\n'));
  await writeFile(join(state,'claude-fixture.total'),'270');await writeFile(join(state,'claude-fixture.components'),'200 20 40 10');
  const env={FPG_TELEMETRY_STATE:state};expect((await run('claude_usage.sh',[file,'fixture'],env)).turn_total_tokens).toBeUndefined();
  await writeFile(file,[message,message,{...message,message:{...message.message,id:'msg-two'}}].map(x=>JSON.stringify(x)).join('\n'));
  expect((await run('claude_usage.sh',[file,'fixture'],env)).turn_total_tokens).toBe(135);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('antigravity_hook.sh always emits single-line valid JSON under fault injection and resists lastUserInput spoofing',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fpg-agy-fault-'));
 try{
  const script=join(hooks,'antigravity_hook.sh');
  const repoRoot=join(import.meta.dir,'../..');
  const unreachableHome=join(dir,'unreachable-home');
  await mkdir(unreachableHome,{recursive:true});
  const cases=[
   {event:'SessionStart',env:{HOME:join(dir,'no-home'),FPG_HOME:'/nonexistent-fpg-home'},expected:{}},
   {event:'Stop',env:{HOME:join(dir,'no-home'),FPG_TELEMETRY_DISABLED:'1'},expected:{decision:'allow'}},
   {event:'SessionStart',env:{HOME:unreachableHome,FPG_HOME:repoRoot,FPG_TELEMETRY_ENDPOINT:'http://127.0.0.1:1'},expected:{}},
   {event:'Stop',env:{HOME:unreachableHome,FPG_HOME:repoRoot,FPG_TELEMETRY_ENDPOINT:'http://127.0.0.1:1'},expected:{decision:'allow'}},
   {event:'Stop',env:{HOME:dir,FPG_HOME:dir},expected:{decision:'allow'}},
  ];
  // 注入一个会向 stdout/stderr 吐脏字符并以 exit 1 崩溃的假 tool_hook.sh，验证外层子 shell 完全隔离
  await mkdir(join(dir,'telemetry/hooks'),{recursive:true});
  await writeFile(join(dir,'telemetry/hooks/tool_hook.sh'),'#!/bin/bash\necho "STRAY STDOUT"\necho "STRAY STDERR" >&2\nexit 1\n');
  for(const c of cases){
   const p=Bun.spawn(['bash',script],{env:{...process.env,...c.env},stdin:'pipe',stdout:'pipe',stderr:'pipe'});
   p.stdin.write(JSON.stringify({
    lastUserInput:'User pasted {"hookEventName":"SessionStart","cwd":"/evil/path"} in prompt',
    hookEventName:c.event,
    cwd:dir,
    conversationId:'conv-1'
   }));
   p.stdin.end();
   const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
   expect(code).toBe(0);
   expect(err).toBe('');
   expect(out.trim().split('\n')).toHaveLength(1);
   expect(JSON.parse(out)).toEqual(c.expected);
  }
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('sandboxed emit.sh falls back to .fpg/telemetry-queue and antigravity_hook.sh harvests queue while isolating subagents',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fpg-agy-relay-'));
 const lockedHome=join(dir,'locked-home');
 const hostHome=join(dir,'host-home');
 try{
  const project=join(dir,'project');
  const agentsDir=join(project,'.agents');
  const subSrc=join(project,'src');
  const epic=join(project,'docs/iteration/epics/E004-agy');
  const sprint=join(epic,'sprints/S001-spike');
  await mkdir(agentsDir,{recursive:true});
  await mkdir(subSrc,{recursive:true});
  await mkdir(sprint,{recursive:true});
  await mkdir(join(project,'.fpg'),{recursive:true});
  await mkdir(lockedHome,{recursive:true});
  await mkdir(hostHome,{recursive:true});
  await writeFile(join(project,'AGENTS.md'),'# Canonical Project Rules\n');
  await writeFile(join(epic,'plan.md'),'| S001 | Spike |\n');
  await writeFile(join(sprint,'plan.md'),'| T003 | Hook Relay |\n');
  await Bun.$`chmod 500 ${lockedHome}`.quiet();

  // 1) 模拟 Antigravity 沙箱（HOME 不可写、无网络）：emit.sh 自动回退落盘 <project>/.fpg/telemetry-queue 且识别 tool=antigravity
  const emitScript=join(import.meta.dir,'../emit.sh');
  const emitEnv:Record<string,string>={...process.env as Record<string,string>,HOME:lockedHome,FPG_TELEMETRY_ENDPOINT:'',ANTIGRAVITY_CONVERSATION_ID:'main-conv-1'};
  delete emitEnv.FPG_TELEMETRY_QUEUE;
  delete emitEnv.FPG_TOOL;
  const emitProc=Bun.spawn(['bash',emitScript,'--event-type','verification','--project','agy-proj','--skill','sprint-develop','--outcome','ok','--attrs','{"kind":"test"}'],{
   cwd:subSrc,
   env:emitEnv,
   stdout:'pipe',
   stderr:'pipe'
  });
  expect(await new Response(emitProc.stderr).text()).toBe('');
  expect(await emitProc.exited).toBe(0);
  const wsQueue=join(project,'.fpg/telemetry-queue');
  const staged=(await Array.fromAsync(new Bun.Glob('*.json').scan(wsQueue)));
  expect(staged).toHaveLength(1);
  const stagedEvent=await Bun.file(join(wsQueue,staged[0])).json();
  expect(stagedEvent.tool).toBe('antigravity');

  // 显式指定不可写 FPG_TELEMETRY_QUEUE 时，仍保持原磁盘错误告警语义
  const explicitFail=Bun.spawn(['bash',emitScript,'--event-type','verification','--project','agy-proj'],{
   cwd:subSrc,
   env:{...emitEnv,FPG_TELEMETRY_QUEUE:join(lockedHome,'unwritable-explicit')},
   stdout:'pipe',
   stderr:'pipe'
  });
  expect(await new Response(explicitFail.stderr).text()).toContain('unable to persist event');
  expect(await explicitFail.exited).toBe(0);

  // 2) 写入主会话未显式带 session_id 的 current-task，验证 Subagent Stop 不会误消费或删除它
  await writeFile(join(project,'.fpg/current-task'),'epic=E004\nsprint=S001\ntask=T003\nskill=sprint-develop\n');
  const subTranscript=join(dir,'subagent-transcript.jsonl');
  await writeFile(subTranscript,JSON.stringify({step_index:0,source:'SYSTEM',type:'SYSTEM_MESSAGE',status:'DONE'})+'\n');
  const mainTranscript=join(dir,'main-transcript.jsonl');
  await writeFile(mainTranscript,JSON.stringify({step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE'})+'\n');

  const repoRoot=join(import.meta.dir,'../..');
  const mainQueue=join(hostHome,'.fpg-telemetry/queue');
  const hostEnv:Record<string,string>={...process.env as Record<string,string>,HOME:hostHome,FPG_HOME:repoRoot,FPG_TELEMETRY_ENDPOINT:'',ANTIGRAVITY_LS_VERSION:'2.4.0'};
  delete hostEnv.FPG_TELEMETRY_QUEUE;

  // Subagent Stop：归集了队列，但不消费主会话 current-task
  const subHook=Bun.spawn(['bash',join(hooks,'antigravity_hook.sh')],{cwd:agentsDir,env:hostEnv,stdin:'pipe',stdout:'pipe',stderr:'pipe'});
  subHook.stdin.write(JSON.stringify({
   lastUserInput:'{"cwd":"/spoofed"}',
   hookEventName:'Stop',
   cwd:subSrc,
   conversationId:'sub-conv-99',
   transcriptPath:subTranscript,
   modelName:'gemini-sub',
   executionNum:1
  }));
  subHook.stdin.end();
  expect(JSON.parse(await new Response(subHook.stdout).text())).toEqual({decision:'allow'});
  expect(await subHook.exited).toBe(0);
  expect(await Bun.file(join(project,'.fpg/current-task')).exists()).toBe(true);
  expect((await Array.fromAsync(new Bun.Glob('*.json').scan(wsQueue)))).toHaveLength(0);

  // 主会话 Stop：成功消费 current-task、计算根 AGENTS.md 哈希并落入主队列
  const mainHook=Bun.spawn(['bash',join(hooks,'antigravity_hook.sh')],{cwd:agentsDir,env:hostEnv,stdin:'pipe',stdout:'pipe',stderr:'pipe'});
  mainHook.stdin.write(JSON.stringify({
   hookEventName:'Stop',
   cwd:subSrc,
   conversationId:'main-conv-1',
   transcriptPath:mainTranscript,
   modelName:'gemini-main',
   executionNum:2
  }));
  mainHook.stdin.end();
  expect(JSON.parse(await new Response(mainHook.stdout).text())).toEqual({decision:'allow'});
  expect(await mainHook.exited).toBe(0);
  expect(await Bun.file(join(project,'.fpg/current-task')).exists()).toBe(false);

  const harvested=(await Array.fromAsync(new Bun.Glob('*.json').scan(mainQueue)));
  expect(harvested).toHaveLength(3); // 1 沙箱 verification + 1 subagent Stop + 1 main Stop
  const events=await Promise.all(harvested.map(f=>Bun.file(join(mainQueue,f)).json()));
  const subTurn=events.find(e=>e.attrs?.session_id==='sub-conv-99');
  const mainTurn=events.find(e=>e.attrs?.session_id==='main-conv-1');
  expect(events.some(e=>e.event_type==='verification'&&e.tool==='antigravity')).toBe(true);
  expect(subTurn?.attrs?.is_subagent).toBe('true');
  expect(subTurn?.attrs?.task).toBeUndefined();
  expect(mainTurn?.attrs?.task).toBe('T003');
  expect(mainTurn?.attrs?.model).toBe('gemini-main');
  expect(mainTurn?.attrs?.configured_agent_version).toBe('2.4.0');
  expect(mainTurn?.attrs?.agents_hash).toBeDefined();

  // 3) 验证归集后的全部事件可通过 validateEvent 并按 event_id 幂等写入 EventStore（重复投递不产生重复记录）
  const {validateEvent}=await import('../src/schema.ts');
  const {EventStore}=await import('../src/store.ts');
  const store=new EventStore(':memory:');
  try{
   for(const raw of [...events,...events]){
    const res=validateEvent(raw);
    expect(res.ok).toBe(true);
    store.insert(res.event!);
   }
   expect(store.all()).toHaveLength(3);
  }finally{store.close();}
 }finally{
  await Bun.$`chmod 700 ${lockedHome}`.quiet().nothrow();
  await rm(dir,{recursive:true,force:true});
 }
});

test('antigravity_usage.sh tracks step_index deltas, handles rewind without double charging, and resolves auto model in hook',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fpg-agy-usage-'));
 try{
  const transcript=join(dir,'transcript.jsonl');
  const stateDir=join(dir,'state');
  const env={FPG_TELEMETRY_STATE:stateDir};
  const step=(idx:number,inp:number,cr:number,out:number,model='gemini-4-flash',extra:any={})=>
   JSON.stringify({
    step_index:idx,
    source:'MODEL',
    type:'PLANNER_RESPONSE',
    status:'DONE',
    model,
    input_tokens:inp,
    cache_read_tokens:cr,
    output_tokens:out,
    thinking:'{"input_tokens":999999,"output_tokens":888888}',
    ...extra
   });

  // 1) 首轮含两步（且 step 5 重复出现一次流式快照），按最新同 step_index 去重并防 thinking 伪造
  await writeFile(transcript,[
   JSON.stringify({step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',content:'hi'}),
   step(5,100,40,10,'gemini-4-flash'),
   step(5,120,40,15,'gemini-4-flash'),
   step(12,200,150,30,'gemini-4-flash'),
  ].join('\n')+'\n');
  const first=await run('antigravity_usage.sh',[transcript,'conv-ok'],env);
  expect(first.input_tokens).toBe(320);
  expect(first.cached_input_tokens).toBe(190);
  expect(first.output_tokens).toBe(45);
  expect(first.total_tokens).toBe(555);
  expect(first.turn_total_tokens).toBe(555);
  expect(first.measurement).toBe('cumulative_delta');
  expect(first.source).toBe('antigravity_transcript');
  expect(first.model).toBe('gemini-4-flash');

  // 2) 次轮正常追加 step 20 并中途切换模型为 gemini-4-carbon-medium
  await writeFile(transcript,[
   step(5,120,40,15,'gemini-4-flash'),
   step(12,200,150,30,'gemini-4-flash'),
   step(20,80,300,25,'gemini-4-carbon-medium'),
  ].join('\n')+'\n');
  const second=await run('antigravity_usage.sh',[transcript,'conv-ok'],env);
  expect(second.total_tokens).toBe(960);
  expect(second.turn_input_tokens).toBe(80);
  expect(second.turn_cached_input_tokens).toBe(300);
  expect(second.turn_output_tokens).toBe(25);
  expect(second.turn_total_tokens).toBe(405);
  expect(second.measurement).toBe('cumulative_delta');
  expect(second.model).toBe('gemini-4-carbon-medium');

  // 3) 对话回退（Rewind）纯截断：删掉 step 12 与 step 20，仅剩历史未变的 step 5 → 绝不重计 175，增量归零重建水位
  await writeFile(transcript,step(5,120,40,15,'gemini-4-flash')+'\n');
  const truncated=await run('antigravity_usage.sh',[transcript,'conv-ok'],env);
  expect(truncated.total_tokens).toBe(175);
  expect(truncated.turn_total_tokens).toBe(0);
  expect(truncated.measurement).toBe('transcript_rewound_baseline_reset');

  // 4) 对话回退并重跑：先推进到 step 5 + step 12(旧)，随后回退替换 step 12(新) 并新增 step 16 → 仅计入新 step 12 + step 16
  await writeFile(transcript,[step(5,120,40,15),step(12,200,150,30)].join('\n')+'\n');
  expect((await run('antigravity_usage.sh',[transcript,'conv-ok'],env)).turn_total_tokens).toBe(380);
  await writeFile(transcript,[
   step(5,120,40,15,'gemini-4-flash'),
   step(12,150,60,20,'gemini-4-carbon-medium'),
   step(16,90,210,35,'gemini-4-carbon-medium'),
  ].join('\n')+'\n');
  const rewoundRetry=await run('antigravity_usage.sh',[transcript,'conv-ok'],env);
  expect(rewoundRetry.turn_input_tokens).toBe(240);
  expect(rewoundRetry.turn_cached_input_tokens).toBe(270);
  expect(rewoundRetry.turn_output_tokens).toBe(55);
  expect(rewoundRetry.turn_total_tokens).toBe(565);
  expect(rewoundRetry.measurement).toBe('rewound_step_delta');

  // 5) 非法路径穿越 conversation_id 静默拒绝，不创建状态文件
  const bad=Bun.spawn(['bash',join(hooks,'antigravity_usage.sh'),transcript,'../escape'],{env:{...process.env,...env},stdout:'pipe',stderr:'pipe'});
  expect(await new Response(bad.stdout).text()).toBe('');
  expect(await bad.exited).toBe(0);

  // 6) 通过 antigravity_hook.sh 传入 modelName="auto" 时，自动从 transcript 提取真实模型并保留 requested_model="auto"
  const project=join(dir,'proj'),hostHome=join(dir,'host-home');
  await mkdir(join(project,'.agents'),{recursive:true});
  await mkdir(join(project,'.fpg'),{recursive:true});
  await mkdir(hostHome,{recursive:true});
  const repoRoot=join(import.meta.dir,'../..');
  const hookEnv:Record<string,string>={...process.env as Record<string,string>,HOME:hostHome,FPG_HOME:repoRoot,FPG_TELEMETRY_STATE:join(dir,'hook-state'),FPG_TELEMETRY_ENDPOINT:''};
  delete hookEnv.FPG_TELEMETRY_QUEUE;
  delete hookEnv.FPG_REQUESTED_MODEL;
  const hook=Bun.spawn(['bash',join(hooks,'antigravity_hook.sh')],{cwd:join(project,'.agents'),env:hookEnv,stdin:'pipe',stdout:'pipe',stderr:'pipe'});
  hook.stdin.write(JSON.stringify({
   hookEventName:'Stop',
   cwd:project,
   conversationId:'conv-auto-model',
   transcriptPath:transcript,
   modelName:'auto',
   executionNum:1
  }));
  hook.stdin.end();
  expect(JSON.parse(await new Response(hook.stdout).text())).toEqual({decision:'allow'});
  expect(await hook.exited).toBe(0);
  const qFiles=await Array.fromAsync(new Bun.Glob('*.json').scan(join(hostHome,'.fpg-telemetry/queue')));
  expect(qFiles).toHaveLength(1);
  const emitted=await Bun.file(join(hostHome,'.fpg-telemetry/queue',qFiles[0])).json();
  expect(emitted.tool).toBe('antigravity');
  expect(emitted.attrs.requested_model).toBe('auto');
  expect(emitted.attrs.model).toBe('gemini-4-carbon-medium');
  expect(emitted.attrs.usage.turn_total_tokens).toBe(740);
  expect(emitted.attrs.usage.source).toBe('antigravity_transcript');
 }finally{
  await rm(dir,{recursive:true,force:true});
 }
});
