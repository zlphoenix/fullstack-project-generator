// Read-only Git providers. Credentials stay in the service environment, never in records.
import type { ObservatoryStore } from './observatory-store.ts';

export interface RepositoryConfig { id: string; provider: 'gitlab'|'github'|'local'; base_url?: string; repository: string; default_branch?: string; token_env?: string; document_paths?: string[]; }
type Obj = Record<string, any>;
export interface SyncOptions { retryDelayMs?: number; fetch?: typeof fetch; now?: Date; }
export interface SyncResult { project_id:string;status:'ok'|'failed'|'busy';started_at:string;finished_at:string;repositories: {repository_id:string;status:string;count:number;error?:string}[]; }
const inFlight = new WeakMap<ObservatoryStore, Set<string>>();
const digest=(value:string)=>new Bun.CryptoHasher('sha256').update(value).digest('hex');
const idFor=(project:string,repo:string,type:string,id:string|number)=>`${project}:${repo}:${type}:${id}`;
const union=(...arrays:string[][])=>[...new Set(arrays.flat())];

export function extractTaskRefs(text:string, project:string):string[] {
 const refs=text.match(/[A-Za-z0-9_.-]+\/E\d{3,}\/S\d{3,}\/T\d{3,}(?![\dA-Za-z])/g)??[];
 return [...new Set(refs.filter(r=>r.startsWith(`${project}/`)))];
}
export function validateDocumentPath(path:string):void {
 if(!path || path.startsWith('/') || path.includes('\\') || path.split('/').some(p=>p==='..'||p==='.'||!p) || /[\0\r\n]/.test(path))throw Error('Invalid repository document path');
 if(path.split('/').some(part=>/^(?:\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)(?:\..*)?)$/i.test(part)))throw Error('Credential files cannot be snapshotted');
 if(!/\.(md|txt|json|ya?ml|xml|csv|toml)$/i.test(path))throw Error('Only selected text documents and structured reports may be snapshotted');
}
export function repositoryLink(repo:RepositoryConfig, commit:string, path?:string, current=false):string {
 const base=new URL(repo.base_url||(repo.provider==='github'?'https://github.com':'https://gitlab.com'));
 if(!/^https?:$/.test(base.protocol)||base.username||base.password)throw Error('Invalid repository URL');
 const root=`${base.origin}${base.pathname.replace(/\/$/,'')}/${repo.repository.split('/').map(encodeURIComponent).join('/')}`;
 return path?`${root}/${repo.provider==='gitlab'?'-/blob':'blob'}/${encodeURIComponent(current?(repo.default_branch||'HEAD'):commit)}/${path.split('/').map(encodeURIComponent).join('/')}`:root;
}
function config(value:Obj):RepositoryConfig {
 if(!value||typeof value.id!=='string'||!value.id||!['gitlab','github','local'].includes(value.provider)||typeof value.repository!=='string'||!value.repository)throw Error('Invalid repository configuration');
 if(value.token_env && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.token_env))throw Error('Invalid credential environment reference');
 if(value.token||value.password||value.access_token)throw Error('Store a credential environment reference, not a secret');
 for(const p of value.document_paths??[])validateDocumentPath(p);
 repositoryLink(value as RepositoryConfig,'HEAD');return value as RepositoryConfig;
}
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));

