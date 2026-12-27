import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getChallengeMonthStatus } from '../src/utils/challengeDate.ts';
import { publicChallenge, serializePost } from '../src/lib/challengePolicy.ts';
import { CHALLENGE_MONTHS } from '../src/data/challenges.ts';
import type { Post } from '../src/types.ts';

const december = CHALLENGE_MONTHS.find(c => c.month === 12)!;
test('Korea midnight and four override modes', () => {
  const before = new Date('2026-11-30T14:59:59Z');
  const after = new Date('2026-11-30T15:00:00Z');
  assert.equal(getChallengeMonthStatus({...december, adminOverride:'auto'}, before).canViewPosts, false);
  assert.equal(getChallengeMonthStatus({...december, adminOverride:'auto'}, after).canSubmit, true);
  assert.equal(getChallengeMonthStatus({...december, adminOverride:'force_open'}, before).canSubmit, true);
  assert.equal(getChallengeMonthStatus({...december, adminOverride:'force_closed'}, before).canViewPosts, true);
  assert.equal(getChallengeMonthStatus({...december, adminOverride:'force_closed'}, before).canSubmit, false);
  assert.equal(getChallengeMonthStatus({...december, adminOverride:'force_hidden'}, after).canViewPosts, false);
});
test('public hidden mission redacts mission, image and words', () => {
  const result = publicChallenge({...december, adminOverride:'force_hidden'});
  assert.equal(result.missionDescription, '');
  assert.equal(result.sampleImage, '');
  assert.equal(result.missionKeywords, undefined);
  assert.equal(result.tips.length, 0);
});
const post = {id:'gas-row-2', month:12, grade:2, classNum:1, studentNum:14,
  studentName:'TEST_PRIVATE_NAME', bookTitle:'Test book', content:'Test content', imageUrl:'https://example.com/drive',
  challengeTitle:'Test', likes:2, createdAt:'2026-12-01T00:00:00Z',
  password:'9876', comments:[{id:'c', author:'TEST_COMMENT_NAME', gradeClass:'2학년 1반', text:'Test', createdAt:'2026-12-01T00:00:00Z', password:'1234'}],
  privateUnknown:'unknown secret'} as unknown as Post;
test('API projection removes identity, passwords and unknown GAS fields', () => {
  const hidden = serializePost(post, false, 'opaque');
  assert.equal(hidden.studentName, undefined);
  assert.equal(hidden.studentNum, undefined);
  assert.equal(hidden.grade, 2);
  assert.equal(hidden.classNum, 1);
  assert.equal(hidden.imageUrl, post.imageUrl);
  assert.equal(hidden.comments[0].author, '익명');
  assert.equal(hidden.comments[0].gradeClass, '2학년 1반');
  assert.equal(hidden.participantKey, 'opaque');
  assert.ok(!JSON.stringify(hidden).includes('TEST_'));
  assert.ok(!JSON.stringify(hidden).includes('password'));
  assert.ok(!JSON.stringify(hidden).includes('unknown secret'));
  assert.equal(serializePost(post, true).studentName, post.studentName);
  assert.equal(serializePost(post, true).password, undefined);
});

