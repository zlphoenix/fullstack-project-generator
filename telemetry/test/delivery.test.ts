import{test,expect}from'bun:test';
import{mkdtemp,mkdir,writeFile,readdir,rm}from'node:fs/promises';import{join}from'node:path';import{tmpdir}from'node:os';
const emit=join(import.meta.dir,'../emit.sh');
async function invoke(dir:string,endpoint:string){return Bun.spawn(['bash',emit,'--event-type','turn_complete','--project','fixture','--attrs','{"epic":"E001","sprint":"S001","task":"T001","usage":{"turn_total_tokens":42}}'],{env:{...process.env,HOME:dir,FPG_TELEMETRY_QUEUE:join(dir,'queue'),FPG_TELEMETRY_ENDPOINT:endpoint,FPG_TELEMETRY_TOKEN:'',FPG_TELEMETRY_DISABLED:'0'},stdout:'pipe',stderr:'pipe'});}
test('new event is durable before first HTTP attempt and 429 preserves it for retry',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fpg-delivery-'));let server:any;try{
 let reject=true,persisted=false;const received=new Map<string,any>();
 server=Bun.serve({port:0,hostname:'127.0.0.1',async fetch(req){const e=await req.json();const files=await readdir(join(dir,'queue'));persisted=files.some(f=>f.endsWith('.json'));if(reject)return new Response('',{status:429});received.set(e.event_id,e);return Response.json({ok:true});}});
 let p=await invoke(dir,server.url.toString());expect(await p.exited).toBe(0);expect(persisted).toBe(true);
 const files=(await readdir(join(dir,'queue'))).filter(f=>f.endsWith('.json'));expect(files).toHaveLength(1);const first=await Bun.file(join(dir,'queue',files[0])).json();
 reject=false;p=await invoke(dir,server.url.toString());expect(await p.exited).toBe(0);
 expect(received.get(first.event_id).attrs.usage.turn_total_tokens).toBe(42);expect(received.size).toBe(2);
 expect((await readdir(join(dir,'queue'))).filter(f=>f.endsWith('.json'))).toHaveLength(0);
 }finally{server?.stop(true);await rm(dir,{recursive:true,force:true});}
});
test('hook timeout cannot lose new event behind a slow historical backlog',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fpg-backlog-'));let server:any;try{
 await mkdir(join(dir,'queue'));for(let i=0;i<5;i++)await writeFile(join(dir,'queue',`old-${i}.json`),JSON.stringify({event_id:'old-'+i}));
 server=Bun.serve({port:0,hostname:'127.0.0.1',async fetch(){await Bun.sleep(2000);return Response.json({ok:true});}});
 const p=await invoke(dir,server.url.toString());await Bun.sleep(400);p.kill();await p.exited;
 const files=(await readdir(join(dir,'queue'))).filter(f=>f.endsWith('.json'));const records=await Promise.all(files.map(f=>Bun.file(join(dir,'queue',f)).json()));
 expect(records.some(e=>e.project_id==='fixture'&&e.attrs.usage.turn_total_tokens===42)).toBe(true);
 }finally{server?.stop(true);await rm(dir,{recursive:true,force:true});}
});
test('fresh task hook stores attribution and real usage offline, retries into SQLite once',async()=>{
 const {EventStore}=await import('../src/store.ts');const {createTelemetryHandler}=await import('../src/server.ts');
 const dir=await mkdtemp(join(tmpdir(),'fpg-fresh-task-'));let server:any;const store=new EventStore(':memory:');
 try{
 const root=join(dir,'project'),epic=join(root,'docs/iteration/epics/E001-example'),sprint=join(epic,'sprints/S001-example');
 await mkdir(sprint,{recursive:true});await mkdir(join(root,'.fpg'));await mkdir(join(dir,'codex/sessions'),{recursive:true});
 await writeFile(join(epic,'plan.md'),'| S001 | Sprint |\n');await writeFile(join(sprint,'plan.md'),'| T001 | New Task |\n');
 await writeFile(join(root,'.fpg/current-task'),'session_id=fresh\nepic=E001\nsprint=S001\ntask=T001\nskill=sprint-develop\n');
 await writeFile(join(dir,'codex/sessions/rollout-fresh.jsonl'),JSON.stringify({total_token_usage:{input_tokens:100,cached_input_tokens:50,output_tokens:20,total_tokens:120}})+'\n');
 const env={...process.env,HOME:dir,FPG_HOME:join(import.meta.dir,'../..'),CODEX_HOME:join(dir,'codex'),FPG_TELEMETRY_STATE:join(dir,'state'),FPG_TELEMETRY_QUEUE:join(dir,'queue'),FPG_TELEMETRY_ENDPOINT:'',FPG_TELEMETRY_DISABLED:'0'};
 const hook=Bun.spawn(['bash',join(import.meta.dir,'../hooks/tool_hook.sh'),'codex'],{env,stdin:'pipe',stdout:'pipe',stderr:'pipe'});hook.stdin.write(JSON.stringify({hook_event_name:'Stop',cwd:root,session_id:'fresh',turn_id:'first'}));hook.stdin.end();expect(await hook.exited).toBe(0);
 const files=(await readdir(join(dir,'queue'))).filter(f=>f.endsWith('.json'));expect(files).toHaveLength(1);const event=await Bun.file(join(dir,'queue',files[0])).json();expect(event.attrs.task).toBe('T001');expect(event.attrs.usage.turn_total_tokens).toBe(120);
 server=Bun.serve({port:0,hostname:'127.0.0.1',fetch:createTelemetryHandler(store,'')});
 const replay=await invoke(dir,server.url.toString());expect(await replay.exited).toBe(0);
 expect(store.all().find(e=>e.event_id===event.event_id)?.attrs.usage.turn_total_tokens).toBe(120);
 await fetch(new URL('/events',server.url),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(event)});
 expect(store.all().filter(e=>e.event_id===event.event_id)).toHaveLength(1);
 }finally{server?.stop(true);store.close();await rm(dir,{recursive:true,force:true});}
});

