import {test,expect} from 'bun:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {EventStore} from '../src/store.ts';import {Database} from 'bun:sqlite';
import {repairForkUsage} from '../src/repair-codex-forks.ts';
test('fork repair dry-run is read-only, apply backs up and preserves original usage, repeat is idempotent',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'fpg-repair-'));
 try{
  const dbPath=join(dir,'events.db'),sessions=join(dir,'sessions');await mkdir(sessions);
  await writeFile(join(sessions,'rollout-child.jsonl'),[JSON.stringify({type:'session_meta',payload:{forked_from_id:'parent'}}),JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:110,cached_input_tokens:50,output_tokens:12,total_tokens:122},last_token_usage:{input_tokens:10,cached_input_tokens:0,output_tokens:2,total_tokens:12}}}})].join('\n'));
  const store=new EventStore(dbPath);store.insert({schema_version:1,event_id:'e1',ts:'2026-11-21T00:00:00Z',actor_role:'dev',actor_id:'fixture',tool:'codex',project_id:'p',milestone:'',skill:'',phase:'',event_type:'turn_complete',outcome:'ok',attrs:{session_id:'child',usage:{input_tokens:150,cached_input_tokens:70,output_tokens:20,total_tokens:170,turn_total_tokens:170,turn_input_tokens:150,turn_cached_input_tokens:70,turn_output_tokens:20}}});store.close();
  const dry=await repairForkUsage(dbPath,sessions,false);expect(dry.corrections[0].removed_tokens).toBe(110);
  let db=new Database(dbPath,{readonly:true});expect(JSON.parse((db.query('SELECT attrs FROM events').get() as any).attrs).usage.turn_total_tokens).toBe(170);db.close();
  const applied=await repairForkUsage(dbPath,sessions,true);expect(await Bun.file(applied.backup!).exists()).toBe(true);
  db=new Database(dbPath,{readonly:true});const attrs=JSON.parse((db.query('SELECT attrs FROM events').get() as any).attrs);db.close();
  expect(attrs.usage.turn_total_tokens).toBe(60);expect(attrs.usage.turn_input_tokens).toBe(50);expect(attrs.usage.correction.previous_usage.turn_total_tokens).toBe(170);
  expect((await repairForkUsage(dbPath,sessions,true)).corrections).toEqual([]);
 }finally{await rm(dir,{recursive:true,force:true});}
});