test('HTTP API: protection, incremental requests, admin authentication and GAS-backed saves', async () => {
  process.env.VERCEL = '1';
  process.env.NODE_ENV = 'production';
  process.env.GAS_WEB_APP_URL = 'https://script.google.com/macros/s/mock/exec';
  process.env.GAS_PROXY_SECRET = 'mock-test-secret-012345678901234567890';
  const realFetch = globalThis.fetch;
  let settings = CHALLENGE_MONTHS.map(c => ({...c, adminOverride: 'force_open' as const, showStudentIdentity:false}));
  let lastQuery: Record<string,string> = {};
  let savedToGas = 0;
  let updatedIdentity: unknown;
  let legacy = false;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://script.google.com/')) return realFetch(url, init);
    const d = JSON.parse(String(init?.body));
    assert.equal(d.rcProxySecret, process.env.GAS_PROXY_SECRET);
    assert.ok(!String(url).includes(d.rcProxySecret));
    const env = {rcPolicyVersion:1, rcSettings:settings};
    const json = (x: unknown) => Response.json(x);
    if (legacy) return json({success:true, posts:[post]});
    if (d.action === 'verifyAdminSession') return json({success:true, authenticated:d.adminToken === 'valid'});
    if (d.action === 'rcGetSettings') return json({success:true,...env});
    if (d.action === 'rcSaveSettings') {
      assert.equal(d.adminToken,'valid'); savedToGas++; settings=d.challenges; return json({success:true,rcPolicyVersion:1,rcSettings:settings});
    }
    if (d.action === 'rcPostContext') return json({success:true,...env,postContext:post});
    if (d.action === 'rcProxyGet') {
      lastQuery = d.query;
      if (d.query.action === 'getRoster') return json({success:true,roster:[{id:'private-id',grade:2,classNum:1,studentNum:14,name:'TEST_PRIVATE_NAME'}]});
      return json({success:true,...env,posts:[post,{...post,id:'gas-row-3'}]});
    }
    if (d.action === 'updatePost') { updatedIdentity=d.updateData.studentName; return json({success:true,...env,post}); }
    if (d.action === 'addComment') return json({success:true,...env,comments:post.comments});
    if (d.action === 'verifyPostPassword') { assert.equal(d.action,'verifyPostPassword'); return json({success:true,matched:true,post}); }
    throw Error('Unexpected mock action: '+d.action);
  };
  const {default:app} = await import('../server.ts');
  const server = app.listen(0);
  try {
    const address = server.address() as {port:number};
    const base = 'http://127.0.0.1:'+address.port;
    const request = (path:string, init?:RequestInit) => realFetch(base+path,init);
    const admin = { cookie:'reading_admin_session=valid', 'Content-Type':'application/json' };
    const body = async (path:string,init?:RequestInit) => (await request(path,init)).json();
    let result = await body('/api/posts?month=12&after=2026-11-01T00%3A00%3A00Z&viewerId=test');
    assert.equal(lastQuery.month,'12'); assert.ok(lastQuery.after); assert.equal(lastQuery.viewerId,'test');
    assert.equal(result.posts.length,2); assert.equal(result.posts[0].studentName,undefined);
    assert.equal(result.posts[0].participantKey,result.posts[1].participantKey);
    assert.equal((await body('/api/posts?search=TEST_PRIVATE_NAME')).posts.length,0);
    assert.equal((await body('/api/posts?isAdmin=true')).posts[0].studentName,undefined);
    assert.equal((await body('/api/posts',{headers:admin})).posts[0].studentName,post.studentName);
    assert.equal((await body('/api/roster')).roster[0].name,undefined);
    assert.equal((await body('/api/roster',{headers:admin})).roster[0].name,post.studentName);
    assert.equal((await body('/api/posts')).raceCounts['2-1'],1);
    const update = await body('/api/posts/gas-row-2',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'9876',updateData:{studentName:'do not overwrite'}})});
    assert.equal(updatedIdentity,post.studentName); assert.equal(update.post.studentName,undefined);
    const comments = await body('/api/posts/gas-row-2/comment',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    assert.equal(comments.comments[0].author,'익명');
    const next = settings.map(c=>c.month===12?{...c,adminOverride:'force_hidden'}:c);
    assert.equal((await request('/api/challenges',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({challenges:next})})).status,401);
    assert.equal((await request('/api/challenges',{method:'PUT',headers:admin,body:JSON.stringify({challenges:next})})).status,200);
    assert.equal(savedToGas,1);
    assert.equal((await body('/api/posts?month=12')).posts.length,0);
    assert.equal((await body('/api/posts?month=12',{headers:admin})).posts.length,2);
    assert.equal((await body('/api/challenges')).challenges.find((c:any)=>c.month===12).missionDescription,'');
    assert.equal((await request('/api/posts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({month:12,isAdmin:true})})).status,400);
    assert.equal((await request('/api/posts/gas-row-2/comment',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,404);
    assert.equal((await request('/api/posts/2/image')).status,404);
    const publicNext = settings.map(c=>c.month===12?{...c,adminOverride:'force_open',showStudentIdentity:true}:c);
    assert.equal((await request('/api/challenges',{method:'PUT',headers:admin,body:JSON.stringify({challenges:publicNext})})).status,200);
    assert.equal((await body('/api/posts')).posts[0].studentName,post.studentName);
    legacy=true;
    assert.equal((await request('/api/posts')).status,500);
  } finally { globalThis.fetch=realFetch; await new Promise<void>(resolve=>server.close(()=>resolve())); }
});

test('GAS wrapper: rejects direct access and unauthorized saves, persists settings atomically', async () => {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const { gzipSync, gunzipSync } = await import('node:zlib');
  const props = new Map<string,string>([['RC_PROXY_SECRET','mock-test-secret-012345678901234567890']]);
  const blob = (value: string | Buffer) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    return { getBytes: () => bytes, getDataAsString: () => bytes.toString('utf8') };
  };
  const json = (value: unknown) => ({ getContent: () => JSON.stringify(value) });
  let locks = 0, legacyCalls = 0;
  const context = vm.createContext({
    PropertiesService: { getScriptProperties: () => ({getProperty: (k:string)=>props.get(k),setProperty:(k:string,v:string)=>props.set(k,v)}) },
    ContentService: { MimeType:{JSON:'json'}, createTextOutput:(v:string)=>({setMimeType:()=>({getContent:()=>v})}) },
    LockService: {getScriptLock:()=>({waitLock:()=>locks++,releaseLock:()=>locks--})},
    Utilities: {newBlob:blob, gzip:(b:any)=>blob(gzipSync(b.getBytes())),ungzip:(b:any)=>blob(gunzipSync(b.getBytes())),
      base64Encode:(b:Buffer)=>b.toString('base64'),base64Decode:(s:string)=>Buffer.from(s,'base64')},
    rcLegacyDoGet: (e:any)=>{legacyCalls++;return json({success:true,posts:[],month:e.parameter.month});},
    rcLegacyDoPost: (e:any)=>{legacyCalls++; const d=JSON.parse(e.postData.contents); return json({success:true,authenticated:d.adminToken==='valid'});}
  });
  vm.runInContext(readFileSync(new URL('../gas/challenge-policy.gs',import.meta.url),'utf8'),context);
  const call = (data:unknown) => JSON.parse(context.doPost({postData:{contents:JSON.stringify(data)}}).getContent());
  assert.equal(JSON.parse(context.doGet({}).getContent()).success,false);
  assert.equal(call({action:'rcProxyGet'}).success,false);
  assert.equal(legacyCalls,0);
  const key = props.get('RC_PROXY_SECRET');
  assert.equal(call({action:'rcGetSettings',rcProxySecret:key}).rcSettings,null);
  const challenges = CHALLENGE_MONTHS.map(c=>({...c,showStudentIdentity:false}));
  assert.equal(call({action:'rcSaveSettings',rcProxySecret:key,adminToken:'wrong',challenges}).success,false);
  assert.equal(props.has('RC_CHALLENGE_SETTINGS_V1'),false);
  assert.equal(call({action:'rcSaveSettings',rcProxySecret:key,adminToken:'valid',challenges}).success,true);
  assert.deepEqual(call({action:'rcGetSettings',rcProxySecret:key}).rcSettings,JSON.parse(JSON.stringify(challenges)));
  assert.equal(locks,0);
  assert.equal(call({action:'rcProxyGet',rcProxySecret:key,query:{month:'12'}}).month,'12');
});