async function providerRecords(repo:RepositoryConfig, project:string, since:string, options:SyncOptions, lookback=since, retained:Obj[]=[]):Promise<{artifacts:Obj[];evidence:Obj[]}> {
 const f=options.fetch??fetch; const origin=new URL(repo.base_url||(repo.provider==='github'?'https://api.github.com':'https://gitlab.com'));
 const github=repo.provider==='github';
 const apiBase=github?(origin.hostname==='github.com'?'https://api.github.com':origin.href.replace(/\/$/,'')):origin.href.replace(/\/$/,'')+'/api/v4';
 const projectPath=github?`/repos/${repo.repository.split('/').map(encodeURIComponent).join('/')}`:`/projects/${encodeURIComponent(repo.repository)}`;
 const secret=repo.token_env?process.env[repo.token_env]:undefined;
 if(repo.token_env&&!secret)throw Error(`Credential environment variable ${repo.token_env} is not set`);
 const headers:Record<string,string>={Accept:'application/json'};
 if(secret)headers[github?'Authorization':'PRIVATE-TOKEN']=github?`Bearer ${secret}`:secret;
 const request=async(path:string,optional=false):Promise<Response>=>{
  const url=new URL(apiBase+projectPath+path); // Never follow provider pagination URLs to another origin.
  for(let attempt=0;attempt<3;attempt++) {
   let response:Response;
   try{response=await f(url,{headers,redirect:'error',signal:AbortSignal.timeout(30000)});}catch{if(attempt===2)throw Error('Provider network request failed');await sleep(options.retryDelayMs??250*(2**attempt));continue;}
   if(response.ok||(optional&&[403,404].includes(response.status)))return response;
   if((response.status===429||response.status>=500)&&attempt<2){const seconds=Number(response.headers.get('retry-after'));await sleep(options.retryDelayMs??Math.min(Number.isFinite(seconds)&&seconds>0?seconds*1000:250*(2**attempt),5000));continue;}
   throw Error(`Provider HTTP ${response.status}`);
  }
  throw Error('Provider retry limit reached');
 };
 const list=async(path:string,key?:string):Promise<Obj[]>=>{
  const out:Obj[]=[];let page=1;
  while(page<=1000){const sep=path.includes('?')?'&':'?';const response=await request(`${path}${sep}per_page=100&page=${page}`);const data=await response.json();const rows=key?data[key]:data;if(!Array.isArray(rows))throw Error('Malformed provider collection');out.push(...rows);
   const next=response.headers.get('x-next-page');const link=response.headers.get('link')||'';
   if(next){const n=Number(next);if(!Number.isInteger(n)||n<=page)throw Error('Invalid provider pagination');page=n;continue;}
   if(github&&/rel="next"/.test(link)){page++;continue;}if(rows.length===100){page++;continue;}return out;
  }throw Error('Provider pagination limit exceeded');
 };
 const artifacts:Obj[]=[];const evidence:Obj[]=[];const refsByCommit=new Map<string,string[]>();for(const a of retained){if(a.commit)refsByCommit.set(a.commit,union(refsByCommit.get(a.commit)||[],a.task_refs||[]));}
 const item=(type:string,id:string|number,title:string,state:string,url:string,commit:string,refs:string[],source:Obj={},extra:Obj={})=>{
  const value={repository_id:repo.id,provider:repo.provider,type,external_id:String(id),title:title||'',state:state||'unknown',url:url||'',commit:commit||'',task_refs:refs,source,...extra};artifacts.push(value);return value;
 };
 const mrs=await list(github?'/pulls?state=all&sort=updated&direction=desc':`/merge_requests?scope=all&updated_after=${encodeURIComponent(since)}`);
 for(const mr of mrs){if(github&&mr.updated_at&&Date.parse(mr.updated_at)<Date.parse(since))continue;const n=github?mr.number:mr.iid;const commit=github?mr.head?.sha:mr.sha;const refs=extractTaskRefs(`${mr.title||''}\n${github?mr.body||'':mr.description||''}\n${github?mr.head?.ref||'':mr.source_branch||''}`,project);if(commit)refsByCommit.set(commit,union(refsByCommit.get(commit)||[],refs));
  item(github?'pull_request':'merge_request',n,mr.title,github?(mr.merged_at?'merged':mr.state):mr.state,github?mr.html_url:mr.web_url,commit,refs,{updated_at:mr.updated_at||null,created_at:mr.created_at||null,merged_at:mr.merged_at||null},{draft:mr.draft??mr.work_in_progress??false,target_branch:github?mr.base?.ref:mr.target_branch});
  if(github){const reviews=await list(`/pulls/${n}/reviews`);for(const review of reviews)item('review',review.id,`PR #${n} review`,review.state,review.html_url||mr.html_url,commit,refs,{submitted_at:review.submitted_at||null},{parent_external_id:String(n)});}
  else {const res=await request(`/merge_requests/${n}/approvals`,true);if(res.ok){const review=await res.json();item('review',n,`MR !${n} approvals`,review.approved===true||(typeof review.approvals_left==='number'&&review.approvals_left===0)?'approved':'pending',mr.web_url,commit,refs,{},{parent_external_id:String(n),approvals_required:review.approvals_required??null,approvals_left:review.approvals_left??null,approved_count:review.approved_by?.length??0});}else item('review',n,`MR !${n} approvals`,'unavailable',mr.web_url,commit,refs,{http_status:res.status},{parent_external_id:String(n)});}
 }
 const commits=await list(github?`/commits?since=${encodeURIComponent(since)}`:`/repository/commits?since=${encodeURIComponent(since)}`);
 for(const c of commits){const sha=github?c.sha:c.id;const message=github?c.commit?.message:c.title;const refs=union(extractTaskRefs(message||'',project),refsByCommit.get(sha)||[]);refsByCommit.set(sha,refs);item('commit',sha,(message||'').split('\n')[0],'committed',github?c.html_url:c.web_url,sha,refs,{committed_at:github?c.commit?.committer?.date:c.committed_date});}
 const pipelines=await list(github?`/actions/runs?created=${encodeURIComponent('>='+lookback)}`:`/pipelines?updated_after=${encodeURIComponent(since)}`,github?'workflow_runs':undefined);
 for(const p of pipelines){const sha=github?p.head_sha:p.sha;const refs=union(refsByCommit.get(sha)||[],extractTaskRefs(`${p.name||''} ${p.ref||p.head_branch||''}`,project));item('pipeline',p.id,p.name||`Pipeline #${p.id}`,p.conclusion||p.status,github?p.html_url:p.web_url,sha,refs,{created_at:p.created_at||null,updated_at:p.updated_at||null},{status:p.status,conclusion:p.conclusion||null});
  const jobs=await list(github?`/actions/runs/${p.id}/jobs`:`/pipelines/${p.id}/jobs`,github?'jobs':undefined);
  for(const j of jobs)item('job',j.id,j.name,j.conclusion||j.status,github?j.html_url:j.web_url,sha,refs,{created_at:j.created_at||null,started_at:j.started_at||null,finished_at:j.finished_at||j.completed_at||null},{pipeline_id:String(p.id),duration_seconds:j.duration??null,queued_duration_seconds:j.queued_duration??null});
  if(!github){const res=await request(`/pipelines/${p.id}/test_report`,true);if(res.ok){const report=await res.json();const summary={total_count:report.total_count??null,success_count:report.success_count??null,failed_count:report.failed_count??null,skipped_count:report.skipped_count??null,total_time:report.total_time??null};item('test_report',p.id,`Pipeline #${p.id} tests`,summary.failed_count>0?'failed':summary.total_count>0?'passed':'unknown',p.web_url,sha,refs,{},summary);}}
 }
 for(const path of repo.document_paths||[]) {
  validateDocumentPath(path);
  const branch=repo.default_branch||'HEAD';
  let ref=branch;
  // Resolve before fetching content so a branch update cannot mismatch the permalink.
  if(github){const response=await request(`/commits/${encodeURIComponent(branch)}`);const commit=await response.json();if(typeof commit.sha!=='string'||!commit.sha)throw Error('Document commit unavailable');ref=commit.sha;}
  const endpoint=github?`/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`:`/repository/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`;
  const response=await request(endpoint);const file=await response.json();
  if(file.encoding!=='base64'||typeof file.content!=='string')throw Error('Unsupported document encoding');
  const bytes=Buffer.from(file.content,'base64');
  if(bytes.length>1024*1024)throw Error('Selected document exceeds 1 MiB');
  const content=bytes.toString('utf8');if(content.includes('\0'))throw Error('Selected document must be text');
  const commit=github?ref:file.commit_id;
  evidence.push({repository_id:repo.id,type:'document',path,commit:commit||null,content,sha256:digest(content),url:commit?repositoryLink(repo,commit,path):null,current_url:repositoryLink(repo,branch,path,true),source:{provider:repo.provider,repository:repo.repository}});
 }

 return {artifacts,evidence};
}

