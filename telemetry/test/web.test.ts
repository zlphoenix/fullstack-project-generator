import { test, expect } from 'bun:test';
import { EventStore } from '../src/store.ts';
import { createTelemetryHandler } from '../src/server.ts';

test('新版本地入口提供同源静态资源，旧接口保持兼容，API token 保护数据', async () => {
  const events = new EventStore(':memory:');
  const handler = createTelemetryHandler(events, 'test-secret');
  const page = await handler(new Request('http://localhost/report'));
  expect(page.headers.get('content-type')).toContain('text/html');
  const html = await page.text();
  expect(html).toContain('/observatory/app.js');
  expect(html).toContain('<option>antigravity</option>');
  const asset = await handler(new Request('http://localhost/observatory/app.js'));
  expect(asset.status).toBe(200);
  expect(asset.headers.get('content-type')).toContain('javascript');
  const privateData = await handler(new Request('http://localhost/api/observatory/overview'));
  expect(privateData.status).toBe(401);
  const overview = await handler(new Request('http://localhost/api/observatory/overview', {headers:{authorization:'Bearer test-secret'}}));
  expect(overview.status).toBe(200);
  expect((await overview.json()).generated_at).toBeTruthy();
  const old = await handler(new Request('http://localhost/stats'));
  expect(old.status).toBe(200);
  events.close();
});

test('真实 HTTP 服务在重开 SQLite 后保留项目配置与修订，并拒绝越界静态资源', async () => {
  const { ObservatoryStore } = await import('../src/observatory-store.ts');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'fpg-web-'));
  const path = join(dir, 'records.db');
  const events = new EventStore(':memory:');
  let records = new ObservatoryStore(path);
  let server = Bun.serve({port:0,hostname:'127.0.0.1',fetch:createTelemetryHandler(events,'secret',records)});
  const headers = {authorization:'Bearer secret','content-type':'application/json'};
  try {
    const page = await fetch(server.url);
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await fetch(new URL('/observatory/missing.js',server.url))).status).toBe(404);
    const project = {id:'p',data:{name:'Project',timezone:'UTC',repositories:[]}};
    const post = await fetch(new URL('/api/observatory/projects',server.url),{method:'POST',headers,body:JSON.stringify(project)});
    expect(post.status).toBe(201);
    server.stop(true); records.close();
    records = new ObservatoryStore(path);
    server = Bun.serve({port:0,hostname:'127.0.0.1',fetch:createTelemetryHandler(events,'secret',records)});
    const result = await fetch(new URL('/api/observatory/projects',server.url),{headers});
    expect((await result.json()).items[0].data.name).toBe('Project');
    const invalid = await fetch(new URL('/api/observatory/projects',server.url),{method:'POST',headers,body:'{'});
    expect(invalid.status).toBe(400);
    expect((await fetch(new URL('/api/observatory/events',server.url))).status).toBe(401);
  } finally { server.stop(true);records.close();events.close();await rm(dir,{recursive:true,force:true}); }
});

test('budget badges use lifetime backend verdict when query window shows lower spend',async()=>{
 const vm=await import('node:vm');
 const source=await Bun.file(new URL('../web/app.js',import.meta.url)).text();
 const body=source.slice(source.indexOf('function budgetBadge('),source.indexOf('\nasync function taskDetail'));
 const context=vm.createContext({badge:(s:string)=>s,num:(n:any)=>typeof n==='number'?n:null});
 vm.runInContext(body,context);
 expect(vm.runInContext('budgetBadge({budget_status:"over",actual_tokens:10,lifetime_tokens:300,estimate_tokens:[100,200]})',context)).toBe('超上限');
 expect(vm.runInContext('budgetBadge({budget_status:"unknown",actual_tokens:100,estimate_tokens:[50,200]})',context)).toBe('未知');
});

test('antigravity tool dimension is preserved in schema, /stats agent dims, and /api/observatory/events filter', async () => {
  const { validateEvent } = await import('../src/schema.ts');
  const events = new EventStore(':memory:');
  try {
    for (const item of [
      { event_id: 'agy-1', ts: '2026-11-28T08:00:00Z', actor_role: 'dev', actor_id: 'allen', tool: 'antigravity', project_id: 'p1', skill: 'antigravity', event_type: 'turn_complete', outcome: 'ok', attrs: { session_id: 's-agy', model: 'gemini-4-carbon-medium', usage: { turn_total_tokens: 450, source: 'antigravity_transcript' } } },
      { event_id: 'cdx-1', ts: '2026-11-28T08:01:00Z', actor_role: 'dev', actor_id: 'allen', tool: 'codex', project_id: 'p1', skill: 'sprint-develop', event_type: 'turn_complete', outcome: 'ok', attrs: { session_id: 's-cdx', usage: { turn_total_tokens: 200 } } },
    ]) {
      const res = validateEvent(item);
      expect(res.ok).toBe(true);
      events.insert(res.event!);
    }
    expect(events.all().find((e) => e.event_id === 'agy-1')?.tool).toBe('antigravity');

    const handler = createTelemetryHandler(events, 'secret');
    const statsRes = await handler(new Request('http://localhost/stats?project=p1'));
    expect(statsRes.status).toBe(200);
    const stats = await statsRes.json();
    expect(stats.dims.agent.find((kv: any) => kv.k === 'antigravity')?.tokens).toBe(450);
    expect(stats.dims.skill.find((kv: any) => kv.k === 'antigravity')).toBeUndefined();

    const filteredRes = await handler(
      new Request('http://localhost/api/observatory/events?project=p1&agent=antigravity', {
        headers: { authorization: 'Bearer secret' },
      })
    );
    expect(filteredRes.status).toBe(200);
    const filtered = await filteredRes.json();
    expect(filtered.total).toBe(1);
    expect(filtered.items[0].agent).toBe('antigravity');
    expect(filtered.items[0].tokens).toBe(450);
  } finally {
    events.close();
  }
});
