// Explicit local execution only. HTTP never invokes this runner.
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizeCase, type BenchmarkCase } from './benchmarks.ts';

export interface ExecuteOptions { command:string[]; timeout_seconds?:number; env?:Record<string,string> }
async function commandResult(command:string[],cwd:string,timeout_seconds:number,env:Record<string,string>={}){
  if(!command.length||command.some(v=>typeof v!=='string'||v.includes('\0')))throw new Error('command 必须是命令数组');
  let child:ReturnType<typeof Bun.spawn>;
  try{child=Bun.spawn(command,{cwd,env:{PATH:process.env.PATH??'',TMPDIR:process.env.TMPDIR??'/tmp',...env},stdin:'ignore',stdout:'ignore',stderr:'ignore',...(process.platform==='win32'?{}:{detached:true})});}catch{return {exit_code:null,timed_out:false,spawn_error:true};}
  let timed_out=false;
  const timeout=setTimeout(()=>{timed_out=true;try{if(process.platform!=='win32')process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}catch{child.kill('SIGKILL');}},Math.max(1,timeout_seconds*1000));
  const exit_code=await child.exited;clearTimeout(timeout);return {exit_code,timed_out,spawn_error:false};
}
export async function executeTrial(c:BenchmarkCase,options:ExecuteOptions){
  const root=await mkdtemp(join(tmpdir(),'fpg-trial-'));const workspace=join(root,'workspace');await mkdir(workspace);
  const start=performance.now();const checks:{name:string;passed:boolean;exit_code:number|null}[]=[];
  try {
    // The caller may pass JSON directly; revalidate paths and hashes at execution boundary.
    const frozen=normalizeCase(c);
    for(const file of frozen.files){const path=join(workspace,file.path);await mkdir(dirname(path),{recursive:true});await writeFile(path,file.content);}
    const timeout=options.timeout_seconds??frozen.budget.timeout_seconds;
    if(!Number.isFinite(timeout)||timeout<=0||timeout>86400)throw new Error('timeout_seconds 非法');
    const agent=await commandResult(options.command,workspace,timeout,{...options.env,FPG_BENCHMARK_PROMPT:frozen.prompt});
    let outcome:'pass'|'fail'|'timeout'|'infrastructure_error'|'grader_error'=agent.timed_out?'timeout':agent.spawn_error?'infrastructure_error':agent.exit_code===0?'pass':'fail';
    if(outcome==='pass')for(const check of frozen.checks){
      const remaining=timeout-(performance.now()-start)/1000;
      if(remaining<=0){outcome='timeout';break;}
      const result=await commandResult(check.command,workspace,remaining);
      checks.push({name:check.name,passed:result.exit_code===0&&!result.timed_out,exit_code:result.exit_code});
      if(result.spawn_error)outcome='grader_error';else if(result.timed_out)outcome='timeout';else if(result.exit_code!==0&&outcome==='pass')outcome='fail';
    }
    return {outcome,tokens:null,execution_seconds:(performance.now()-start)/1000,checks,agent_exit_code:agent.exit_code,measurement:'local_process_wall_clock',runner_version:'fpg-local-v1'};
  } finally {await rm(root,{recursive:true,force:true});}
}
export async function uploadTrial(payload:unknown,endpoint:string,token?:string,options:{fetch?:typeof fetch;retryDelayMs?:number}={}){
  const url=new URL(endpoint);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw new Error('endpoint 必须是无凭据 HTTP(S) 地址');
  for(let attempt=0;attempt<3;attempt++){let result:Response|undefined;try{result=await (options.fetch??fetch)(new URL('/api/observatory/runs',url),{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(payload)});}catch{}
    if(result?.ok)return;if(result&&result.status!==429&&result.status<500)throw new Error('上报被拒绝 HTTP '+result.status);if(attempt<2)await new Promise(r=>setTimeout(r,(options.retryDelayMs??250)*2**attempt));
  }throw new Error('上报重试失败');
}
async function main(){
  const args=process.argv.slice(2);const separator=args.indexOf('--');
  if(args.includes('--help')){console.log('用法: bun run src/benchmark-runner.ts --case case.json --config config.json --allow-execution [--repeat 3] [--trial-start 1] [--output results.json] [--endpoint URL] -- <agent command...>\ncase.json: API 冻结记录 {id,project_id,revision,data}；config.json: {config_id,config:{model,skill_hash,tool_version,...}}。\n结果先保存 --output；有 endpoint 且未指定 output 时使用临时目录。上传凭据来自 FPG_TELEMETRY_TOKEN。只执行已审查命令，目录隔离不是操作系统沙箱。');return;}
  if(separator<0||!args.includes('--allow-execution'))throw new Error('用法: bun run src/benchmark-runner.ts --case <case.json> --config <config.json> --allow-execution -- <agent command...>');
  const value=(key:string)=>{const i=args.indexOf(key);return i>=0?args[i+1]:undefined;};
  const path=value('--case'),configPath=value('--config');if(!path||!configPath)throw new Error('需要 --case 和 --config');
  const input=JSON.parse(await readFile(path,'utf8'));const c=normalizeCase(input.data??input);const config=JSON.parse(await readFile(configPath,'utf8'));
  const repeats=Number(value('--repeat')??1);if(!Number.isInteger(repeats)||repeats<1||repeats>100)throw new Error('--repeat 必须为 1–100');
  const offset=Number(value('--trial-start')??1);if(!Number.isInteger(offset)||offset<1)throw new Error('--trial-start 必须为正整数');
  if(!input.id||!input.revision||!input.project_id)throw new Error('case.json 需要 API 返回的 id/revision/project_id 冻结记录');
  if(typeof config.config_id!=='string'||!config.config||typeof config.config!=='object')throw new Error('config.json 需要 config_id/config');
  const command=args.slice(separator+1);const outcomes=[];const endpoint=value('--endpoint');
  let output=value('--output');if(endpoint&&!output)output=join(await mkdtemp(join(tmpdir(),'fpg-results-')),'results.json');
  for(let i=0;i<repeats;i++){
    const result=await executeTrial(c,{command});
    const run={case_id:input.id,case_revision:input.revision,config_id:config.config_id,config:config.config,trial:offset+i,...result,dataset:c.dataset,grader_version:c.grader_version,environment:c.environment,budget:c.budget};
    const payload={id:`${input.project_id}/${config.config_id}/${input.id}/${input.revision}/${offset+i}`,project_id:input.project_id,data:run};
    outcomes.push(payload);
    if(output)await writeFile(output,JSON.stringify({items:outcomes},null,2)+'\n',{mode:0o600});
    if(endpoint){try{await uploadTrial(payload,endpoint,process.env.FPG_TELEMETRY_TOKEN);}catch{throw new Error('上报失败；完整运行结果保留在 '+output);}}
  }
  if(output)process.stderr.write('运行结果已保存 '+output+'\n');
  process.stdout.write(JSON.stringify({items:outcomes},null,2)+'\n');
}
if(import.meta.main)main().catch(error=>{process.stderr.write((error instanceof Error?error.message:'运行失败')+'\n');process.exitCode=1;});
