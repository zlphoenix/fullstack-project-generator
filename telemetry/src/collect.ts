// Explicit developer-side collection. No repository access is performed by the HTTP server.
import { extractTaskRefs, validateDocumentPath } from './integrations.ts';
import { resolve } from 'node:path';

interface CollectionOptions { project_id:string;repository_id:string;path:string;document_paths?:string[];since?:string; }
async function git(path:string,...args:string[]):Promise<string>{
 const process=Bun.spawn(['git','-C',path,...args],{stdout:'pipe',stderr:'pipe'});
 const output=await new Response(process.stdout).text();const error=await new Response(process.stderr).text();
 if(await process.exited)throw Error('Git collection failed: '+error.replace(/https?:\/\/\S+/g,'[repository]').slice(0,200));return output;
}
export async function collectLocalRepository(options:CollectionOptions){
 if(!options.project_id||!options.repository_id)throw Error('project_id and repository_id required');
 for(const path of options.document_paths||[])validateDocumentPath(path);
 const root=(await git(resolve(options.path),'rev-parse','--show-toplevel')).trim();
 const sha=(await git(root,'rev-parse','HEAD')).trim();
 const args=['log','--format=%H%x1f%cI%x1f%s%x1e','--max-count=10000'];if(options.since)args.push(`--since=${options.since}`);
 const log=await git(root,...args);const artifacts=log.split('\x1e').map(line=>line.trim()).filter(Boolean).map(line=>{const [commit,committed_at,title]=line.split('\x1f');return {repository_id:options.repository_id,provider:'local',type:'commit',external_id:commit,title,state:'committed',url:'',commit,task_refs:extractTaskRefs(title||'',options.project_id),source:{committed_at}};});
 const evidence=[];for(const path of options.document_paths||[]){const content=await git(root,'show',`${sha}:${path}`);if(Buffer.byteLength(content)>1024*1024||content.includes('\0'))throw Error('Selected document must be text under 1 MiB');evidence.push({repository_id:options.repository_id,type:'document',path,commit:sha,content,sha256:new Bun.CryptoHasher('sha256').update(content).digest('hex'),source:{provider:'local'},url:null,current_url:null});}
 return {project_id:options.project_id,repository_id:options.repository_id,commit:sha,artifacts,evidence};
}
export async function uploadCollection(collection:Awaited<ReturnType<typeof collectLocalRepository>>,endpoint:string,token?:string){
 const u=new URL(endpoint);if(!/^https?:$/.test(u.protocol)||u.username||u.password)throw Error('Invalid collector endpoint');
 const headers:Record<string,string>={'content-type':'application/json'};if(token)headers.authorization=`Bearer ${token}`;
 let count=0;for(const [kind,items] of [['artifact',collection.artifacts],['evidence',collection.evidence]] as const){for(const data of items){const suffix=kind==='artifact'?`${data.type}:${(data as any).external_id}`:`document:${(data as any).path}:${(data as any).sha256}`;const id=`${collection.project_id}:${collection.repository_id}:${suffix}`;
 let saved=false;for(let attempt=0;attempt<3;attempt++){try{const response=await fetch(new URL('/api/observatory/records',u),{method:'POST',headers,redirect:'error',signal:AbortSignal.timeout(30000),body:JSON.stringify({kind,id,project_id:collection.project_id,data})});if(response.ok){saved=true;break;}if(response.status!==429&&response.status<500)throw Error(`Collector rejected record: HTTP ${response.status}`);}catch(error){if(attempt===2)throw Error('Collector upload failed');}await new Promise(r=>setTimeout(r,250*(2**attempt)));}if(!saved)throw Error('Collector retry limit reached');count++;}}
 return {uploaded:count};
}
if(import.meta.main){try{const args=process.argv.slice(2);const get=(name:string)=>{const i=args.indexOf(name);return i>=0?args[i+1]:undefined;};const documents=args.flatMap((a,i)=>a==='--document'?[args[i+1]]:[]);if(!get('--project')||!get('--repository')||!get('--path'))throw Error('Usage: bun run src/collect.ts --project ID --repository ID --path DIR [--document plan.md] [--since ISO] [--endpoint URL --token-env ENV]');
 const collection=await collectLocalRepository({project_id:get('--project')!,repository_id:get('--repository')!,path:get('--path')!,document_paths:documents,since:get('--since')});const endpoint=get('--endpoint');const tokenRef=get('--token-env');if(tokenRef&&!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenRef))throw Error('Invalid token environment reference');console.log(JSON.stringify(endpoint?await uploadCollection(collection,endpoint,tokenRef?process.env[tokenRef]:undefined):collection,null,2));
 }catch(error){console.error(error instanceof Error?error.message:'Collection failed');process.exitCode=1;}}
