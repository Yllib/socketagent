const { z } = require("zod");
const { parseServerMessage } = require("#server/server-message");
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const data = require('./test-data-dir');
const store = require('#server/session-store');
const {handleRememberTool} = require('#server/app-tool-handlers');
const {requestTranscriptAccess} = require('#server/transcript-access-approval');
const {CodexSession} = require('#server/codex-session');
/** @param {Awaited<ReturnType<typeof handleRememberTool>>} r */
const parse = r => z.object({ results: z.array(z.object({
  archived: z.boolean(), source_id: z.string(), entry_id: z.string(), session_seq: z.number(),
})) }).parse(JSON.parse(r.content[0].text));

test('global access waits for a user card; deny, cancel, and missing authorization reveal nothing', async () => {
  /** @type {import('#server/protocol').ServerMessage[]} */
  const packets = [];
  /** @type {Parameters<typeof requestTranscriptAccess>[0]['pendingQuestions']} */
  const pending = new Map();
  /** @type {import('#server/app-tool-handlers').AppToolContext} */
  const ctx = {getSessionId: () => 'requester', send: m => packets.push(m)};
  store.appendHistory('other-session', {role:'user',content:'globalneedle secret project',timestamp:'2026-09-01T00:00:00Z'});
  const denied = await handleRememberTool(ctx, {action:'search_all',query:'globalneedle'});
  assert.equal(denied.isError,true);
  assert.ok(!denied.content[0].text.includes('secret project'));
  ctx.requestTranscriptAccess = request => requestTranscriptAccess({sessionId:'requester',pendingQuestions:pending,send:ctx.send,appendHistory:e=>store.appendHistory('requester',e)}, request);
  let completed = false;
  const response = handleRememberTool(ctx,{action:'search_all',query:'globalneedle'}).then(r=>{completed=true;return r;});
  await new Promise(r=>setImmediate(r));
  assert.equal(completed,false);
  const card=packets.at(-1);
  assert.equal(card?.type, "question");
  assert.ok(card && card.type === "question");
  assert.match(card.questions[0].question,/all sessions/);
  assert.match(card.questions[0].question,/globalneedle/);
  pending.get(card.questionId).resolve({[card.questions[0].question]:'Deny'});
  assert.equal((await response).isError,true);
  const cancelled=handleRememberTool(ctx,{action:'search_all',query:'globalneedle'});
  pending.values().next().value.cancel();
  assert.equal((await cancelled).isError,true);
  assert.equal(pending.size,0);
});

test('approved search finds other sessions and clear-context archives; every read needs fresh approval', async () => {
  const archiveDir=path.join(data,'archive');
  fs.mkdirSync(archiveDir,{recursive:true});
  // Use the store's clear operation so archive paths and identity are realistic.
  store.saveSession({id:'cleared',title:'Old work',cwd:'/tmp',backend:'codex',createdAt:'2026-09-01T00:00:00Z',lastActive:'2026-09-01T00:00:00Z'});
  store.appendHistory('cleared',{role:'user',content:'globalneedle archived project',timestamp:'2026-09-02T00:00:00Z'});
  store.clearSessionContext('cleared','/tmp');
  let approvals=0;
  /** @type {import('#server/app-tool-handlers').AppToolContext} */
  const ctx={getSessionId:()=> 'requester',send:()=>{},requestTranscriptAccess:async()=>{approvals++;return 'once';}};
  const result=parse(await handleRememberTool(ctx,{action:'search_all',query:'globalneedle'}));
  assert.equal(result.results.length,2);
  const archived=result.results.find(r=>r.archived);
  assert.ok(archived);
  const entry=await handleRememberTool(ctx,{action:'get',source_id:archived.source_id,entry_id:archived.entry_id});
  assert.match(entry.content[0].text,/archived project/);
  assert.equal(approvals,2);
  assert.equal(store.rememberSearchHistory('cleared',{query:'globalneedle'}).length,0);
  ctx.requestTranscriptAccess=async()=>'deny';
  assert.equal((await handleRememberTool(ctx,{action:'context',source_id:archived.source_id,session_seq:archived.session_seq})).isError,true);
  assert.equal((await handleRememberTool(ctx,{action:'search',query:'globalneedle',source_id:archived.source_id})).isError,true);
  ctx.requestTranscriptAccess=async()=>'once';
  assert.equal((await handleRememberTool(ctx,{action:'get',source_id:'archive:../../outside_history.json',session_seq:1})).isError,true);
  const first=parse(await handleRememberTool(ctx,{action:'search_all',query:'globalneedle',limit:1}));
  const second=parse(await handleRememberTool(ctx,{action:'search_all',query:'globalneedle',limit:1,offset:1}));
  assert.notEqual(first.results[0].source_id,second.results[0].source_id);
});

test('Always allow on a search covers later searches by that chat and no reads', async () => {
  /** @type {string[]} */
  const asked=[];
  /** @type {import('#server/transcript-access').TranscriptAccessChoice} */
  let answer='always';
  /** @type {import('#server/app-tool-handlers').AppToolContext} */
  const ctx={getSessionId:()=> 'always-requester',send:()=>{},requestTranscriptAccess:async request=>{asked.push(request.detail);return answer;}};
  const found=parse(await handleRememberTool(ctx,{action:'search_all',query:'globalneedle'}));
  answer='deny';
  assert.equal(parse(await handleRememberTool(ctx,{action:'search_all',query:'globalneedle'})).results.length,found.results.length);
  assert.equal(asked.length,1,'the second search did not ask');
  const live=found.results.find(r=>!r.archived);
  assert.ok(live);
  assert.equal((await handleRememberTool(ctx,{action:'get',source_id:live.source_id,entry_id:live.entry_id})).isError,true);
  assert.equal(asked.length,2,'the read asked');
  assert.match(asked[1],/other-session/);
  // Another chat has no grant of its own.
  /** @type {import('#server/app-tool-handlers').AppToolContext} */
  const other={getSessionId:()=> 'someone-else',send:()=>{},requestTranscriptAccess:async()=>'deny'};
  assert.equal((await handleRememberTool(other,{action:'search_all',query:'globalneedle'})).isError,true);
});

test('Codex automatic approval mode cannot bypass transcript approval, and abort cancels it', async () => {
  /** @type {import("#server/protocol").ServerMessage[]} */
  const packets=[];
  const session=new CodexSession({readyState:1,send:v=>packets.push(parseServerMessage(JSON.parse(v)))},'/tmp');
  session.sessionId='approval-session'; session._permissionMode='superYolo';
  const result=handleRememberTool(session.createAppToolContext(),{action:'search_all',query:'globalneedle'});
  assert.equal(session.pendingQuestions.size,1);
  // The card says what it asks for, so a supervising agent's own grants can be checked.
  const [card]=session.pendingQuestions.values();
  assert.deepEqual(session.pendingCard(card.questionId)?.permission,{kind:'transcript_search'});
  session.cancelPendingAppServerQuestions();
  assert.equal((await result).isError,true);
  assert.ok(packets.some(p=>p.type==='question_answered'));
});
