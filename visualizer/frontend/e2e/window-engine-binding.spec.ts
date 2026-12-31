import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { laneTlsUse } from './lane-tls';
import fs from 'node:fs';

const frontend = process.env.VIZ_FRONTEND_URL!;
const fixture = process.env.MANAGER_BINDING_FIXTURE_URL!;
const ids = ['cpp-1','lsp-1','scala-1'];
const options = () => ({ baseURL: frontend, ...laneTlsUse([frontend,fixture]) });
const badge = (page: Page) => page.getByTestId('window-engine-binding');

test('independent windows route RE, PE and live streams, including removal and legacy defaults', async ({ browser, request }, info) => {
  expect(fixture, 'Fixture must be started by the coordinated CI lane').toBeTruthy();
  const contexts: BrowserContext[] = []; const frames: Record<string,string[]> = { a:[], b:[], twin:[] };
  const requests: Array<{window:string;url:string;instance:string|undefined}> = [];
  const watch = (page: Page, name: string) => {
    page.on('request', req => { if (req.url().includes('/api/')) requests.push({ window:name,url:req.url(),instance:req.headers()['x-re-instance'] }); });
    page.on('websocket', socket => socket.on('framereceived', frame => {
      try { const value=JSON.parse(String(frame.payload)); if (value.type==='perceptual-simulation-stepped') frames[name].push(value.engineId); } catch { /* heartbeat */ }
    }));
  };
  const streams = async () => { const reply=await request.get('/api/engine-streams');expect(reply.ok()).toBeTruthy();return (await reply.json()).streams as Array<{id:string;viewers:number}>; };
  const step = async (id: string) => { const reply=await request.post('/api/pe/push',{headers:{'X-RE-Instance':id},data:{}});expect(reply.ok()).toBeTruthy(); };
  try {
    const ca=await browser.newContext(options()), cb=await browser.newContext(options());contexts.push(ca,cb);
    const a=await ca.newPage(), b=await cb.newPage(), twin=await ca.newPage();
    watch(a,'a');watch(b,'b');watch(twin,'twin');
    await a.goto('/?instance=cpp-1');await b.goto('/?instance=lsp-1');await twin.goto('/?instance=cpp-1');
    await expect(badge(a)).toHaveAttribute('data-instance','cpp-1');await expect(badge(b)).toHaveAttribute('data-instance','lsp-1');
    await expect.poll(async()=> (await streams()).sort((x,y)=>x.id.localeCompare(y.id))).toEqual([{id:'cpp-1',viewers:2},{id:'lsp-1',viewers:1}]);
    await step('cpp-1');await step('lsp-1');
    await expect.poll(()=>frames.a.length).toBeGreaterThan(0);await expect.poll(()=>frames.b.length).toBeGreaterThan(0);
    expect(new Set(frames.a)).toEqual(new Set(['cpp-1']));expect(new Set(frames.b)).toEqual(new Set(['lsp-1']));
    const globalBefore=await (await request.get('/api/engines')).json();
    await a.getByTitle('Switch active engine instance').click();await a.getByTestId('engine-row-scala-1').click();
    await expect(badge(a)).toHaveAttribute('data-instance','scala-1');await expect(badge(b)).toHaveAttribute('data-instance','lsp-1');
    expect((await (await request.get('/api/engines')).json()).activeId).toBe(globalBefore.activeId);
    const switchIndex=frames.a.length;await step('scala-1');await step('lsp-1');
    await expect.poll(()=>frames.a.slice(switchIndex).includes('scala-1')).toBeTruthy();
    expect(frames.a.slice(switchIndex).every(x=>x==='scala-1')).toBeTruthy();expect(frames.b.every(x=>x==='lsp-1')).toBeTruthy();
    expect(requests.filter(r=>r.window==='b').every(r=>r.instance==='lsp-1')).toBeTruthy();
    expect(requests.some(r=>r.window==='b' && r.url.includes('/api/pe/'))).toBeTruthy();
    await b.getByRole('button',{name:/Perception/}).click();await expect(badge(b)).toHaveAttribute('data-instance','lsp-1');
    await a.reload();await expect(badge(a)).toHaveAttribute('data-instance','scala-1');await expect(a).toHaveTitle(/scala-1/);
    expect(new URL(a.url()).searchParams.get('instance')).toBe('scala-1');
    // a00debf continuity: an empty registry poll is not authoritative deletion.
    expect((await request.post(`${fixture}/test/registry/empty`)).ok()).toBeTruthy();
    await a.waitForTimeout(6000); // Cross the actual five-second registry poll.
    expect((await (await request.get('/api/engines')).json()).instances.map((i:any)=>i.id).sort()).toEqual([...ids].sort());
    expect((await request.get('/api/pe/state',{headers:{'X-RE-Instance':'lsp-1'}})).ok()).toBeTruthy();
    const restored=await request.post(`${fixture}/test/registry/restore`);expect(restored.ok()).toBeTruthy();
    expect((await restored.json()).emptyPolls).toBeGreaterThan(0);
    await twin.close();await expect.poll(async()=> (await streams()).some(s=>s.id==='cpp-1')).toBe(false);
    const stop=await request.post(`${fixture}/test/instances/scala-1/stop`);expect(stop.ok()).toBeTruthy();
    await expect(badge(a)).toHaveAttribute('data-status','unavailable',{timeout:20000});
    const refused=await request.get('/api/pe/state',{headers:{'X-RE-Instance':'scala-1'}});expect([404,503]).toContain(refused.status());
    const bBefore=frames.b.length;await step('lsp-1');await expect.poll(()=>frames.b.length).toBeGreaterThan(bBefore);
    await expect(badge(b)).toHaveAttribute('data-status','running');
    const removed=await request.post(`${fixture}/test/instances/cpp-1/remove`);expect(removed.ok()).toBeTruthy();
    await expect.poll(async()=> (await (await request.get('/api/engines')).json()).instances.some((i:any)=>i.id==='cpp-1')).toBe(false);
    const fresh=await ca.newPage();await fresh.goto('/?instance=cpp-1');await expect(badge(fresh)).toHaveAttribute('data-status','unavailable');
    expect((await request.get('/api/pe/state',{headers:{'X-RE-Instance':'cpp-1'}})).status()).toBe(404);
    expect((await request.get('/api/pe/state')).ok()).toBeTruthy(); // Legacy unbound client uses the backend default.
    await fresh.close();await a.close();await b.close();
    await expect.poll(async()=> (await streams()).length).toBe(0);
    const evidence={result:'PASS',instances:ids,requests,frames,globalDefaultUnchangedByWindowSwitch:true,lastViewerClosesUpstream:true,emptyRegistryContinuity:true};
    await info.attach('window-binding-observations',{body:JSON.stringify(evidence,null,2),contentType:'application/json'});
    fs.writeFileSync(info.outputPath('observations.json'),JSON.stringify(evidence,null,2));
  } finally {await Promise.all(contexts.map(c=>c.close()));}
});
