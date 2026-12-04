// Repair only provable inherited counters; never infer task attribution or budgets.
import {Database} from 'bun:sqlite';
import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {join,basename} from 'node:path';

async function forkBaseline(path:string){
 let parent:string|undefined;
 const lines=createInterface({input:createReadStream(path),crlfDelay:Infinity});
 try{for await(const line of lines){
  let row:any;try{row=JSON.parse(line);}catch{continue;}
  if(row.type==='session_meta')parent=row.payload?.forked_from_id;
  const info=row.payload?.type==='token_count'?row.payload.info:null;
  if(!info?.total_token_usage)continue;
  if(!parent||!info.last_token_usage)return null;
  const total=info.total_token_usage,last=info.last_token_usage,base:Record<string,number>={};
  for(const key of ['total_tokens','input_tokens','cached_input_tokens','output_tokens']){
   if(!Number.isSafeInteger(total[key])||!Number.isSafeInteger(last[key])||last[key]<0||total[key]<last[key])return null;
   base[key]=total[key]-last[key];
  }
  if(base.total_tokens!==base.input_tokens+base.output_tokens)return null;
  return {parent,base};
 }}finally{lines.close();}
 return null;
}
export async function repairForkUsage(dbPath:string,sessionsRoot:string,apply=false){
 const db=new Database(dbPath,apply?{readwrite:true}:{readonly:true});
 try{
  const rows=db.query("SELECT event_id,project_id,attrs FROM events WHERE tool='codex' AND event_type='turn_complete' ORDER BY ts,event_id").all() as {event_id:string,project_id:string,attrs:string}[];
  const earliest=new Map<string,typeof rows[number]>();
  for(const row of rows){const a=JSON.parse(row.attrs);if(a.session_id&&a.usage&&!earliest.has(a.session_id))earliest.set(a.session_id,row);}
  const paths=new Map<string,string>();
  for await(const path of new Bun.Glob('**/*.jsonl').scan({cwd:sessionsRoot,absolute:true})){const file=basename(path);for(const id of earliest.keys())if(file.endsWith(`-${id}.jsonl`))paths.set(id,path);}
  const corrections:any[]=[];const updates:{id:string,before:string,after:string}[]=[];
  for(const [session,row]of earliest){
   const path=paths.get(session);if(!path)continue;
   const attrs=JSON.parse(row.attrs),usage=attrs.usage;
   if(usage.correction||usage.turn_total_tokens!==usage.total_tokens)continue;
   const baseline=await forkBaseline(path);if(!baseline||!baseline.base.total_tokens)continue;
   if(usage.turn_total_tokens<baseline.base.total_tokens)continue;
   const next={...usage,turn_total_tokens:usage.turn_total_tokens-baseline.base.total_tokens};
   for(const key of ['input_tokens','cached_input_tokens','output_tokens']){
    const turn='turn_'+key;
    if(usage[turn]===usage[key]&&usage[turn]>=baseline.base[key])next[turn]=usage[turn]-baseline.base[key];else delete next[turn];
   }
   next.correction={kind:'codex_fork_inherited_usage_v1',parent_session_id:baseline.parent,removed_tokens:baseline.base.total_tokens,previous_usage:usage};
   corrections.push({event_id:row.event_id,project_id:row.project_id,session_id:session,removed_tokens:baseline.base.total_tokens,before:usage.turn_total_tokens,after:next.turn_total_tokens});
   updates.push({id:row.event_id,before:row.attrs,after:JSON.stringify({...attrs,usage:next})});
  }
  let backup:string|null=null;
  if(apply&&updates.length){
   backup=dbPath+`.backup-fork-repair-${Date.now()}`;
   db.query('VACUUM INTO ?').run(backup);
   db.transaction(()=>{const update=db.query('UPDATE events SET attrs=? WHERE event_id=? AND attrs=?');for(const row of updates)if(update.run(row.after,row.id,row.before).changes!==1)throw Error('Event changed during repair; transaction rolled back');})();
  }
  return {applied:apply,backup,corrections};
 }finally{db.close();}
}
if(import.meta.main){const args=process.argv.slice(2),dbPath=args[0],root=args[1];if(!dbPath||!root)throw Error('Usage: bun src/repair-codex-forks.ts DB_PATH SESSIONS_ROOT [--apply]');console.log(JSON.stringify(await repairForkUsage(dbPath,root,args.includes('--apply')),null,2));}