export async function syncProject(records:ObservatoryStore, projectId:string, options:SyncOptions={}):Promise<SyncResult>{
 const started=(options.now??new Date()).toISOString();const busy=inFlight.get(records)??new Set<string>();inFlight.set(records,busy);
 const result:SyncResult={project_id:projectId,status:'ok',started_at:started,finished_at:started,repositories:[]};if(busy.has(projectId))return {...result,status:'busy'};
 const project=records.get('project',projectId);if(!project)throw Error('Project not found');busy.add(projectId);
 try{for(const raw of (project.data.repositories??[]) as Obj[]){let repoId=String(raw?.id||'unknown');const stateId=idFor(projectId,repoId,'sync','state');const previous=records.get('sync_state',stateId)?.data??{};
  try{const repo=config(raw);if(repo.provider==='local'){records.put('sync_state',stateId,projectId,{repository_id:repo.id,status:'awaiting_local_upload',last_attempt_at:started,last_success_at:previous.last_success_at??null,error:null});result.repositories.push({repository_id:repo.id,status:'awaiting_local_upload',count:0});continue;}
   const days=Number(project.data.history_days)||30;const since=String(previous.last_success_at||new Date(Date.parse(started)-days*86400000).toISOString());const lookback=new Date(Date.parse(started)-days*86400000).toISOString();const batch=await providerRecords(repo,projectId,since,options,lookback,records.list('artifact',projectId).filter(r=>r.data.repository_id===repo.id).map(r=>r.data));
   for(const a of batch.artifacts)records.put('artifact',idFor(projectId,repo.id,a.type,a.external_id),projectId,JSON.parse(JSON.stringify(a)));
   for(const e of batch.evidence)records.put('evidence',idFor(projectId,repo.id,'document',`${e.path}:${e.sha256}`),projectId,JSON.parse(JSON.stringify(e)));
   records.put('sync_state',stateId,projectId,{repository_id:repo.id,status:'ok',last_attempt_at:started,last_success_at:started,error:null});result.repositories.push({repository_id:repo.id,status:'ok',count:batch.artifacts.length+batch.evidence.length});
  }catch(error){result.status='failed';const message=error instanceof Error?error.message:'Sync failed';// Only our sanitized errors are persisted, never remote response bodies.
   records.put('sync_state',stateId,projectId,{repository_id:repoId,status:'failed',last_attempt_at:started,last_success_at:previous.last_success_at??null,error:message});result.repositories.push({repository_id:repoId,status:'failed',count:0,error:message});}
 }
 result.finished_at=new Date().toISOString();records.put('sync_run',`${projectId}:${crypto.randomUUID()}`,projectId,result);return result;
 }finally{busy.delete(projectId);}
}