test('antigravity_hook.sh Stop harvests sandbox .fpg/telemetry-queue and delivers idempotently to HTTP collector',async()=>{
 const {EventStore}=await import('../src/store.ts');const {createTelemetryHandler}=await import('../src/server.ts');
 const dir=await mkdtemp(join(tmpdir(),'fpg-agy-http-'));let server:any;const store=new EventStore(':memory:');
 try{
  const project=join(dir,'project'),lockedHome=join(dir,'locked-home'),hostHome=join(dir,'host-home');
  await mkdir(join(project,'.agents'),{recursive:true});await mkdir(join(project,'.fpg'),{recursive:true});
  await mkdir(lockedHome,{recursive:true});await mkdir(hostHome,{recursive:true});
  await Bun.$`chmod 500 ${lockedHome}`.quiet();

  // 沙箱内产生一条待发事件落入 <project>/.fpg/telemetry-queue
  const sandboxEnv:Record<string,string>={...process.env as Record<string,string>,HOME:lockedHome,FPG_TELEMETRY_ENDPOINT:'',ANTIGRAVITY_AGENT:'1'};
  delete sandboxEnv.FPG_TELEMETRY_QUEUE;
  const stagedProc=Bun.spawn(['bash',emit,'--event-type','verification','--project','agy-live','--outcome','ok'],{cwd:project,env:sandboxEnv,stdout:'pipe',stderr:'pipe'});
  expect(await stagedProc.exited).toBe(0);
  const wsFiles=(await readdir(join(project,'.fpg/telemetry-queue'))).filter(f=>f.endsWith('.json'));
  expect(wsFiles).toHaveLength(1);
  const stagedPayload=await Bun.file(join(project,'.fpg/telemetry-queue',wsFiles[0])).json();

  // 启动真实 HTTP 收集器，触发宿主侧 antigravity_hook.sh Stop，一次归集并连同当前 turn_complete 一起送达入库
  server=Bun.serve({port:0,hostname:'127.0.0.1',fetch:createTelemetryHandler(store,'')});
  const hookEnv:Record<string,string>={...process.env as Record<string,string>,HOME:hostHome,FPG_HOME:join(import.meta.dir,'../..'),FPG_TELEMETRY_ENDPOINT:server.url.toString(),FPG_TELEMETRY_TOKEN:'',FPG_TELEMETRY_DISABLED:'0'};
  delete hookEnv.FPG_TELEMETRY_QUEUE;
  const hook=Bun.spawn(['bash',join(import.meta.dir,'../hooks/antigravity_hook.sh')],{cwd:join(project,'.agents'),env:hookEnv,stdin:'pipe',stdout:'pipe',stderr:'pipe'});
  hook.stdin.write(JSON.stringify({hookEventName:'Stop',cwd:project,conversationId:'conv-live',executionNum:1}));
  hook.stdin.end();
  expect(JSON.parse(await new Response(hook.stdout).text())).toEqual({decision:'allow'});
  expect(await hook.exited).toBe(0);
  expect(store.all().some(e=>e.event_id===stagedPayload.event_id)).toBe(true);
  expect(store.all().some(e=>e.event_type==='turn_complete')).toBe(true);
  // 重复投递同一 event_id 保持幂等
  await fetch(new URL('/events',server.url),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(stagedPayload)});
  expect(store.all().filter(e=>e.event_id===stagedPayload.event_id)).toHaveLength(1);
 }finally{
  await Bun.$`chmod 700 ${join(dir,'locked-home')}`.quiet().nothrow();
  server?.stop(true);store.close();await rm(dir,{recursive:true,force:true});
 }
});