export function createIntegrationHandler(records:ObservatoryStore,token:string){return async(req:Request):Promise<Response|null>=>{
 const u=new URL(req.url);if(u.pathname!=='/api/observatory/sync')return null;
 if(token&&req.headers.get('authorization')!==`Bearer ${token}`)return Response.json({error:'unauthorized'},{status:401});
 if(req.method==='GET')return Response.json({items:records.list('sync_run',u.searchParams.get('project')||undefined)});
 if(req.method!=='POST')return Response.json({error:'method not allowed'},{status:405});
 try{const body=await req.json();if(!body||typeof body.project_id!=='string'||!body.project_id)return Response.json({error:'project_id required'},{status:400});return Response.json(await syncProject(records,body.project_id));}catch(error){return Response.json({error:error instanceof Error?error.message:'Invalid request'},{status:400});}
};}
export function startIntegrationScheduler(records:ObservatoryStore):()=>void {
 let stopped=false;const tick=async()=>{for(const project of records.list('project')){if(stopped)return;if(!project.data.repositories?.some((r:Obj)=>r.provider!=='local'))continue;const minutes=Number(project.data.sync_interval_minutes);if(!Number.isFinite(minutes)||minutes<=0)continue;const state=records.list('sync_state',project.id);const latest=Math.max(0,...state.map(s=>Date.parse(String(s.data.last_attempt_at||''))||0));if(Date.now()-latest<minutes*60000)continue;try{await syncProject(records,project.id);}catch{/* Missing configuration is visible in manual sync; keep scheduler alive. */}}};
 const timer=setInterval(()=>void tick(),30000);timer.unref();void tick();return ()=>{stopped=true;clearInterval(timer);};
}
