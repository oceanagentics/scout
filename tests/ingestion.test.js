import {test,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import {readFile,readdir} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {database} from '../reader/database.js';
import {intake} from '../reader/intake.js';
import {normalizeFinding,mergeFinding,searchFindings,applyDecisions} from '../reader/findings.js';
import {CHANNEL,DM_CHANNEL,prepareMessages,sendMessages} from '../slackbot/slack.js';
import {rssItems} from '../reader/sources/rss.js';
import {trackerModel} from '../reader/models/gateway.js';

beforeEach(t=>t.mock.method(dns,'lookup',async()=>[{address:'93.184.216.34',family:4}]));
const publication='https://example.org/articles/chm',feedURL='https://example.org/feed/';
const finding={description:'HSA: Clearing-House Mechanism technical webinar',details:'A technical demonstration of information-sharing tools.',type:'event',score:85,organizations:['HSA'],date:'2099-12-10',starttime:null,timezone:null,enddate:null,endtime:null,supporting_urls:[]};
const create=fields=>({action:'create',id:null,fields,reason:null});
const update=(r,fields)=>({action:'update',id:r.id,fields,reason:null});
const answer=decisions=>({status:'complete',published_on:null,decisions});
const response=output=>Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(output)}]}]});
const rss=(entries=[['a',publication,'CHM webinar']])=>new Response('<rss version="2.0"><channel>'+entries.map(([id,url,title])=>`<item><guid>${id}</guid><link>${url}</link><title>${title}</title><description>Summary ${title}</description></item>`).join('')+'</channel></rss>',{headers:{'content-type':'application/rss+xml'}});
async function setup(t,{before=false}={}){
 const raw=new PGlite();t.after(()=>raw.close());
 await raw.exec(`create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create schema vault;create table vault.secrets(name text,secret text);create table auth.users(id uuid primary key,raw_app_meta_data jsonb default '{}');create table auth.identities(user_id uuid,provider text,identity_data jsonb);create function auth.uid() returns uuid language sql as $$select null::uuid$$;`);
 for(const name of (await readdir(new URL('../supabase/migrations/',import.meta.url))).sort()){
  if(before&&name===(before===true?'20261118180000_scout_shared_ingestion.sql':before))break;
  await raw.exec(await readFile(new URL('../supabase/migrations/'+name,import.meta.url),'utf8'));
 }
 const db=database({unsafe:async(q,p=[])=>{const r=await raw.query(q,p);return Object.assign(r.rows,{count:r.affectedRows??r.rows.length});}});
 const tracker=(await raw.query("insert into scout.trackers(name,url,collector,cadence,enabled) values('HSA', $1,'web_index','1 day',true) returning *",[feedURL])).rows[0];
 return {raw,db,tracker};
}
const model=decide=>(item,{model,functions,readUrl})=>async(_instructions,input)=>decide({item,input,model,readUrl,search:args=>functions[0].run(args)});

test('promising URLs use full Terra decisions while mixed zero and null findings remain pending until commit',async t=>{
 const {raw,db,tracker}=await setup(t);
 await raw.query("update scout.trackers set collector='web_page' where id=$1",[tracker.id]);
 const target=(await raw.query("insert into scout.records(description,type,score,organizations) values('HSA: saved workshop','event',95,array['HSA']) returning *")).rows[0];
 const page='https://example.org/programme',pdf=page+'.pdf',image=page+'.png',reference='https://example.org/search-reference';
 const fullText='Programme evidence '.repeat(2000)+'Decisive eligibility at the end.';
 let version=0,before,instruction;const models=[];
 const run=async()=>{
  before=(await raw.query('select * from scout.records order by id')).rows;
  return intake(db,{trackerId:tracker.id,sourceFetch:async url=>new Response(url===page?fullText:url===feedURL?'<main>Workshop revision '+version+'</main>':null,
   {headers:{'content-type':url===pdf?'application/pdf':url===image?'image/png':'text/html'}}),modelFor:(item,options)=>async(prompt,input,schema)=>{
    models.push(options.model);assert.equal(item.url,feedURL);assert.ok(schema.properties.decisions);
    const found=await options.functions[0].run({queries:['HSA'],urls:[]});
    if(options.model==='gpt-6-luna'){
     instruction=prompt;for(const url of [page,pdf,image])await options.readUrl(url);
     return {...answer([create({...finding,description:'Luna preliminary positive',score:60}),...[0,null].map(score=>{
      const fields={...finding,description:score===0?'HSA: zero finding':'HSA: unassessed finding',score};
      const old=found.records.find(r=>r.description===fields.description);return old?update(old,fields):create(fields);
     })]),_diagnostics:{model:options.model,attempts:[{diagnostics:{retrieval:[{url:reference,status:'PROVIDER_WEB_REFERENCE',method:'provider_web'}]}}]}};
    }
    assert.equal(options.model,'gpt-6.1-terra');assert.equal(prompt,instruction);
    assert.deepEqual((await raw.query('select * from scout.records order by id')).rows,before);
    assert.ok(found.records.some(r=>r.description==='HSA: zero finding'&&r.score===0));
    assert.ok(found.records.some(r=>r.description==='HSA: unassessed finding'&&r.score===null));
    assert.equal(input.evidence.find(s=>s.url===page).content,fullText);
    assert.equal(input.evidence.find(s=>s.url===pdf).media_type,'application/pdf');
    assert.equal(input.evidence.find(s=>s.url===image).media_type,'image/png');
    assert.equal(input.evidence.find(s=>s.url===reference).status,'PROVIDER_WEB_REFERENCE');
    assert.ok(!JSON.stringify(input).includes('Luna preliminary positive'));
    return answer([update(found.records.find(r=>r.id===target.id),{...finding,description:'HSA: corrected workshop',score:version===0?0:null,supporting_urls:[page,pdf,image,reference]})]);
   }});
 };
 const first=await run();assert.equal(first.created,2);assert.equal(first.changed,1);
 let records=(await raw.query('select * from scout.records')).rows;assert.equal(records.length,3);
 const final=records.find(r=>r.id===target.id);assert.equal(final.description,'HSA: corrected workshop');assert.equal(final.score,0);
 assert.deepEqual(final.sources.map(s=>s.url),[feedURL,page,pdf,image]);
 version++;assert.equal((await run()).changed,1);
 records=(await raw.query('select * from scout.records order by id')).rows;assert.equal(records.find(r=>r.id===target.id).score,null);
 version++;assert.equal((await run()).changed,0);assert.deepEqual((await raw.query('select * from scout.records order by id')).rows,records);
 assert.deepEqual(models,['gpt-6-luna','gpt-6.1-terra','gpt-6-luna','gpt-6.1-terra','gpt-6-luna','gpt-6.1-terra']);
});

test('Terra receives provisional Luna updates for web and native sources and can accept or reject them',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-17T12:00:00Z')});
 for(const native of [false,true])for(const accept of [false,true])await t.test(`${native?'native':'web'} ${accept?'accept':'reject'}`,async t=>{
  const {raw,db,tracker}=await setup(t),feed='https://bsky.app/profile/example.test';
  await raw.query("update scout.trackers set url=$2,collector='web_page' where id=$1",[tracker.id,native?feed:feedURL]);
  const original=(await raw.query("insert into scout.records(description,type,score,organizations) values('HSA: original workshop','event',95,array['HSA']) returning *")).rows[0];
  const fields={...finding,description:'HSA: Luna proposed workshop',score:60},models=[];
  const post={post:{uri:'at://did:plc:example/app.bsky.feed.post/a',indexedAt:'2026-11-17T12:00:00Z',record:{text:'HSA workshop',createdAt:'2026-11-17T12:00:00Z'}}};
  const result=await intake(db,{trackerId:tracker.id,sourceFetch:async()=>native?Response.json({feed:[post]}):new Response('<main>HSA workshop</main>',{headers:{'content-type':'text/html'}}),
   modelFor:(item,options)=>async(_instructions,input)=>{
    models.push(options.model);
    if(options.model==='gpt-6-luna'){
     assert.equal(Object.hasOwn(input,'suggested_updates'),false);
     const found=await options.functions[0].run({queries:['HSA'],urls:[]});return answer([update(found.records[0],fields)]);
    }
    assert.equal(options.model,'gpt-6.1-terra');assert.equal(input.suggested_updates.length,1);
    const suggestion=input.suggested_updates[0];assert.equal(suggestion.id,original.id);assert.deepEqual(suggestion.fields,fields);
    assert.equal(suggestion.current_record.description,original.description);assert.equal(suggestion.current_record.score,95);
    for(const key of ['revision','modified','pending','slack_channel_post','slack_dm_post'])assert.equal(Object.hasOwn(suggestion.current_record,key),false);
    assert.deepEqual((await raw.query('select * from scout.records')).rows,[original]);
    const missed=await options.functions[0].run({queries:['No matching organization'],urls:[]});assert.equal(missed.count,0);
    return answer(accept?[update(suggestion.current_record,{...suggestion.fields,description:'HSA: Terra final workshop',score:80})]:[{action:'skip',id:null,fields:null,reason:'The source does not support the suggested development.'}]);
   }});
  assert.deepEqual(models,['gpt-6-luna','gpt-6.1-terra']);assert.equal(result.processed,1);assert.equal(result.created,0);assert.equal(result.changed,accept?1:0);
  const records=(await raw.query('select * from scout.records')).rows;assert.equal(records.length,1);
  if(accept){assert.equal(records[0].id,original.id);assert.equal(records[0].description,'HSA: Terra final workshop');assert.equal(records[0].score,80);assert.equal(records[0].sources[0].url,native?'https://bsky.app/profile/did:plc:example/post/a':feedURL);}
  else assert.deepEqual(records,[original]);
 });
});

test('Luna update handoff retains stale-record validation before saving or consuming progress',async t=>{
 const {raw,db,tracker}=await setup(t);
 await raw.query("update scout.trackers set collector='web_page' where id=$1",[tracker.id]);
 const original=(await raw.query("insert into scout.records(description,type,score,organizations) values('HSA: original workshop','event',95,array['HSA']) returning *")).rows[0];
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async()=>new Response('<main>HSA workshop</main>',{headers:{'content-type':'text/html'}}),
  modelFor:(item,options)=>async(_instructions,input)=>{
   if(options.model==='gpt-6-luna'){
    const found=await options.functions[0].run({queries:['HSA'],urls:[]});return answer([update(found.records[0],finding)]);
   }
   const suggestion=input.suggested_updates[0];assert.equal(suggestion.id,original.id);
   await raw.query("update scout.records set description='Concurrent correction',modified=array_append(modified,modified[cardinality(modified)]+interval '1 millisecond') where id=$1",[original.id]);
   return answer([update(suggestion.current_record,{...suggestion.fields,score:80})]);
  }});
 assert.equal(result.state,'deferred');assert.equal(result.reason,'stale_record');assert.equal(result.processed,0);assert.equal(result.changed,0);
 const saved=(await raw.query('select * from scout.records')).rows[0];assert.equal(saved.description,'Concurrent correction');assert.equal(saved.score,95);assert.deepEqual(saved.sources,original.sources);
 assert.equal((await raw.query('select last_successful_check from scout.trackers')).rows[0].last_successful_check,null);
 assert.equal((await raw.query('select pending from scout.source_items')).rows[0].pending,true);
});

test('indexes process unattempted items and discover new entries before retrying known failures',async t=>{
 for(const kind of ['rss','web','search'])await t.test(kind,async t=>{
  const {raw,db,tracker}=await setup(t),failed=publication+'-a',ready=publication+'-b',added=publication+'-c';
  const endpoint=kind==='search'?'https://api.tavily.com/search':feedURL;
  if(kind==='search')await raw.query("update scout.trackers set url=$2,search_query='BBNJ' where id=$1",[tracker.id,endpoint]);
  await raw.query("insert into scout.source_items(tracker_id,item_key,url,last_error) values($1,$2,$2,'terra_failed'),($1,$3,$3,null)",[tracker.id,failed,ready]);
  const seen=[],reads=[],costs=[];let indexReads=0,discoveries=0,recovered=false;
  const run=async()=>{
   const before={...db.metrics};
   const result=await intake(db,{trackerId:tracker.id,serviceKeys:{tavily:'fixture'},sourceFetch:async url=>{
    if(url===endpoint){
     indexReads++;
     if(kind==='rss')return rss([ready,added].map(url=>[url,url,'CHM webinar']));
     if(kind==='search')return Response.json({results:[ready,added].map(url=>({url})),usage:{credits:1}});
     return new Response(`<main><a href="${ready}">Ready</a><a href="${added}">Added</a></main>`,{headers:{'content-type':'text/html'}});
    }
    reads.push(url);return new Response('<main>CHM webinar '+url+'</main>',{headers:{'content-type':'text/html'}});
   },modelFor:(item,options)=>async(_prompt,_input,schema)=>{
    if(schema.properties.items){discoveries++;return {items:[ready,added].map(url=>({url,summary:'CHM webinar'}))};}
    seen.push([item.url,options.model]);await options.functions[0].run({queries:['HSA'],urls:[]});
    if(item.url===failed&&options.model==='gpt-6.1-terra'&&!recovered)throw Object.assign(new Error('Unresolved item'),{reason:'provider_context_limit'});
    return answer([create({...finding,description:'HSA: '+item.url,score:60})]);
   }});
   costs.push({processed:result.processed,source:result.source,sql:Object.fromEntries(Object.keys(before).map(k=>[k,db.metrics[k]-before[k]]))});
   return result;
  };
  const first=await run();assert.equal(first.reason,'terra_failed');assert.equal(first.processed,1);assert.equal(first.created,1);assert.equal(indexReads,0);
  assert.deepEqual(seen.map(([url])=>url),[ready,ready,failed,failed]);
  const committed=(await raw.query('select * from scout.source_items where item_key=$1',[ready])).rows[0];
  seen.length=0;
  const second=await run();assert.equal(second.reason,'terra_failed');assert.equal(second.processed,1);assert.equal(second.created,1);assert.equal(indexReads,1);
  assert.deepEqual(seen.map(([url])=>url),[added,added,failed,failed]);
  assert.deepEqual((await raw.query('select * from scout.source_items where item_key=$1',[ready])).rows[0],committed);
  seen.length=0;
  assert.equal((await run()).reason,'terra_failed');assert.equal(indexReads,2);assert.equal(discoveries,kind==='web'?1:0);
  assert.deepEqual(seen.map(([url])=>url),[failed,failed]);assert.equal(reads.filter(url=>url===ready).length,1);assert.equal(reads.filter(url=>url===added).length,1);
  const unresolved=(await raw.query('select * from scout.source_items where pending')).rows;
  assert.equal(unresolved.length,1);assert.equal(unresolved[0].url,failed);assert.equal(unresolved[0].last_error,'terra_failed');
  assert.equal(unresolved[0].consumed_at,null);assert.equal(unresolved[0].request_fingerprint,null);
  const parent=(await raw.query('select * from scout.trackers where id=$1',[tracker.id])).rows[0];
  assert.equal(parent.last_successful_check,null);assert.equal(parent.failure_count,3);
  assert.equal((await intake(db,{modelFor:()=>assert.fail('Daily retry block must remain intact')})).state,'idle');
  recovered=true;assert.equal((await run()).processed,1);
  assert.equal((await raw.query('select count(*)::int n from scout.source_items where pending')).rows[0].n,0);
  assert.equal((await raw.query('select failure_count from scout.trackers where id=$1',[tracker.id])).rows[0].failure_count,0);
  t.diagnostic(JSON.stringify({mocked_sources_and_models:true,real_local_sql:true,costs}));
 });
});

test('a failed native-file singleton retries its own resource without inheriting discovery freshness',async t=>{
 const {raw,db,tracker}=await setup(t),url=publication+'.pdf';let reads=0,calls=0;
 await raw.query('update scout.trackers set url=$2 where id=$1',[tracker.id,url]);
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async(_url,options)=>{
  reads++;return options.headers?.['If-Modified-Since']?new Response(null,{status:304}):new Response(null,{headers:{'content-type':'application/pdf'}});
 },modelFor:model(async({model,search})=>{
  calls++;await search({queries:['HSA'],urls:[]});
  if(model==='gpt-6.1-terra')throw Object.assign(new Error('Unreadable PDF'),{reason:'provider_context_limit'});
  return answer([create(finding)]);
 })});
 for(let i=0;i<2;i++){
  assert.equal((await run()).reason,'terra_failed');
  const row=(await raw.query('select * from scout.source_items')).rows[0];
  assert.equal(row.pending,true);assert.equal(row.consumed_at,null);assert.equal(row.request_checked_at,null);
 }
 assert.equal(reads,2);assert.equal(calls,4);
});

test('zero and unassessed sources save without a Terra pass',async t=>{
 const {raw,db,tracker}=await setup(t);const models=[];
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async()=>rss(),modelFor:(item,options)=>async()=>{
  models.push(options.model);await options.functions[0].run({queries:['HSA'],urls:[]});
  return answer([0,null].map(score=>create({...finding,description:'HSA: '+String(score),score})));
 }});
 assert.equal(result.created,2);assert.deepEqual(models,['gpt-6-luna']);
 assert.deepEqual((await raw.query('select score from scout.records order by score nulls last')).rows,[{score:0},{score:null}]);
});

test('Terra failures retain web and native progress, save no provisional findings and use finite retries',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-17T12:00:00Z')});
 for(const native of [false,true]){
  const {raw,db,tracker}=await setup(t),feed='https://bsky.app/profile/example.test';
  await raw.query('update scout.trackers set url=$2,collector=$3 where id=$1',[tracker.id,native?feed:feedURL,'web_page']);
  const post={post:{uri:'at://did:plc:example/app.bsky.feed.post/a',indexedAt:'2026-11-17T12:00:00Z',record:{text:'HSA workshop',createdAt:'2026-11-17T12:00:00Z'}}};
  let failure='runtime_bound',deadlines=[];
  const run=()=>intake(db,{trackerId:tracker.id,notify:()=>assert.fail('No provisional notification'),publishCalendar:()=>assert.fail('No provisional calendar'),
   sourceFetch:async()=>native?Response.json({feed:[post]}):new Response('<main>Workshop</main>',{headers:{'content-type':'text/html'}}),
   modelFor:(item,options)=>async()=>{
    deadlines.push(options.deadline);await options.functions[0].run({queries:['HSA'],urls:[]});
    if(options.model==='gpt-6-luna')return answer([create(finding),create({...finding,description:'HSA: retained zero',score:0})]);
    assert.equal(options.model,'gpt-6.1-terra');
    if(failure===null)return answer([create(finding)]);
    if(failure==='native')return {...answer([create(finding)]),_diagnostics:{attempts:[{diagnostics:{retrieval:[{url:item.url,status:'NATIVE_INPUT_FAILED'}]}}]}};
    throw Object.assign(new Error('Private transport body'),{reason:failure});
   }});
  for(const reason of ['runtime_bound','invalid_json','invalid_output','provider_context_limit','native','provider_unavailable']){
   failure=reason;deadlines=[];const result=await run();
   assert.equal(result.reason,'terra_failed');assert.equal(result.state,'deferred');assert.equal(result.processed,0);
   assert.equal(result.diagnostics.at(-1).cause,reason==='native'?'url_retrieval_failed':reason);
   assert.ok(!JSON.stringify(result).includes('Private transport body'));
   assert.equal(deadlines[0],deadlines[1]);assert.equal(deadlines[0],Date.now()+120000);
   assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,0);
   assert.equal((await raw.query('select last_successful_check from scout.trackers')).rows[0].last_successful_check,null);
   if(!native){const pending=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(pending.pending,true);assert.equal(pending.last_error,'terra_failed');assert.equal(pending.request_fingerprint,null);assert.equal(pending.consumed_at,null);}
  }
  assert.equal((await intake(db,{modelFor:()=>assert.fail('Finite retries exhausted')})).state,'idle');
  failure=null;const recovered=await run();assert.equal(recovered.processed,1);assert.equal(recovered.created,2);
  assert.equal((await raw.query('select failure_count from scout.trackers')).rows[0].failure_count,0);
  if(!native){const completed=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(completed.pending,false);assert.equal(completed.last_error,null);}
 }
});

test('changed indexes retain completed receipts across disappearance and retry only new pending work',async t=>{
 for(const kind of ['rss','web','search'])await t.test(kind,async t=>{
  const {raw,db,tracker}=await setup(t),endpoint=kind==='search'?'https://api.tavily.com/search':feedURL;
  if(kind==='search')await raw.query("update scout.trackers set url=$2,search_query='BBNJ' where id=$1",[tracker.id,endpoint]);
  const completed=Array.from({length:10},(_,i)=>({key:kind==='rss'?'old-'+i:publication+'-'+i,url:publication+'-'+i}));
  for(const item of completed)await raw.query(`insert into scout.source_items(tracker_id,item_key,url,pending,consumed_at,request_url,request_checked_at,request_fingerprint,last_error)
   values($1,$2,$3,false,'2026-12-01T12:00:00Z',$3,'2026-12-01T11:00:00Z','committed','source_unavailable')`,[tracker.id,item.key,item.url]);
  const prior=(await raw.query('select * from scout.source_items order by item_key')).rows;
  const added={key:kind==='rss'?'new':publication+'-new',url:publication+'-new'};
  let listed=completed,broken=false,reads=0,investigations=0;
  const run=()=>intake(db,{trackerId:tracker.id,serviceKeys:{tavily:'fixture'},sourceFetch:async url=>{
   if(url===endpoint){
    if(kind==='rss')return rss(listed.map(item=>[item.key,item.url,'Listed item']));
    if(kind==='search')return Response.json({results:listed.map(({url})=>({url})),usage:{credits:1}});
    return new Response('<main>'+listed.map(item=>`<a href="${item.url}">Listed item</a>`).join('')+'</main>',{headers:{'content-type':'text/html'}});
   }
   assert.equal(url,added.url,'Completed items must not be read');reads++;
   return new Response('New article',{headers:{'content-type':'text/plain'}});
  },modelFor:()=>async(_p,_input,schema)=>{
   if(schema.properties.items)return {items:listed.map(({url})=>({url,summary:'Listed item'}))};
   investigations++;if(broken)throw Object.assign(new Error('Unreadable'),{reason:'model_unreadable'});
   return answer([]);
  }});
  assert.equal((await run()).processed,0);assert.equal(reads,0);assert.equal(investigations,0);
  assert.equal(db.metrics.mutations,3,'Only tracker bookkeeping may change');
  for(const listing of [completed.slice(1),[],completed]){
   listed=listing;assert.equal((await run()).processed,0);
   assert.deepEqual((await raw.query('select * from scout.source_items order by item_key')).rows,prior);
  }
  assert.equal(reads,0);assert.equal(investigations,0);
  listed=[...completed,added];broken=true;
  assert.equal((await run()).state,'deferred');assert.equal(reads,1);assert.equal(investigations,1);
  let pending=(await raw.query('select * from scout.source_items where pending')).rows;
  assert.equal(pending.length,1);assert.equal(pending[0].url,added.url);assert.equal(pending[0].last_error,'model_unreadable');
  assert.equal(pending[0].request_fingerprint,null);assert.equal(pending[0].consumed_at,null);
  assert.deepEqual((await raw.query('select * from scout.source_items where not pending order by item_key')).rows,prior);
  broken=false;const retry=await run();assert.equal(retry.processed,1);assert.equal(retry.state,'no_findings');
  assert.equal(reads,2);assert.equal(investigations,2);
  assert.deepEqual((await raw.query('select * from scout.source_items where item_key<>$1 order by item_key',[added.key])).rows,prior);
  pending=(await raw.query('select * from scout.source_items where item_key=$1',[added.key])).rows;
  assert.equal(pending[0].pending,false);assert.equal(pending[0].last_error,null);assert.match(pending[0].request_fingerprint,/^[a-f0-9]{64}$/);
  const cost={...db.metrics};assert.equal((await run()).processed,0);
  assert.equal(reads,2);assert.equal(investigations,2);
  t.diagnostic(JSON.stringify({mocked_sources_and_model:true,completed_item_reads:0,completed_item_mutations:0,
   unchanged_index_sql:Object.fromEntries(Object.keys(cost).map(key=>[key,db.metrics[key]-cost[key]]))}));
 });
});

test('search fingerprints gate unchanged membership and retain completed receipts across disappearance',async t=>{
 const {raw,db,tracker}=await setup(t),endpoint='https://api.tavily.com/search',other=publication+'-other';
 await raw.query("update scout.trackers set url=$2,search_query='BBNJ Secretariat news' where id=$1",[tracker.id,endpoint]);
 let version=0,searches=0,investigations=0,reads=0,failure=false,listed=[publication,publication,other];
 const run=()=>intake(db,{trackerId:tracker.id,serviceKeys:{tavily:'key'},sourceFetch:async(url,options)=>{
  if(url===endpoint){searches++;assert.equal(JSON.parse(options.body).query,'BBNJ Secretariat news');
   return Response.json({request_id:String(searches),results:listed.map(url=>({url,id:searches,title:'Search title '+searches,content:'Snippet '+searches})),usage:{credits:1}});}
  reads++;return new Response('<main>CHM technical publication '+url+' version '+version+'</main>',{headers:{'content-type':'text/html'}});
 },modelFor:(item,{functions})=>async(_instruction,input,schema)=>{
  assert.ok(schema.properties.decisions);assert.equal(item.url,input.url);assert.ok(item.url!==endpoint);
  assert.match(input.content.content,/CHM technical publication/);assert.doesNotMatch(input.content.content,/Snippet/);
  investigations++;if(failure)throw Object.assign(new Error('provider_unavailable'),{reason:'provider_unavailable'});return answer([]);
 }});
 const first=await run();assert.equal(first.processed,2);assert.equal(investigations,2);
 const fingerprint=(await raw.query('select discovery_fingerprint from scout.trackers where id=$1',[tracker.id])).rows[0].discovery_fingerprint;
 assert.match(fingerprint,/^[a-f0-9]{64}$/);
 assert.equal((await raw.query('select discovery_checked_at from scout.trackers where id=$1',[tracker.id])).rows[0].discovery_checked_at,null);
 listed.reverse();const before={...db.metrics},repeat=await run();assert.equal(repeat.processed,0);assert.equal(investigations,2);assert.equal(reads,2);
 assert.equal((await raw.query('select discovery_fingerprint from scout.trackers where id=$1',[tracker.id])).rows[0].discovery_fingerprint,fingerprint);
 t.diagnostic(JSON.stringify({unchanged_search_sql:Object.fromEntries(Object.keys(before).map(k=>[k,db.metrics[k]-before[k]])),model_calls:0}));
 version++;await run();assert.equal(investigations,2);assert.equal(reads,2);
 listed=[publication];await run();assert.equal((await raw.query('select count(*)::int n from scout.source_items')).rows[0].n,2);
 listed=[other,publication];await run();assert.equal(investigations,2);assert.equal(reads,2);assert.equal(searches,5);
 const receipts=(await raw.query('select pending,last_error,request_fingerprint from scout.source_items')).rows;
 assert.ok(receipts.every(r=>!r.pending&&r.last_error===null&&r.request_fingerprint));
 const committed=(await raw.query('select item_key,request_fingerprint from scout.source_items order by item_key')).rows;
 const added=publication+'-new';listed.push(added);failure=true;assert.equal((await run()).state,'deferred');assert.equal(searches,6);
 assert.deepEqual((await raw.query('select item_key,request_fingerprint from scout.source_items where item_key<>$1 order by item_key',[added])).rows,committed);
 failure=false;assert.equal((await run()).processed,1);assert.equal(searches,7);
 assert.equal((await raw.query('select count(*)::int n from scout.source_items where pending')).rows[0].n,0);
});

test('search tracker configuration is independent, unique and resets safely when its query or topic changes',async t=>{
 const {raw,db,tracker}=await setup(t),endpoint='https://api.tavily.com/search';
 await raw.query("update scout.trackers set url=$2,search_query='BBNJ' where id=$1",[tracker.id,endpoint]);
 const second=(await raw.query("insert into scout.trackers(name,url,collector,cadence,search_query,enabled) values('Other query',$1,'web_index','1 day','Ai2 ocean',true) returning *",[endpoint])).rows[0];
 await assert.rejects(raw.query("insert into scout.trackers(name,url,collector,cadence,search_query) values('Duplicate',$1,'web_index','1 day','BBNJ')",[endpoint]),{code:'23505'});
 await assert.rejects(raw.query("update scout.trackers set search_query=' ' where id=$1",[tracker.id]),{code:'23514'});
 await assert.rejects(raw.query("update scout.trackers set collector='web_page' where id=$1",[tracker.id]),{code:'23514'});
 await assert.rejects(raw.query("update scout.trackers set search_topic='invalid' where id=$1",[tracker.id]),{code:'23514'});
 await raw.query("update scout.trackers set search_topic='general' where id=$1",[tracker.id]);
 let searches=0,investigations=0;
 const options={sourceFetch:async(url,request)=>{if(url===endpoint){searches++;assert.equal(JSON.parse(request.body).topic,searches===1?'general':'news');return Response.json({results:[{url:publication}],usage:{credits:1}});}return new Response('BBNJ technical update',{headers:{'content-type':'text/plain'}});},
  serviceKeys:{tavily:'key'},modelFor:()=>async(_p,_input,schema)=>{assert.ok(schema.properties.decisions);investigations++;return answer([]);}};
 await intake(db,{...options,trackerId:tracker.id});assert.equal(searches,1);
 assert.equal((await raw.query('select last_successful_check from scout.trackers where id=$1',[second.id])).rows[0].last_successful_check,null);
 await intake(db,{...options,trackerId:second.id});assert.equal(investigations,2);
 assert.equal((await raw.query('select count(*)::int n from scout.source_items where url=$1',[publication])).rows[0].n,2);
 await raw.query('update scout.trackers set enabled=true,lease_id=gen_random_uuid(),lease_until=now()+interval \'1 minute\' where id=$1',[tracker.id]);
 await raw.query("insert into scout.source_items(tracker_id,item_key,url,pending,ignored) values($1,'ordinary',$2,false,false),($1,'ignored',$2,false,true)",[tracker.id,publication]);
 await raw.query("update scout.trackers set search_query='Changed query' where id=$1",[tracker.id]);
 const changed=(await raw.query('select * from scout.trackers where id=$1',[tracker.id])).rows[0];
 assert.equal(changed.enabled,false);for(const key of ['last_checked_at','last_successful_check','discovery_fingerprint','lease_id','lease_until'])assert.equal(changed[key],null);
 assert.deepEqual((await raw.query('select item_key from scout.source_items where tracker_id=$1',[tracker.id])).rows,[{item_key:'ignored'}]);
 await raw.query('update scout.trackers set enabled=true where id=$1',[tracker.id]);
 await raw.query("insert into scout.source_items(tracker_id,item_key,url,pending) values($1,'ordinary',$2,false)",[tracker.id,publication]);
 await raw.query("update scout.trackers set search_topic='news' where id=$1",[tracker.id]);
 assert.equal((await raw.query('select enabled from scout.trackers where id=$1',[tracker.id])).rows[0].enabled,false);
 assert.deepEqual((await raw.query('select item_key from scout.source_items where tracker_id=$1',[tracker.id])).rows,[{item_key:'ignored'}]);
 await raw.exec('set role authenticated');await assert.rejects(raw.query('select search_query from scout.trackers'),{code:'42501'});await raw.exec('reset role');
 await raw.exec('set role authenticated');await assert.rejects(raw.query('select search_topic from scout.trackers'),{code:'42501'});await raw.exec('reset role');
 assert.equal((await raw.query('select enabled from scout.trackers where id=$1',[second.id])).rows[0].enabled,true);
});

test('failed search discovery acknowledges nothing and leaves another tracker eligible',async t=>{
 const {raw,db,tracker}=await setup(t),endpoint='https://api.tavily.com/search';
 await raw.query("update scout.trackers set url=$2,search_query='BBNJ',enabled=true where id=$1",[tracker.id,endpoint]);
 const other=(await raw.query("insert into scout.trackers(name,url,collector,cadence,search_query,enabled) values('Healthy query',$1,'web_index','1 day','Ai2 ocean',true) returning *",[endpoint])).rows[0];
 const options={serviceKeys:{tavily:'key'},modelFor:()=>assert.fail('No model for a failed search'),sourceFetch:async(_url,{body})=>JSON.parse(body).query==='BBNJ'?Response.json({error:'quota'},{status:429}):Response.json({results:[],usage:{credits:1}})};
 for(let n=0;n<3;n++)await intake(db,{...options,trackerId:tracker.id});
 const failed=(await raw.query('select * from scout.trackers where id=$1',[tracker.id])).rows[0];
 assert.equal(failed.failure_count,3);assert.equal(failed.last_successful_check,null);assert.equal(failed.discovery_fingerprint,null);
 assert.equal((await raw.query('select count(*)::int n from scout.source_items where tracker_id=$1',[tracker.id])).rows[0].n,0);
 assert.equal((await intake(db,options)).tracker_id,other.id);
 const invalid=await intake(db,{...options,trackerId:other.id,sourceFetch:async()=>Response.json({results:[{url:'javascript:alert(1)'}]})});
 assert.equal(invalid.reason,'source_invalid');
});

test('root fetch failure returns HTTP diagnostics without discovery, model calls or acknowledged progress',async t=>{
 const {raw,db,tracker}=await setup(t);
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async()=>new Response('Do not return this body',{status:403}),modelFor:()=>assert.fail('Root retrieval failed before discovery')});
 assert.equal(result.state,'deferred');assert.equal(result.reason,'source_unavailable');assert.equal(result.processed,0);
 assert.deepEqual(result.diagnostics,[{url:feedURL,stage:'response',http_status:403,error_name:'Error',error_code:null,error_message:'source_unavailable',reason:'source_unavailable'}]);
 assert.equal(result.source.bytes,0);assert.equal(result.source.requests,1);assert.equal((await raw.query('select count(*)::int n from scout.source_items')).rows[0].n,0);
 const state=(await raw.query('select * from scout.trackers where id=$1',[tracker.id])).rows[0];
 assert.equal(state.failure_count,1);assert.equal(state.last_error,'source_unavailable');assert.equal(state.last_successful_check,null);assert.equal(state.discovery_checked_at,null);
 t.diagnostic(JSON.stringify({mocked_http:true,model_calls:0,cost:db.metrics}));
});

test('Page investigates the complete source, follows evidence links and skips unchanged repeats without discovery',async t=>{
 const {raw,db,tracker}=await setup(t);
 await raw.query("update scout.trackers set collector='web_page' where id=$1",[tracker.id]);
 const agenda='https://example.org/agenda';let calls=0;
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async url=>new Response(url===agenda?'<main>Workshop agenda: technical demonstration</main>':'<main>BBNJ implementation workshop on 10 December 2099. <a href="/agenda">Agenda</a></main>',{headers:{'content-type':'text/html'}}),modelFor:(item,{functions,readUrl})=>async(_instructions,input,schema)=>{
  calls++;assert.ok(!schema.properties.items);assert.equal(item.url,feedURL);assert.match(JSON.stringify(input),/BBNJ implementation workshop/);
  assert.match(JSON.stringify(await readUrl(agenda)),/technical demonstration/);
  await functions[0].run({queries:['HSA'],urls:[]});
  assert.ok(schema.properties.decisions.items.properties.fields.anyOf[0].required.includes('source_name'));
  return answer([create({...finding,source_name:'  Bloomberg  ',supporting_urls:[agenda]})]);
 }});
 const first=await run();assert.equal(first.state,'saved');assert.equal(first.created,1);assert.equal(calls,2);
 const record=(await raw.query('select * from scout.records')).rows[0];
 assert.deepEqual(record.sources,[{url:feedURL,role:'finding',name:'Bloomberg'},{url:agenda,role:'supporting'}]);
 assert.deepEqual((await raw.query('select item_key,pending from scout.source_items')).rows,[{item_key:feedURL,pending:false}]);
 const preview=await prepareMessages(db,{kind:'findings',ids:[record.id]});assert.equal(preview.payloads[0].text,finding.description+' · <'+feedURL+'|Bloomberg>');
 assert.deepEqual(mergeFinding(normalizeFinding({...finding,supporting_urls:[agenda]},feedURL),record).sources,record.sources);
 const cost={...db.metrics},repeat=await run();assert.equal(repeat.processed,0);assert.equal(calls,2);
 assert.deepEqual((await raw.query('select * from scout.records')).rows[0],record);
 t.diagnostic(JSON.stringify({mocked_model:true,page_sql_cost:cost,unchanged_sql_cost:Object.fromEntries(Object.keys(cost).map(k=>[k,db.metrics[k]-cost[k]]))}));
});

test('an Index native-file singleton still checks its own resource without downloading a body',async t=>{
 const {raw,db,tracker}=await setup(t),url=publication+'.pdf';let reads=0,calls=0,unchanged=false;
 await raw.query('update scout.trackers set url=$2 where id=$1',[tracker.id,url]);
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async(requested,options)=>{
  reads++;assert.equal(requested,url);
  if(unchanged){assert.ok(options.headers['If-Modified-Since']);return new Response(null,{status:304});}
  return new Response(null,{headers:{'content-type':'application/pdf'}});
 },modelFor:model(async({input})=>{calls++;assert.equal(input.content.media_type,'application/pdf');assert.equal(input.content.content,undefined);return answer([]);})});
 assert.equal((await run()).processed,1);assert.equal((await run()).processed,1);
 unchanged=true;assert.equal((await run()).processed,0);assert.equal(reads,3);assert.equal(calls,2);
 const item=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(item.pending,false);assert.equal(item.request_fingerprint,null);assert.ok(item.request_checked_at);
});

test('Index investigates linked publications without turning itself into a finding item',async t=>{
 const {raw,db,tracker}=await setup(t);let discoveries=0,investigations=0;
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async url=>new Response(url===publication?'<main>CHM technical webinar</main>':'<main><a href="'+publication+'">CHM webinar</a></main>',{headers:{'content-type':'text/html'}}),modelFor:(item,{functions})=>async(_instructions,_input,schema)=>{
  if(schema.properties.items){discoveries++;return {items:[{url:feedURL,summary:'Index'},{url:publication,summary:'CHM webinar'}]};}
  investigations++;assert.equal(item.url,publication);await functions[0].run({queries:['HSA'],urls:[]});return answer([create(finding)]);
 }});
 assert.equal(result.state,'saved');assert.equal(discoveries,1);assert.equal(investigations,2);
 assert.deepEqual((await raw.query('select item_key from scout.source_items')).rows,[{item_key:publication}]);
 assert.deepEqual((await raw.query('select sources from scout.records')).rows[0].sources,[{url:publication,role:'finding'}]);
});

test('collection commits pending Slack delivery separately and unchanged checks do not enqueue it again',async t=>{
 const {raw,db,tracker}=await setup(t);await raw.query("update scout.trackers set collector='web_page' where id=$1",[tracker.id]);
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async()=>new Response('<main>CHM technical webinar</main>',{headers:{'content-type':'text/html'}}),
  modelFor:model(async({search})=>{await search({queries:['HSA'],urls:[]});return answer([create(finding),create({...finding,description:'Dev review',score:60}),create({...finding,description:'Unassessed',score:null})]);})});
 const first=await run();assert.equal(first.created,3);assert.equal(first.state,'saved');
 assert.equal('notifications' in first,false);assert.equal('calendar' in first,false);
 const pending=await prepareMessages(db,{kind:'pending'}),sent=[];
 assert.equal(pending.records.length,2);
 assert.deepEqual(pending.payloads.map(p=>p.channel).sort(),[CHANNEL,DM_CHANNEL].sort());
 assert.equal((await sendMessages(db,pending,async payload=>{sent.push(payload);return {status:200,body:JSON.stringify({ok:true,channel:payload.channel,ts:'123.456'})};})).communicated,2);
 assert.equal((await run()).created,0);
 assert.equal((await prepareMessages(db,{kind:'pending'})).records.length,0);assert.equal(sent.length,2);
 assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,3);
});

test('tracker modes preserve index progress, reset changed modes and replace Bloomberg without deleting findings',async t=>{
 const name='20261119180000_scout_tracker_modes.sql', {raw,tracker}=await setup(t,{before:name});
 await raw.query("update scout.trackers set collector='web',last_checked_at=now(),last_successful_check=now(),discovery_request_url=url,discovery_checked_at=now(),discovery_fingerprint='keep' where id=$1",[tracker.id]);
 await raw.query("insert into scout.source_items(tracker_id,item_key,url,pending) values($1,'keep',$2,false)",[tracker.id,publication]);
 const original=(await raw.query('select * from scout.trackers where id=$1',[tracker.id])).rows[0];
 const un='fa465a3b-c9d3-4810-9efb-cd6ab9dcc49c',bloomberg='b95f96b1-1252-43f5-93ea-e17cc8704b49';
 await raw.query("insert into scout.trackers(id,name,url,collector,cadence,enabled) values($1,'UN','https://treaties.un.org/status','web','1 day',true),($2,'Bloomberg','https://www.bloomberg.org/environment/protecting-the-oceans/','web','1 day',true)",[un,bloomberg]);
 await raw.query("update scout.trackers set last_checked_at=now(),last_successful_check=now(),lease_id=gen_random_uuid(),lease_until=now()+interval '1 minute',discovery_request_url=url,discovery_checked_at=now(),discovery_fingerprint='obsolete' where id=$1",[un]);
 await raw.query("insert into scout.source_items(tracker_id,item_key,url,pending) select id,'obsolete',url,true from scout.trackers where id in ($1,$2)",[un,bloomberg]);
 await raw.exec("insert into scout.records(description) values('Keep useful finding')");
 await raw.exec(await readFile(new URL('../supabase/migrations/'+name,import.meta.url),'utf8'));
 assert.deepEqual((await raw.query('select * from scout.trackers where id=$1',[tracker.id])).rows[0],{...original,collector:'web_index'});
 assert.equal((await raw.query('select item_key from scout.source_items where tracker_id=$1',[tracker.id])).rows[0].item_key,'keep');
 const page=(await raw.query('select * from scout.trackers where id=$1',[un])).rows[0];assert.equal(page.collector,'web_page');assert.equal(page.enabled,true);
 for(const key of ['last_checked_at','last_successful_check','lease_id','lease_until','discovery_request_url','discovery_checked_at','discovery_fingerprint'])assert.equal(page[key],null);
 assert.equal((await raw.query('select count(*)::int n from scout.source_items where tracker_id in ($1,$2)',[un,bloomberg])).rows[0].n,0);
 const press=(await raw.query('select * from scout.trackers where id=$1',[bloomberg])).rows[0];assert.equal(press.url,'https://www.bloomberg.org/press/');assert.equal(press.collector,'web_index');assert.equal(press.enabled,true);assert.equal(press.last_successful_check,null);
 const blog=(await raw.query("select * from scout.trackers where url='https://www.bloomberg.org/blog/'")).rows[0];assert.equal(blog.collector,'web_index');assert.equal(blog.enabled,true);assert.equal(blog.last_successful_check,null);
 await raw.query("update scout.trackers set enabled=false,collector='web_page' where id=$1",[tracker.id]);assert.equal((await raw.query('select enabled from scout.trackers where id=$1',[tracker.id])).rows[0].enabled,false);
 assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,1);
 await assert.rejects(raw.query("update scout.trackers set collector='web' where id=$1",[tracker.id]),{code:'23514'});
});

test('RSS -> real provider-tool mechanics -> duplicate update -> specific Slack finding URL; stable repeat makes zero model calls',async t=>{
 const {raw,db,tracker}=await setup(t);
 const id=(await raw.query("insert into scout.records(description,type,score,sources) values('HSA technical CHM webinar','event',85,$1::jsonb) returning id",[JSON.stringify([{url:feedURL,role:'unclassified'}])])).rows[0].id;
 let requests=0,searches=0;
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async()=>rss(),modelFor:(source,options)=>trackerModel({source,...options,openaiApiKey:'fixture',fetch:async(_url,request)=>{
  requests++;const body=JSON.parse(request.body);assert.equal(body.store,false);
  const output=body.input.find(i=>i.type==='function_call_output');
  if(!output){searches++;assert.ok(body.tools.some(f=>f.name==='search_findings'));return Response.json({status:'completed',output:[{type:'function_call',name:'search_findings',call_id:'lookup',arguments:JSON.stringify({queries:['HSA CHM'],urls:[]})}]});}
  const candidates=JSON.parse(output.output);assert.equal(candidates.records.length,1);
  for(const key of ['revision','modified','pending','slack_channel_post','slack_dm_post'])assert.equal(Object.hasOwn(candidates.records[0],key),false);
  return response(answer([update(candidates.records[0],finding)]));
 }})});
 const first=await run();assert.equal(first.changed,1);assert.equal(first.created,0);assert.equal(searches,2);
 const record=(await raw.query('select * from scout.records where id=$1',[id])).rows[0];
 assert.ok(record.sources.some(s=>s.role==='finding'&&s.url===publication));assert.equal(record.details,finding.details);
 const preview=await prepareMessages(db,{kind:'findings',ids:[id]});assert.match(preview.payloads[0].text,/<https:\/\/example.org\/articles\/chm\|Read more>/);
 const before=requests;const repeat=await run();assert.equal(repeat.processed,0);assert.equal(requests,before);
 assert.deepEqual((await raw.query('select * from scout.records where id=$1',[id])).rows[0],record);
 assert.equal((await raw.query('select pending from scout.source_items')).rows[0].pending,false);
 t.diagnostic(JSON.stringify({mocked_model:true,first_sql_cost:db.metrics,duplicate_searches:searches}));
});

test('matched updates retain new source URLs and unchanged facts; identical updates consume progress without finding writes',async t=>{
 const {raw,db,tracker}=await setup(t);
 const namedFinding={...finding,source_name:'HSA'};
 await raw.query("update scout.trackers set url=$2,collector='web_page' where id=$1",[tracker.id,publication]);
 const id=(await raw.query('insert into scout.records(description,details,type,score,organizations,date,sources) values($1,$2,$3,$4,$5,$6,$7::jsonb) returning id',
  [finding.description,finding.details,finding.type,finding.score,finding.organizations,finding.date,JSON.stringify([{url:feedURL,role:'unclassified'}])])).rows[0].id;
 const original=(await raw.query('select * from scout.records where id=$1',[id])).rows[0];
 let version=0,requests=0,searches=0;
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async()=>new Response('<main>Article revision '+version+'</main>',{headers:{'content-type':'text/html'}}),modelFor:(source,options)=>trackerModel({source,...options,openaiApiKey:'fixture',fetch:async(_url,request)=>{
  requests++;const body=JSON.parse(request.body),output=body.input.find(i=>i.type==='function_call_output');
  if(!output){searches++;return Response.json({status:'completed',output:[{type:'function_call',name:'search_findings',call_id:'lookup',arguments:JSON.stringify({queries:['HSA'],urls:[]})}]});}
  const candidates=JSON.parse(output.output);assert.equal(candidates.records.length,1);
  return response(answer([update(candidates.records[0],namedFinding)]));
 }})});
 const first=await run();assert.equal(first.state,'saved');assert.equal(first.created,0);assert.equal(first.changed,1);assert.equal(first.processed,1);
 const record=(await raw.query('select * from scout.records where id=$1',[id])).rows[0];
 assert.deepEqual(record,{...original,sources:[...original.sources,{url:publication,role:'finding',name:'HSA'}],modified:record.modified});
 assert.deepEqual(record.modified.slice(0,-1),original.modified);
 const firstCost={...db.metrics};version++;
 const second=await run();assert.equal(second.state,'saved');assert.equal(second.created,0);assert.equal(second.changed,0);assert.equal(second.saved,1);assert.equal(second.processed,1);
 assert.equal(searches,4);assert.equal(requests,8);
 assert.deepEqual((await raw.query('select * from scout.records where id=$1',[id])).rows[0],record);
 assert.equal((await raw.query('select pending from scout.source_items')).rows[0].pending,false);
 t.diagnostic(JSON.stringify({mocked_model:true,first_sql_cost:firstCost,identical_update_sql_cost:Object.fromEntries(Object.keys(firstCost).map(k=>[k,db.metrics[k]-firstCost[k]])),identical_finding_writes:0}));
 namedFinding.source_name='High Seas Alliance';version++;
 assert.equal((await run()).changed,1);
 assert.equal((await raw.query('select sources from scout.records where id=$1',[id])).rows[0].sources.find(s=>s.url===publication).name,'High Seas Alliance');
});

test('collection can investigate past 100 seconds and commit after 120 before its lease expires',async t=>{
 const {raw,db,tracker}=await setup(t);
 await raw.query("update scout.trackers set collector='web_page' where id=$1",[tracker.id]);
 const started=Date.now(),models=[];let investigated=false,delayedCommit=false;
 t.mock.timers.enable({apis:['Date'],now:started});
 const transaction=db.transaction.bind(db);
 t.mock.method(db,'transaction',(work,options)=>transaction(async tx=>{
  if(investigated&&!delayedCommit){t.mock.timers.tick(6000);delayedCommit=true;}
  return work(tx);
 },options));
 const result=await intake(db,{trackerId:tracker.id,
  sourceFetch:async()=>new Response('<main>HSA workshop</main>',{headers:{'content-type':'text/html'}}),
  modelFor:(_item,options)=>async()=>{
   models.push(options.model);assert.equal(options.deadline,started+120000);
   const lease=(await raw.query('select extract(epoch from lease_until-last_checked_at)::float8 seconds from scout.trackers where id=$1',[tracker.id])).rows[0].seconds;
   assert.ok(lease>=140&&lease<141);
   t.mock.timers.tick(options.model==='gpt-6-luna'?100001:18999);
   await options.functions[0].run({queries:['HSA'],urls:[]});
   investigated=options.model==='gpt-6.1-terra';
   return answer([create({...finding,score:options.model==='gpt-6-luna'?85:0})]);
  }
 });
 assert.equal(result.state,'saved');assert.equal(result.created,1);assert.equal(result.skipped,0);
 assert.deepEqual(models,['gpt-6-luna','gpt-6.1-terra']);
 assert.equal(Date.now(),started+125000);
 assert.equal((await raw.query('select slack_dm_post from scout.records')).rows[0].slack_dm_post,null);
 const saved=(await raw.query('select lease_until,last_successful_check from scout.trackers where id=$1',[tracker.id])).rows[0];
 assert.equal(saved.lease_until,null);assert.equal(new Date(saved.last_successful_check).getTime(),started);
});

test('attempted timeout and unattempted items stay pending, and recovery preserves earlier commits',async t=>{
 const {raw,db,tracker}=await setup(t);const seen=[];let broken=true;
 t.mock.timers.enable({apis:['Date'],now:Date.now()});
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async url=>url===feedURL?rss([['a',publication,'A'],['b',publication+'-b','B'],['c',publication+'-c','C']]):new Response('<main>Article</main>',{headers:{'content-type':'text/html'}}),modelFor:model(async({item,search})=>{
  seen.push(item.url);if(broken&&item.url.endsWith('-b')){t.mock.timers.tick(120001);throw Object.assign(new Error('runtime_bound'),{reason:'runtime_bound'});}
  await search({queries:['HSA'],urls:[]});return answer([create({...finding,description:item.url})]);
 })});
 const first=await run();assert.equal(first.processed,1);assert.equal(first.skipped,1);assert.equal(first.state,'deferred');
 assert.deepEqual((await raw.query('select pending,last_error from scout.source_items order by item_key')).rows,[{pending:false,last_error:null},{pending:true,last_error:'runtime_bound'},{pending:true,last_error:null}]);
 assert.equal((await raw.query("select request_checked_at from scout.source_items where item_key='b'")).rows[0].request_checked_at,null);
 const earlier=(await raw.query('select * from scout.records')).rows[0];
 t.mock.timers.reset();broken=false;seen.length=0;const second=await run();assert.equal(second.processed,2);assert.deepEqual(seen,[publication+'-c',publication+'-c',publication+'-b',publication+'-b']);
 assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,3);
 assert.deepEqual((await raw.query('select * from scout.records where id=$1',[earlier.id])).rows[0],earlier);
 assert.ok((await raw.query('select * from scout.source_items')).rows.every(r=>!r.pending));
});

test('an unavailable final item stays pending without a model call or false source completion',async t=>{
 const {raw,db,tracker}=await setup(t),bad=publication+'-bad';const seen=[];
 await raw.query("insert into scout.source_items(tracker_id,item_key,url,request_url,request_checked_at,request_fingerprint) values($1,'b',$2,$2,now()-interval '1 day','prior'),($1,'a',$3,null,null,null)",[tracker.id,bad,publication]);
 await raw.query('update scout.trackers set failure_count=1 where id=$1',[tracker.id]);
 const prior=(await raw.query("select * from scout.source_items where item_key='b'")).rows[0],before={...db.metrics};
 const options={sourceFetch:async url=>{if(url===bad)throw new Error('Unavailable');return new Response('<main>CHM webinar</main>',{headers:{'content-type':'text/html'}});},modelFor:model(async({item,search})=>{
  seen.push(item.url);await search({queries:['HSA'],urls:[]});return answer([create(finding)]);
 })};
 const result=await intake(db,options);
 assert.equal(result.state,'deferred');assert.equal(result.created,1);assert.equal(result.processed,1);assert.equal(result.skipped,1);assert.deepEqual(seen,[publication,publication]);
 assert.ok(result.diagnostics.some(d=>d.url===bad&&d.reason==='source_unavailable'));
 const skipped=(await raw.query("select * from scout.source_items where item_key='b'")).rows[0];
 assert.equal(skipped.pending,true);assert.equal(skipped.last_error,'source_unavailable');assert.equal(skipped.consumed_at,null);
 for(const key of ['request_url','request_checked_at','request_fingerprint'])assert.deepEqual(skipped[key],prior[key]);
 const parent=(await raw.query('select * from scout.trackers where id=$1',[tracker.id])).rows[0];assert.equal(parent.failure_count,2);assert.equal(parent.last_error,'source_unavailable');assert.equal(parent.last_successful_check,null);assert.equal(parent.lease_id,null);
 t.diagnostic(JSON.stringify({mocked_model:true,unavailable_link_model_calls:0,success_then_unavailable_sql:Object.fromEntries(Object.keys(before).map(k=>[k,db.metrics[k]-before[k]])),warning_column_bytes:(await raw.query("select pg_column_size(last_error) n from scout.source_items where item_key='b'")).rows[0].n}));
 assert.equal((await intake(db,options)).state,'deferred');
 assert.equal((await raw.query('select failure_count from scout.trackers')).rows[0].failure_count,3);
 assert.equal((await intake(db,options)).state,'idle');assert.deepEqual(seen,[publication,publication]);
});

test('unreadable and incomplete items stay pending while later work saves, and retry clears their warnings',async t=>{
 const {raw,db,tracker}=await setup(t);let broken=false,version=0;const seen=[];
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async url=>url===feedURL?rss([['a',publication+'/'+version+'-a','A'+version],['b',publication+'/'+version+'-b','B'+version],['c',publication+'/'+version+'-c','C'+version]]):new Response('<main>Article '+version+'</main>',{headers:{'content-type':'text/html'}}),modelFor:model(async({item})=>{
  seen.push(item.url);if(broken&&!item.url.endsWith('-c'))throw Object.assign(new Error('item failure'),{reason:item.url.endsWith('-a')?'model_unreadable':'output_incomplete'});return answer([]);
 })});
 assert.equal((await run()).processed,3);
 const prior=(await raw.query('select request_checked_at,request_fingerprint from scout.source_items order by item_key')).rows;
 const completedThrough=(await raw.query('select last_successful_check from scout.trackers')).rows[0].last_successful_check;
 version++;broken=true;seen.length=0;const skipped=await run();assert.equal(skipped.state,'deferred');assert.equal(skipped.processed,1);assert.equal(skipped.skipped,2);assert.equal(seen.length,3);
 const rows=(await raw.query('select * from scout.source_items order by item_key')).rows;
 assert.deepEqual(rows.map(r=>r.last_error),['model_unreadable','output_incomplete',null]);assert.deepEqual(rows.map(r=>r.pending),[true,true,false]);
 assert.deepEqual((await raw.query('select last_successful_check from scout.trackers')).rows[0].last_successful_check,completedThrough);
 for(let i=0;i<2;i++){assert.deepEqual(rows[i].request_checked_at,prior[i].request_checked_at);assert.equal(rows[i].request_fingerprint,prior[i].request_fingerprint);}
 seen.length=0;assert.equal((await run()).processed,0);assert.deepEqual(seen,[publication+'/'+version+'-a',publication+'/'+version+'-b']);
 broken=false;assert.equal((await run()).processed,2);
 assert.ok((await raw.query('select * from scout.source_items')).rows.every(r=>!r.pending&&r.last_error===null&&r.request_fingerprint!==prior[0].request_fingerprint));
});

test('ignored web items survive changed listings, pruning and tracker resets without item reads',async t=>{
 const {raw,db,tracker}=await setup(t),ignoredURL='https://portals.iucn.org/library/sites/library/files/resrecfiles/WCC_2020_RES_128_EN.pdf';
 await raw.query("insert into scout.source_items(tracker_id,item_key,url,pending,ignored,last_error) values($1,$2,$2,false,true,'model_unreadable')",[tracker.id,ignoredURL]);
 const original=(await raw.query('select * from scout.source_items where ignored')).rows[0];
 let version=0,discoveries=0;const reads=[],investigations=[];
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async url=>{
  reads.push(url);assert.notEqual(url,ignoredURL);
  return new Response(url===feedURL?'<main>Index '+version+' '+(version===1?'':`<a href="${ignoredURL}">Ignored resolution</a>`)+`<a href="${publication}">Allowed article</a></main>`:`<main>Allowed article ${version}</main>`,{headers:{'content-type':'text/html'}});
 },modelFor:item=>async(_instructions,_input,schema)=>{
  if(schema.properties.items){discoveries++;return {items:(version===1?[publication]:[ignoredURL,publication]).map(url=>({url,summary:'Listed article'}))};}
  investigations.push(item.url);assert.equal(item.url,publication);return answer([]);
 }});
 for(;version<3;version++){
  assert.equal((await run()).processed,version===0?1:0);
  assert.deepEqual((await raw.query('select * from scout.source_items where ignored')).rows,[original]);
 }
 assert.equal(discoveries,3);assert.deepEqual(investigations,[publication]);
 assert.deepEqual(reads,[feedURL,publication,feedURL,feedURL]);
 await assert.rejects(raw.query('update scout.source_items set pending=true where ignored'),{code:'23514'});
 await raw.query("update scout.trackers set collector='web_page' where id=$1",[tracker.id]);
 assert.deepEqual((await raw.query('select * from scout.source_items')).rows,[original]);
 await raw.query('update scout.trackers set url=$2 where id=$1',[tracker.id,'https://example.org/new']);
 assert.deepEqual((await raw.query('select * from scout.source_items')).rows,[original]);
 t.diagnostic(JSON.stringify({mocked_http_and_models:true,changed_indexes:3,ignored_item_reads:0,ignored_item_investigations:0,cost:db.metrics}));
});

test('fingerprint migration removes only RSS versions and preserves processing, findings, reviews and tracker state',async t=>{
 const migration='20261202000000_scout_fingerprint_state.sql';
 const {raw,tracker}=await setup(t,{before:migration});
 await raw.query("update scout.trackers set discovery_request_url=url,discovery_checked_at='2026-12-01T12:00:00Z',discovery_fingerprint='index',last_successful_check='2026-12-01T12:00:00Z' where id=$1",[tracker.id]);
 for(const [key,pending,ignored,error] of [['completed',false,false,'source_unavailable'],['pending',true,false,'model_unreadable'],['ignored',false,true,'source_invalid']])
  await raw.query(`insert into scout.source_items(tracker_id,item_key,url,observed_version,consumed_version,pending,ignored,last_error,
   consumed_at,request_url,request_checked_at,request_fingerprint)
   values($1,$2,$3,'observed','consumed',$4,$5,$6,'2026-12-01T12:00:00Z',$3,'2026-12-01T11:00:00Z','page')`,[tracker.id,key,publication+'-'+key,pending,ignored,error]);
 const record=(await raw.query("insert into scout.records(description,type,score) values('Preserved finding','announcement',85) returning id")).rows[0].id;
 const reviewer=(await raw.query('insert into auth.users(id) values(gen_random_uuid()) returning id')).rows[0].id;
 await raw.query("insert into scout.finding_reviews(reviewer_id,record_id,priority,notes) values($1,$2,'high','Preserved review')",[reviewer,record]);
 const items=(await raw.query('select * from scout.source_items order by item_key')).rows;
 const trackers=(await raw.query('select * from scout.trackers')).rows;
 const findings=(await raw.query('select * from scout.records')).rows;
 const reviews=(await raw.query('select * from scout.finding_reviews')).rows;
 const sql=await readFile(new URL('../supabase/migrations/'+migration,import.meta.url),'utf8');
 await raw.query("update scout.trackers set lease_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '140 seconds' where id=$1",[tracker.id]);
 await assert.rejects(raw.exec(sql),/Drain Scout reader leases/);await raw.exec('rollback');
 assert.deepEqual((await raw.query('select * from scout.source_items order by item_key')).rows,items);
 await raw.query('update scout.trackers set lease_id=null,lease_until=null where id=$1',[tracker.id]);
 await raw.exec(sql);
 assert.deepEqual((await raw.query('select * from scout.source_items order by item_key')).rows,items.map(({observed_version,consumed_version,...item})=>item));
 assert.deepEqual((await raw.query('select * from scout.trackers')).rows,trackers);
 assert.deepEqual((await raw.query('select * from scout.records')).rows,findings);
 assert.deepEqual((await raw.query('select * from scout.finding_reviews')).rows,reviews);
 await raw.exec('set role authenticated');await assert.rejects(raw.query('select * from scout.source_items'),{code:'42501'});await raw.exec('reset role');
});

test('failed-item migration reopens evidenced failures while preserving warnings, findings and source checkpoints',async t=>{
 const migration='20261201000000_scout_failed_items_pending.sql';
 const {raw,tracker}=await setup(t,{before:migration});
 await raw.query("update scout.trackers set last_successful_check='2026-11-30T12:00:00Z',discovery_checked_at='2026-11-30T12:00:00Z',discovery_request_url=url,discovery_fingerprint='index' where id=$1",[tracker.id]);
 await raw.exec("insert into scout.records(description,type,score) values('HSA: preserved finding','announcement',85)");
 const failures=['runtime_bound','model_unreadable','output_incomplete','invalid_output','invalid_json','output_truncated','url_retrieval_failed','retrieval_metadata_missing'];
 for(const [key,error,ignored] of [...failures.map(reason=>[reason,reason,false]),['read-warning','source_unavailable',false],['invalid-read-warning','source_invalid',false],['success',null,false],['ignored','runtime_bound',true]]){
  await raw.query(`insert into scout.source_items(tracker_id,item_key,url,observed_version,consumed_version,pending,consumed_at,
   request_url,request_checked_at,request_fingerprint,last_error,ignored)
   values($1,$2,$3,'v1','v1',false,'2026-11-30T12:00:00Z',$3,'2026-11-29T12:00:00Z','prior',$4,$5)`,[tracker.id,key,publication+'-'+key,error,ignored]);
 }
 const sourceBefore=(await raw.query('select * from scout.trackers')).rows;
 const findingsBefore=(await raw.query('select * from scout.records')).rows;
 const itemsBefore=(await raw.query('select * from scout.source_items order by item_key')).rows;
 const sql=await readFile(new URL('../supabase/migrations/'+migration,import.meta.url),'utf8');
 await raw.query("update scout.trackers set lease_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '140 seconds' where id=$1",[tracker.id]);
 await assert.rejects(raw.exec(sql),/Drain Scout reader leases/);await raw.exec('rollback');
 await raw.query('update scout.trackers set lease_id=null,lease_until=null where id=$1',[tracker.id]);
 await raw.exec(sql);
 const after=(await raw.query('select * from scout.source_items order by item_key')).rows;
 for(let i=0;i<after.length;i++){
  const prior=itemsBefore[i];
  assert.deepEqual(after[i],failures.includes(prior.item_key)?{...prior,pending:true,consumed_version:null,consumed_at:null}:prior);
 }
 assert.deepEqual((await raw.query('select * from scout.trackers')).rows,sourceBefore);
 assert.deepEqual((await raw.query('select * from scout.records')).rows,findingsBefore);
 await raw.exec(sql);assert.deepEqual((await raw.query('select * from scout.source_items order by item_key')).rows,after);
});

test('irrelevant and reasoned-skip items consume progress without finding writes; failed saves do not consume',async t=>{
 const {raw,db,tracker}=await setup(t);let mode='irrelevant';
 await raw.query("update scout.trackers set collector='web_page' where id=$1",[tracker.id]);
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async()=>new Response(mode,{headers:{'content-type':'text/plain'}}),modelFor:model(async({search})=>{
  if(mode==='irrelevant')return answer([]);
  if(mode==='skip')return answer([{action:'skip',id:null,fields:null,reason:'The development is confirmed old.'}]);
  await search({queries:['HSA'],urls:[]});return answer([create({...finding,description:'Reject'})]);
 })});
 assert.equal((await run()).processed,1);mode='skip';assert.equal((await run()).ambiguous,1);
 await raw.exec("alter table scout.records add constraint reject_fixture check(description<>'Reject')");mode='fail';
 const failed=await run();assert.equal(failed.state,'deferred');assert.equal(failed.processed,0);
 assert.equal((await raw.query('select pending from scout.source_items')).rows[0].pending,true);
 assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,0);
});

test('read-only search crosses type/date and includes details; stale update or changed create searches roll back',async t=>{
 const {raw,db}=await setup(t);
 const id=(await raw.query("insert into scout.records(description,type,date,details,sources) values('Short label','announcement','2020','Specific technical tool version five','[]') returning id")).rows[0].id;
 const args={queries:['technical five'],urls:[]},lookup=await searchFindings(db,args);assert.equal(lookup.records[0].id,id);
 const item={url:publication};const investigation={decisions:[update(lookup.records[0],finding)],lookups:[{args,records:lookup.records}],invalid_scheduling:{}};
 await raw.query("update scout.records set modified=array_append(modified,clock_timestamp()) where id=$1",[id]);
 await assert.rejects(db.transaction(tx=>applyDecisions(tx,[{item,investigation}])),{reason:'stale_record'});
 const emptyArgs={queries:['brand new'],urls:[]},empty=await searchFindings(db,emptyArgs);
 await raw.query("insert into scout.records(description,sources) values('Brand new development','[]')");
 await assert.rejects(db.transaction(tx=>applyDecisions(tx,[{item,investigation:{decisions:[create(finding)],lookups:[{args:emptyArgs,records:empty.records}],invalid_scheduling:{}}}])),{reason:'stale_record'});
 assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,2);
});

test('details preserve exact saved text without new facts, retain multibyte text, and missing dates retain saved scheduling facts',()=>{
 const old={...normalizeFinding({...finding,details:'Established facts.',date:'2099-12-10',starttime:'09:00',timezone:'UTC',enddate:'2099-12-12',endtime:'17:00'},publication)};
 const merged=mergeFinding(normalizeFinding({...finding,details:null,date:null,starttime:null,timezone:null,enddate:null,endtime:null},publication),old);
 assert.equal(merged.details,old.details);assert.equal(merged.date,'2099-12-10');assert.equal(merged.starttime,'09:00');assert.equal(merged.enddate,'2099-12-12');
 assert.equal(normalizeFinding({...finding,details:'海'.repeat(1366)},publication).details,'海'.repeat(1366));
 assert.equal(normalizeFinding({...finding,details:'x'.repeat(4096)},publication).details.length,4096);
 assert.equal(mergeFinding(normalizeFinding({...finding,details:'海'.repeat(1366)},publication),old).details,'海'.repeat(1366));
});

test('incoming scores replace saved scores, including zero and unassessed, independently of fact changes',()=>{
 const old=normalizeFinding({...finding,score:92},publication);
 assert.equal(mergeFinding(normalizeFinding({...finding,score:20},'https://example.org/another-source'),old).score,20);
 assert.equal(mergeFinding(normalizeFinding({...finding,score:20,details:'Corrected implementation facts.'},publication),old).score,20);
 assert.equal(mergeFinding(normalizeFinding({...finding,score:20},publication),{...old,score:0}).score,20);
 assert.equal(mergeFinding(normalizeFinding({...finding,score:20},publication),{...old,score:null}).score,20);
 for(const score of [0,null])assert.equal(mergeFinding(normalizeFinding({...finding,score},publication),old).score,score);
});

test('rescheduled dates and less precise corrections save their source before consumption; identical repeats make no finding write',async t=>{
 const {raw,db,tracker}=await setup(t);
 await raw.query("update scout.trackers set collector='web_page' where id=$1",[tracker.id]);
 const original=(await raw.query("insert into scout.records(description,details,type,score,organizations,date,starttime,timezone,enddate,endtime,sources) values($1,$2,$3,$4,$5,$6,'09:00','UTC',$7,'17:00',$8::jsonb) returning *",
  [finding.description,finding.details,finding.type,finding.score,finding.organizations,finding.date,'2099-12-12',JSON.stringify([{url:publication,role:'finding'}])])).rows[0];
 let version=0,modelCalls=0,fields={...finding,date:'2100-01-08',starttime:'10:00',enddate:'2100-01-09',endtime:'18:00',timezone:'UTC'};
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async()=>new Response('<main>Rescheduled HSA workshop version '+version+'</main>',{headers:{'content-type':'text/html'}}),modelFor:model(async({search})=>{
  modelCalls++;const found=await search({queries:['HSA'],urls:[]});
  return answer([update(found.records[0],fields)]);
 })});
 const first=await run();
 assert.equal(first.state,'saved');assert.equal(first.changed,1);assert.equal(first.created,0);assert.equal(first.ambiguous,0);assert.equal(first.processed,1);
 const exact=(await raw.query('select * from scout.records where id=$1',[original.id])).rows[0];
 assert.equal(exact.date,fields.date);assert.equal(exact.starttime,fields.starttime);assert.equal(exact.enddate,fields.enddate);assert.equal(exact.endtime,fields.endtime);
 assert.deepEqual(exact.sources,[{url:publication,role:'finding'},{url:feedURL,role:'finding'}]);
 assert.deepEqual(exact.modified.slice(0,-1),original.modified);
 assert.equal((await raw.query('select pending from scout.source_items where tracker_id=$1',[tracker.id])).rows[0].pending,false);
 fields={...finding,date:'2100-02',enddate:'2100-03'};version++;
 const second=await run();
 assert.equal(second.changed,1);assert.equal(second.created,0);assert.equal(second.ambiguous,0);assert.equal(second.processed,1);
 const partial=(await raw.query('select * from scout.records where id=$1',[original.id])).rows[0];
 assert.equal(partial.date,'2100-02');assert.equal(partial.enddate,'2100-03');assert.equal(partial.endtime,null);
 assert.deepEqual(partial.sources,exact.sources);assert.deepEqual(partial.modified.slice(0,-1),exact.modified);
 const cost={...db.metrics};version++;
 const repeat=await run();
 assert.equal(repeat.changed,0);assert.equal(repeat.saved,1);assert.equal(repeat.processed,1);assert.equal(modelCalls,6);
 assert.deepEqual((await raw.query('select * from scout.records')).rows,[partial]);
 assert.equal((await raw.query('select pending from scout.source_items where tracker_id=$1',[tracker.id])).rows[0].pending,false);
 t.diagnostic(JSON.stringify({mocked_model:true,real_local_sql:true,identical_finding_writes:0,repeat_cost:Object.fromEntries(Object.keys(cost).map(k=>[k,db.metrics[k]-cost[k]]))}));
});

test('text limits clip Unicode, avoid identical repeat writes and validate existing descriptions',async t=>{
 const name='20261119230000_scout_text_limits.sql',{raw,db}=await setup(t,{before:name});
 const legacy=(await raw.query('insert into scout.records(description,details) values($1,$2) returning *,modified::text[] as modified',
  ['海'.repeat(281),'Established facts.'])).rows[0];
 await raw.exec(await readFile(new URL('../supabase/migrations/'+name,import.meta.url),'utf8'));
 assert.deepEqual((await raw.query('select *,modified::text[] as modified from scout.records where id=$1',[legacy.id])).rows[0],legacy);
 for(const [description,details] of [['x'.repeat(281),null],['Short label','🐟'.repeat(4097)]])
  await assert.rejects(raw.query('insert into scout.records(description,details) values($1,$2)',[description,details]),{code:'23514'});
 await raw.exec(await readFile(new URL('../supabase/migrations/20261119234000_scout_validate_description_limit.sql',import.meta.url),'utf8'));
 await raw.exec(await readFile(new URL('../supabase/migrations/20261120220000_scout_numeric_ranking.sql',import.meta.url),'utf8'));
 await raw.exec(await readFile(new URL('../supabase/migrations/20261125180000_scout_slack_dm_post.sql',import.meta.url),'utf8'));
 const incoming={...finding,description:'🐟'.repeat(281),details:'🐟'.repeat(4097)},item={url:publication},args={queries:['HSA'],urls:[publication]};
 const first=await searchFindings(db,args);
 assert.equal((await db.transaction(tx=>applyDecisions(tx,[{item,investigation:{decisions:[create(incoming)],lookups:[{args,records:first.records}],invalid_fields:{}}}]))).created,1);
 const saved=(await searchFindings(db,args)).records[0];
 assert.equal(saved.description,'🐟'.repeat(280));assert.equal(saved.details,'🐟'.repeat(4096));
 const repeated=await db.transaction(tx=>applyDecisions(tx,[{item,investigation:{decisions:[update(saved,incoming)],lookups:[{args,records:[saved]}],invalid_fields:{}}}]));
 assert.equal(repeated.saved,1);assert.equal(repeated.changed,0);
 assert.deepEqual((await searchFindings(db,args)).records[0],saved);
 await raw.exec(await readFile(new URL('../supabase/migrations/20261119234000_scout_validate_description_limit.sql',import.meta.url),'utf8'));
 const clipped=(await raw.query('select *,modified::text[] as modified from scout.records where id=$1',[legacy.id])).rows[0];
 assert.equal(clipped.description,'海'.repeat(280));assert.equal(clipped.details,legacy.details);
 assert.deepEqual(clipped.modified.slice(0,-1),legacy.modified);
 assert.equal((await raw.query("select convalidated from pg_constraint where conrelid='scout.records'::regclass and conname='records_description_length'")).rows[0].convalidated,true);
 assert.deepEqual((await searchFindings(db,args)).records[0],saved);
});

test('field removal preserves facts, reviews and progress, and rolls back if a deadline cannot fit',async t=>{
 const name='20261119190000_scout_finding_contract.sql',{raw,tracker}=await setup(t,{before:name});
 const sql=await readFile(new URL('../supabase/migrations/'+name,import.meta.url),'utf8');
 const treaty=(await raw.query("insert into scout.records(description,type,date,deadline,details,sources) values('Official ratification','treaty_status','2026-11-15','2026-12','Established facts.',$1::jsonb) returning id",
  [JSON.stringify([{url:publication,role:'finding'}])])).rows[0].id;
 const overflow=(await raw.query("insert into scout.records(description,type,date,deadline,details) values('Application call','announcement','2026-11-16','2026-12-01',$1) returning id",['海'.repeat(1365)])).rows[0].id;
 await raw.exec("insert into scout.records(description,type) values('Unaffected finding','event')");
 const reviewer='00000000-0000-0000-0000-000000000001';
 await raw.query('insert into auth.users(id) values($1)',[reviewer]);
 await raw.query("insert into scout.finding_reviews(reviewer_id,record_id,priority,notes) values($1,$2,'high','Consequential treaty development')",[reviewer,treaty]);
 await raw.query("insert into scout.source_items(tracker_id,item_key,url,pending) values($1,'committed',$2,false)",[tracker.id,publication]);
 const before=(await raw.query('select *,modified::text[] as modified from scout.records order by id')).rows;
 const reviews=(await raw.query('select * from scout.finding_reviews')).rows;
 const progress=(await raw.query('select * from scout.source_items')).rows;
 await assert.rejects(raw.exec(sql),{code:'23514'});
 await raw.exec('rollback');
 assert.deepEqual((await raw.query('select *,modified::text[] as modified from scout.records order by id')).rows,before);
 await raw.query('update scout.records set details=null where id=$1',[overflow]);
 const started=performance.now();await raw.exec(sql);
 t.diagnostic(JSON.stringify({in_memory_database:true,migration_ms:Math.round(performance.now()-started),converted_rows:2,model_calls:0}));
 const records=(await raw.query('select *,modified::text[] as modified from scout.records order by id')).rows;
 for(const record of records){
  const old=before.find(r=>r.id===record.id);
  assert.equal(Object.hasOwn(record,'deadline'),false);
  assert.equal(record.date,old.date);assert.deepEqual(record.sources,old.sources);
  if(record.id===treaty||record.id===overflow){
   assert.deepEqual(record.modified.slice(0,-1),old.modified);
   assert.equal(record.modified.length,old.modified.length+1);
  }else{
   const {deadline,...unchanged}=old;assert.deepEqual(record,unchanged);
  }
 }
 assert.equal(records.find(r=>r.id===treaty).type,'announcement');
 assert.equal(records.find(r=>r.id===treaty).details,'Established facts. Submission deadline: 2026-12.');
 assert.equal(records.find(r=>r.id===overflow).details,'Submission deadline: 2026-12-01.');
 assert.deepEqual((await raw.query('select * from scout.finding_reviews')).rows,reviews);
 assert.deepEqual((await raw.query('select * from scout.source_items')).rows,progress);
 assert.deepEqual((await raw.query('select * from scout.trackers where id=$1',[tracker.id])).rows[0],tracker);
 assert.equal((await raw.query("select count(*)::int n from pg_proc where pronamespace='scout'::regnamespace and proname='findings'")).rows[0].n,1);
 assert.equal((await raw.query("select to_regclass('scout.records_deadlines') name")).rows[0].name,null);
 await assert.rejects(raw.query("insert into scout.records(description,type) values('Obsolete type','treaty_status')"),{code:'23514'});
 await raw.exec('set role anon');
 await assert.rejects(raw.query('select * from scout.findings()'),{code:'42501'});
 await raw.exec('reset role;set role authenticated');
 assert.deepEqual((await raw.query('select * from scout.findings()')).rows,[]);
 await raw.exec('reset role;set role service_role');
 assert.equal((await raw.query("select * from scout.findings(p_search=>'Submission deadline',p_from=>'2026-11-15',p_to=>'2026-11-15')")).rows[0].id,treaty);
 await raw.exec('reset role');
});

test('migration preserves IDs, timestamps and source URLs; reset clears only operational item state and browser cannot read it',async t=>{
 const {raw,tracker}=await setup(t,{before:true});
 const old=(await raw.query("insert into scout.records(description,sources,modified) values('Preserve',array['https://example.org/old'],array['2020-01-01 00:00:00.000001+00'::timestamptz]) returning id,modified::text[] as modified")).rows[0];
 await raw.exec(await readFile(new URL('../supabase/migrations/20261118180000_scout_shared_ingestion.sql',import.meta.url),'utf8'));
 const current=(await raw.query('select *,modified::text[] as modified from scout.records')).rows[0];
 assert.equal(current.id,old.id);assert.deepEqual(current.modified,old.modified);assert.deepEqual(current.sources,[{url:'https://example.org/old',role:'unclassified'}]);assert.equal(current.details,null);
 await raw.query('insert into scout.source_items(tracker_id,item_key,url) values($1,$2,$3)',[tracker.id,'entry',publication]);
 await raw.exec('set role authenticated');await assert.rejects(raw.query('select * from scout.source_items'),{code:'42501'});await raw.exec('reset role');
 await raw.query('update scout.trackers set url=$2 where id=$1',[tracker.id,'https://example.org/new']);
 assert.equal((await raw.query('select count(*)::int n from scout.source_items')).rows[0].n,0);assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,1);
});

test('RSS handles GUIDs, entities and Atom links, while webpage discovery keeps observed specific URLs',async t=>{
 const atom=rssItems({url:feedURL,media_type:'application/atom+xml',content:'<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>stable</id><link href="https://example.org/article"/><title>A &amp; B</title><summary>Useful</summary></entry></feed>'});
 assert.equal(atom[0].key,'stable');assert.equal(atom[0].content.content.title,'A & B');
 const dated=rssItems({url:feedURL,content:'<feed><entry><link href="https://example.org/dated"/><published>2026-10-17T03:59:59Z</published><updated>2026-11-17T12:00:00Z</updated></entry><entry><link href="https://example.org/unknown"/><updated>2026-11-17T12:00:00Z</updated></entry></feed>'});
 assert.deepEqual(dated.map(i=>i.published_on),['2026-10-16',null]);
 const {raw,db,tracker}=await setup(t);let discoveries=0,investigations=0;
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async()=>new Response('<main><a href="/articles/chm">CHM news</a></main>',{headers:{'content-type':'text/html'}}),modelFor:(item,options)=>async(_p,_input,schema)=>{
  if(schema.properties.items){discoveries++;return {items:[{url:publication,summary:'CHM news'},{url:'https://example.org/invented',summary:'Unobserved'}]};}
  investigations++;await options.functions[0].run({queries:['HSA'],urls:[]});return answer([create(finding)]);
 }});
 assert.equal(discoveries,1);assert.equal(investigations,2);assert.equal(result.created,1);
 assert.equal(result.state,'deferred');assert.ok(result.diagnostics.some(d=>d.excluded_items===1));
 const progress=(await raw.query('select discovery_checked_at,discovery_fingerprint from scout.trackers where id=$1',[tracker.id])).rows[0];
 assert.equal(progress.discovery_checked_at,null);assert.equal(progress.discovery_fingerprint,null);
});

test('UN linked document index updates three existing findings with PDF message links; repeating makes no finding writes',async t=>{
 const {raw,db,tracker}=await setup(t);
 const root='https://www.un.org/bbnjagreement/en',index=root+'/COP/documents/first-meeting';
 const documents=['20261102BBNJCOP1CHMStudyAdvanceUnedited.pdf','20261103BBNJCOP1AnnotatedAgendaModalitiesAdvanceUnedited.pdf','20261102BBNJCOP1SecArrangementsAdvanceUnedited.pdf']
  .map((file,i)=>({url:'https://www.un.org/bbnjagreement/sites/default/files/2026-11/'+file,description:['United Nations: CHM study','United Nations: COP1 agenda and modalities','United Nations: Secretariat arrangements'][i]}));
 await raw.query('update scout.trackers set url=$2 where id=$1',[tracker.id,root]);
 for(const doc of documents)await raw.query("insert into scout.records(description,type,score,sources) values($1,'announcement',85,$2::jsonb)",
  [doc.description,JSON.stringify([{url:index,role:'finding'},{url:doc.url,role:'finding'}])]);
 const ids=(await raw.query('select id from scout.records order by id')).rows.map(r=>r.id);
 let version=0,discoveries=0,investigations=0;
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async url=>new Response(url===root?`<main>Version ${version}<a href="${index}">COP1 documents</a></main>`:
  url===index?'<main>'+documents.map(doc=>`<a href="${doc.url}">${doc.description}</a>`).join('')+'</main>':'%PDF',
  {headers:{'content-type':documents.some(doc=>doc.url===url)?'application/pdf':'text/html'}}),modelFor:(item,options)=>async(_p,_input,schema)=>{
   if(schema.properties.items){
    discoveries++;const listing=await options.readUrl(index);
    assert.ok(documents.every(doc=>listing.content.includes(doc.url)));
    return {items:documents.map(doc=>({url:doc.url,summary:doc.description}))};
   }
   investigations++;assert.notEqual(item.url,index);await options.readUrl(index);
   const found=await options.functions[0].run({queries:[],urls:[item.url]});assert.equal(found.count,1);
   return answer([update(found.records[0],{...finding,description:found.records[0].description,type:'announcement',organizations:['United Nations'],supporting_urls:[index,item.url]})]);
  }});
 const first=await run();assert.equal(first.created,0);assert.equal(first.changed,3);assert.equal(first.processed,3);
 const records=(await raw.query('select * from scout.records order by id')).rows;
 assert.deepEqual(records.map(r=>r.id),ids);
 for(const record of records){
  const doc=documents.find(doc=>doc.description===record.description);
  assert.deepEqual(record.sources,[{url:index,role:'supporting'},{url:doc.url,role:'finding'}]);
 }
 const preview=await prepareMessages(db,{kind:'findings',ids});
 for(const [i,record] of preview.records.entries())assert.ok(preview.payloads[i].text.includes('<'+documents.find(doc=>doc.description===record.description).url+'|Read more>'));
 const firstCost={...db.metrics};version++;
 const second=await run();assert.equal(second.created,0);assert.equal(second.changed,0);assert.equal(second.processed,0);
 assert.deepEqual((await raw.query('select * from scout.records order by id')).rows,records);
 assert.deepEqual([discoveries,investigations],[2,6]);
 assert.deepEqual((await raw.query('select url from scout.source_items order by url')).rows.map(r=>r.url),documents.map(doc=>doc.url).sort());
 t.diagnostic(JSON.stringify({mocked_model:true,first_sql_cost:firstCost,repeat_sql_cost:Object.fromEntries(Object.keys(firstCost).map(k=>[k,db.metrics[k]-firstCost[k]])),finding_writes_on_repeat:0}));
});

test('three unsuccessful attempts pause until the next New York day, explicit retry recovers, and retirement prevents collection',async t=>{
 const {raw,db,tracker}=await setup(t);let calls=0,broken=true;
 const options={sourceFetch:async()=>rss(),modelFor:model(async()=>{calls++;if(broken)throw Object.assign(new Error('provider_unavailable'),{reason:'provider_unavailable'});return answer([]);})};
 for(let i=1;i<=3;i++)assert.equal((await intake(db,options)).state,'deferred');
 assert.equal(calls,3);assert.equal((await intake(db,options)).state,'idle');
 const pending=(await raw.query('select * from scout.source_items where tracker_id=$1',[tracker.id])).rows;
 await raw.query("update scout.trackers set last_checked_at=((clock_timestamp() at time zone 'America/New_York')::date-1)::timestamp at time zone 'America/New_York' where id=$1",[tracker.id]);
 for(let i=1;i<=3;i++){
  assert.equal((await intake(db,options)).state,'deferred');
  assert.equal((await raw.query('select failure_count from scout.trackers where id=$1',[tracker.id])).rows[0].failure_count,i);
 }
 assert.equal(calls,6);assert.equal((await intake(db,options)).state,'idle');
 assert.deepEqual((await raw.query('select * from scout.source_items where tracker_id=$1',[tracker.id])).rows,pending);
 broken=false;assert.equal((await intake(db,{...options,trackerId:tracker.id})).processed,1);
 assert.equal((await raw.query('select failure_count from scout.trackers where id=$1',[tracker.id])).rows[0].failure_count,0);
 await raw.query("update scout.trackers set retire_on=(clock_timestamp() at time zone 'America/New_York')::date where id=$1",[tracker.id]);
 assert.equal((await intake(db,{...options,trackerId:tracker.id})).state,'idle');
});

test('tied native posts see proposed facts before commit and retain both specific post URLs',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-17T12:00:00Z')});
 const {raw,db,tracker}=await setup(t);
 const feed='https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=example.test';
 await raw.query('update scout.trackers set url=$2 where id=$1',[tracker.id,feed]);
 const post=key=>({post:{uri:'at://did:plc:example/app.bsky.feed.post/'+key,indexedAt:'2026-11-17T12:00:00Z',record:{text:key,createdAt:'2026-11-17T12:00:00Z'}}});
 let calls=0;const pdf='https://example.org/programme.pdf';
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async url=>url===pdf?new Response(null,{headers:{'content-type':'application/pdf'}}):Response.json({feed:[post('a'),post('b')]}),modelFor:model(async({search,input,model,readUrl})=>{
  const found=await search({queries:['HSA'],urls:[]});calls++;
  if(input.content.post.record.text==='a')await readUrl(pdf);
  if(model==='gpt-6.1-terra'){
   assert.ok(input.evidence.some(s=>s.url.endsWith('/post/a')&&s.content.post.record.text==='a'));
   assert.equal(input.evidence.find(s=>s.url===pdf).media_type,'application/pdf');
   assert.equal(input.suggested_updates[0].id,found.records[0].id);
   assert.equal(input.suggested_updates[0].current_record.details,'Fact A.');
   assert.equal(input.suggested_updates[0].fields.details,'Fact A. Fact B.');
   assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,0);
  }
  return answer([found.count?update(found.records[0],{...finding,details:found.records[0].details+' Fact B.'}):create({...finding,score:0,details:'Fact A.'})]);
 })});
 assert.equal(calls,3);assert.equal(result.created,1);assert.equal(result.changed,1);assert.equal(result.processed,2);
 const records=(await raw.query('select * from scout.records')).rows;assert.equal(records.length,1);assert.equal(records[0].details,'Fact A. Fact B.');
 assert.deepEqual(records[0].sources.map(s=>s.url).sort(),['https://bsky.app/profile/did:plc:example/post/a','https://bsky.app/profile/did:plc:example/post/b']);
});

test('Bluesky parent announcements keep their own URLs when the following replies are consumed',async t=>{
 const {raw,db,tracker}=await setup(t),did='did:plc:sy46sp7hq6g5rtgagijggqeg';
 await raw.query('update scout.trackers set url=$2 where id=$1',[tracker.id,'https://bsky.app/profile/'+did]);
 const cases=[
  {key:'3myuxaiw4i22l',phrase:'NBSAP Accelerator Action Account',organization:'UNDP',description:'UNDP announces the NBSAP Accelerator Action Account and IKI-UNDP Nature Pledge Flagship Fund.'},
  {key:'3myxd26zhn22p',phrase:'16 landscapes in 15 countries',organization:'Earth Negotiations Bulletin',description:'Earth Negotiations Bulletin reports that LLF supports 16 landscapes in 15 countries and has disbursed over USD 60 million.'}
 ];
 const posts=[
  [cases[0].key,cases[0].description],['3myuxdj4p4s2l','BIOFIN discusses the Yerevan Biodiversity Finance Challenge.'],
  [cases[1].key,cases[1].description],['3myxd64ej5k2p','Barry Gold discusses a less fragmented conservation finance landscape.']
 ].map(([key,text],i)=>{const at=new Date(Date.now()-60000+i*1000).toISOString();return {post:{uri:'at://'+did+'/app.bsky.feed.post/'+key,indexedAt:at,record:{text,createdAt:at}}};});
 posts[1].reply={parent:posts[0].post,root:posts[0].post};posts[3].reply={parent:posts[2].post,root:posts[2].post};
 let calls=0;
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async()=>Response.json({feed:posts}),modelFor:model(async({input,search})=>{
  calls++;const decisions=[];
  // Reproduce the observed model behavior: use any announcement supplied in context.
  for(const source of cases.filter(c=>JSON.stringify(input.content).includes(c.phrase))){
   const found=await search({queries:[source.organization],urls:[]});
   const fields={...finding,description:source.description,type:'announcement',organizations:[source.organization],date:null,details:null};
   decisions.push(found.count?update(found.records[0],fields):create(fields));
  }
  return answer(decisions);
 })});
 const first=await run();assert.equal(first.created,2);assert.equal(first.changed,0);assert.equal(first.processed,4);assert.equal(calls,6);
 const records=(await raw.query('select * from scout.records order by id')).rows;
 for(const source of cases)assert.deepEqual(records.find(r=>r.description===source.description).sources,[{url:'https://bsky.app/profile/'+did+'/post/'+source.key,role:'finding'}]);
 const preview=await prepareMessages(db,{kind:'findings',ids:records.map(r=>r.id)});
 assert.equal(preview.payloads.length,2);
 for(const source of cases)assert.ok(preview.payloads.some(p=>p.text.includes('<https://bsky.app/profile/'+did+'/post/'+source.key+'|Read more>')));
 const cost={...db.metrics};const repeat=await run();assert.equal(repeat.processed,0);assert.equal(calls,6);
 assert.deepEqual((await raw.query('select * from scout.records order by id')).rows,records);
 t.diagnostic(JSON.stringify({mocked_model:true,sql_cost:cost,repeat_model_calls:0}));
});

test('expired original posts, including recent reposts, make zero model calls and no per-post SQL writes',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-17T12:00:00Z')});
 const {raw,db,tracker}=await setup(t),feed='https://bsky.app/profile/example.test';
 await raw.query('update scout.trackers set url=$2 where id=$1',[tracker.id,feed]);
 const costs=[];
 for(const count of [1,40]){
  // Re-run from a stale checkpoint fixture so the shared ingestion gate sees each recent repost.
  await raw.query("update scout.trackers set last_successful_check='2024-01-01' where id=$1",[tracker.id]);
  const expired=Array.from({length:count},(_,i)=>({post:{uri:'at://did:plc:example/app.bsky.feed.post/old'+i,indexedAt:'2026-10-17T03:59:59.999Z',record:{text:'Expired original',createdAt:'2026-10-17T03:59:59.999Z'}},
   reason:{$type:'app.bsky.feed.defs#reasonRepost',indexedAt:'2026-11-17T10:00:00Z'}}));
  const before={...db.metrics};
  const result=await intake(db,{trackerId:tracker.id,sourceFetch:async()=>Response.json({feed:expired}),modelFor:()=>assert.fail('Expired originals must never reach a model')});
  assert.equal(result.state,'no_findings');assert.equal(result.processed,0);
  const cost={statements:db.metrics.statements-before.statements,mutations:db.metrics.mutations-before.mutations};costs.push(cost);
  assert.equal(cost.mutations,2);
  const state=(await raw.query('select last_successful_check,last_checked_at from scout.trackers where id=$1',[tracker.id])).rows[0];
  assert.deepEqual(state.last_successful_check,state.last_checked_at);
 }
 assert.deepEqual(costs[0],costs[1]);
 assert.equal((await raw.query('select count(*)::int n from scout.source_items')).rows[0].n,0);
 assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,0);
 t.diagnostic(JSON.stringify({mocked_feed:true,real_local_sql:true,expired_posts:[1,40],sql_cost_per_check:costs[0],model_calls:0,retained_post_rows:0}));
 await raw.query('update scout.trackers set last_successful_check=null where id=$1',[tracker.id]);
 const boundary={post:{uri:'at://did:plc:example/app.bsky.feed.post/boundary',indexedAt:'2026-10-17T04:00:00Z',record:{text:'Cutoff day',createdAt:'2026-10-17T04:00:00Z'}}};let calls=0;
 const included=await intake(db,{trackerId:tracker.id,sourceFetch:async()=>Response.json({feed:[boundary]}),modelFor:()=>async()=>{calls++;return answer([]);}});
 assert.equal(included.processed,1);assert.equal(calls,1);
});

test('Index discovery excludes expired publications before registration or article reads, retaining unknown and cutoff-day entries',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-17T12:00:00Z')});
 for(const kind of ['web','rss']){
  const {raw,db,tracker}=await setup(t),reads=[],investigated=[];
  const publications=[['old','2000-01-01'],['unknown',null],['invalid','2026-02-30'],['boundary','2026-10-17']];
  const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async url=>{
   reads.push(url);
   if(url===feedURL&&kind==='rss')return new Response('<rss version="2.0"><channel>'+publications.map(([key,date])=>`<item><guid>${key}</guid><link>${publication}/${key}</link><title>${key}</title>${date?`<pubDate>${date}</pubDate>`:''}</item>`).join('')+'</channel></rss>',{headers:{'content-type':'application/rss+xml'}});
   return new Response('<main>'+(url===feedURL?publications.map(([key])=>`<a href="${publication}/${key}">${key}</a>`).join(''):'Article')+'</main>',{headers:{'content-type':'text/html'}});
  },modelFor:()=>async(_p,input,schema)=>{
   assert.equal(input.current_date,'2026-11-17');assert.equal(input.oldest_date,'2026-10-17');
   if(schema.properties.items)return {items:publications.map(([key,published_on])=>({url:publication+'/'+key,summary:key,published_on}))};
   investigated.push(input.url);return answer([]);
  }});
  assert.equal((await run()).processed,3);
  const rows=(await raw.query('select url,published_on::text,pending from scout.source_items order by url')).rows;
  assert.deepEqual(rows,publications.filter(([key])=>key!=='old').map(([key,date])=>({url:publication+'/'+key,published_on:key==='invalid'?null:date,pending:false})).sort((a,b)=>a.url.localeCompare(b.url)));
  assert.equal(reads.includes(publication+'/old'),false);assert.equal(investigated.length,3);
  assert.equal((await run()).processed,0);assert.equal(investigated.length,3);
 }
});

test('expired pending Index receipts complete without article reads and preserve previously committed HTTP metadata',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-17T12:00:00Z')});
 const {raw,db,tracker}=await setup(t);
 await raw.query(`insert into scout.source_items(tracker_id,item_key,url,published_on,last_error,request_url,request_checked_at,request_fingerprint)
  values($1,'old',$2,'2026-10-16','runtime_bound',$2,'2026-10-01',repeat('a',64))`,[tracker.id,publication]);
 const before=(await raw.query('select request_url,request_checked_at,request_fingerprint from scout.source_items')).rows[0];
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async url=>{assert.equal(url,feedURL);return rss([]);},modelFor:()=>assert.fail('Expired pending must not invoke models')});
 assert.equal(result.processed,1);assert.equal(result.saved,0);
 const row=(await raw.query('select * from scout.source_items')).rows[0];
 assert.equal(row.pending,false);assert.ok(row.consumed_at);assert.equal(row.last_error,null);
 for(const key of Object.keys(before))assert.deepEqual(row[key],before[key]);
 assert.ok(result.diagnostics.some(d=>d.reason==='source_expired'));
 t.diagnostic(JSON.stringify({mocked_source:true,real_local_sql:true,cost:db.metrics,article_reads:0,model_calls:0}));
});

test('rediscovered publication dates close matching pending URLs without transferring dates across changed feed URLs',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-17T12:00:00Z')});
 for(const changedURL of [false,true]){
  const {raw,db,tracker}=await setup(t);let articleReads=0,calls=0;
  await raw.query("insert into scout.source_items(tracker_id,item_key,url,last_error) values($1,'stable',$2,'runtime_bound')",[tracker.id,publication]);
  const result=await intake(db,{trackerId:tracker.id,sourceFetch:async url=>{
   if(url===feedURL)return new Response(`<rss><channel><item><guid>stable</guid><link>${publication}${changedURL?'?changed=1':''}</link><pubDate>2000-01-01</pubDate></item></channel></rss>`,{headers:{'content-type':'application/rss+xml'}});
   assert.equal(url,publication);articleReads++;return new Response('Original URL, unknown publication date',{headers:{'content-type':'text/plain'}});
  },modelFor:()=>async()=>{calls++;return answer([]);}});
  assert.equal(result.processed,1);assert.equal(articleReads,changedURL?1:0);assert.equal(calls,changedURL?1:0);
  assert.deepEqual((await raw.query('select url,published_on::text,pending from scout.source_items')).rows,[{url:publication,published_on:changedURL?null:'2000-01-01',pending:false}]);
 }
});

test('publication dates established during either Index model pass block all findings, including future events and retained zero scores',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-17T12:00:00Z')});
 for(const oldPass of ['gpt-6-luna','gpt-6.1-terra']){
  const {raw,db,tracker}=await setup(t),models=[];
  const result=await intake(db,{trackerId:tracker.id,sourceFetch:async url=>url===feedURL?rss():new Response('<main>Future webinar; original publication January 2000.</main>',{headers:{'content-type':'text/html'}}),
   modelFor:(_item,options)=>async()=>{
    models.push(options.model);await options.functions[0].run({queries:['HSA'],urls:[]});
    return {...answer([create(finding),create({...finding,description:'Zero-score stale source',score:0})]),published_on:options.model===oldPass?'2000-01-01':null};
   }});
  assert.equal(result.state,'no_findings');assert.equal(result.processed,1);
  assert.deepEqual(models,oldPass==='gpt-6-luna'?['gpt-6-luna']:['gpt-6-luna','gpt-6.1-terra']);
  assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,0);
  assert.deepEqual((await raw.query('select pending,published_on::text from scout.source_items')).rows,[{pending:false,published_on:'2000-01-01'}]);
 }
});

test('unknown Index publication dates remain eligible and finding dates retain event meaning; Page checks are not publication gated',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-17T12:00:00Z')});
 for(const collector of ['web_index','web_page']){
  const {raw,db,tracker}=await setup(t);let calls=0;
  await raw.query('update scout.trackers set collector=$2 where id=$1',[tracker.id,collector]);
  const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async url=>collector==='web_index'&&url===feedURL?rss():new Response('<main>Future webinar</main>',{headers:{'content-type':'text/html'}}),
   modelFor:(_item,options)=>async()=>{
    calls++;await options.functions[0].run({queries:['HSA'],urls:[]});
    return {...answer([create(finding)]),published_on:collector==='web_page'?'2000-01-01':null};
   }});
  assert.equal((await run()).created,1);assert.equal(calls,2);
  assert.equal((await raw.query('select date from scout.records')).rows[0].date,'2099-12-10');
  assert.equal((await run()).processed,0);assert.equal(calls,2);
 }
});

test('pending articles use their own HTTP freshness and failed-only work refreshes the index',async t=>{
 const {raw,db,tracker}=await setup(t);let indexUnchanged=false,articleUnchanged=false,broken=false,indexReads=0,articleReads=0,discoveries=0,investigations=0;
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async(url,options)=>{
  const index=url===feedURL;if(index)indexReads++;else articleReads++;
  const unchanged=index?indexUnchanged:articleUnchanged;
  if(unchanged){assert.ok(options.headers?.['If-Modified-Since']);return new Response(null,{status:304});}
  return new Response(index?`<main><a href="/articles/chm">CHM news ${indexReads}</a></main>`:`<main>Technical CHM webinar ${articleReads}</main>`,{headers:{'content-type':'text/html'}});
 },modelFor:(_item,options)=>async(_p,_input,schema)=>{
  if(schema.properties.items){discoveries++;return {items:[{url:publication,summary:'CHM news'}]};}
  investigations++;if(broken)throw Object.assign(new Error('output_incomplete'),{reason:'output_incomplete'});
  return answer([]);
 }});
 assert.equal((await run()).processed,1);assert.deepEqual([discoveries,investigations,indexReads,articleReads],[1,1,1,1]);
 indexUnchanged=true;assert.equal((await run()).processed,0);assert.deepEqual([discoveries,investigations,indexReads,articleReads],[1,1,2,1]);
 await raw.query('update scout.source_items set pending=true where tracker_id=$1',[tracker.id]);
 articleUnchanged=true;assert.equal((await run()).processed,1);assert.deepEqual([discoveries,investigations,indexReads,articleReads],[1,1,2,2]);
 await raw.query('update scout.source_items set pending=true where tracker_id=$1',[tracker.id]);
 articleUnchanged=false;broken=true;assert.equal((await run()).state,'deferred');
 assert.equal((await raw.query('select pending from scout.source_items')).rows[0].pending,true);
 broken=false;assert.equal((await run()).processed,1);assert.deepEqual([discoveries,investigations,indexReads,articleReads],[1,3,3,4]);
});

test('Page fingerprints skip unchanged prepared content and advance only after successful processing',async t=>{
 const {raw,db,tracker}=await setup(t);let articleVersion=0,noise=0,failure=null,investigations=0,reads=0;
 await raw.query("update scout.trackers set url=$2,collector='web_page' where id=$1",[tracker.id,publication]);
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async()=>{
  reads++;
  return new Response(`<nav>${noise}</nav><script>noise(${noise})</script><main>Technical CHM webinar ${articleVersion}</main>`,{headers:{'content-type':'text/html'}});
 },modelFor:(_item,options)=>async()=>{
  investigations++;
  if(failure==='model')throw Object.assign(new Error('provider_unavailable'),{reason:'provider_unavailable'});
  if(failure==='save'){await options.functions[0].run({queries:['HSA'],urls:[]});return answer([create({...finding,description:'Reject'})]);}
  return answer([]);
 }});
 assert.equal((await run()).processed,1);
 const initial=(await raw.query('select request_fingerprint from scout.source_items')).rows[0].request_fingerprint;
 assert.match(initial,/^[a-f0-9]{64}$/);
 const before={...db.metrics};noise++;assert.equal((await run()).processed,0);
 assert.equal(investigations,1);
 t.diagnostic(JSON.stringify({unchanged_page_sql:Object.fromEntries(Object.keys(before).map(k=>[k,db.metrics[k]-before[k]]))}));
 articleVersion++;assert.equal((await run()).processed,1);assert.equal(investigations,2);
 const beforeFailure=(await raw.query('select request_fingerprint from scout.source_items')).rows[0].request_fingerprint;
 articleVersion++;failure='model';assert.equal((await run()).state,'deferred');
 let item=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(item.pending,true);assert.equal(item.request_fingerprint,beforeFailure);
 const attemptedReads=reads;failure=null;assert.equal((await run()).processed,1);assert.equal(reads,attemptedReads+1);
 item=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(item.pending,false);assert.notEqual(item.request_fingerprint,initial);
 const committed=item.request_fingerprint;
 await raw.exec("alter table scout.records add constraint reject_fingerprint_fixture check(description<>'Reject')");
 articleVersion++;failure='save';assert.equal((await run()).state,'deferred');
 item=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(item.pending,true);assert.equal(item.request_fingerprint,committed);
 failure=null;assert.equal((await run()).processed,1);
 item=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(item.pending,false);assert.notEqual(item.request_fingerprint,committed);
 const bytes=(await raw.query('select pg_column_size(discovery_fingerprint) n from scout.trackers where id=$1',[tracker.id])).rows[0].n;
 assert.equal(bytes,65);t.diagnostic(JSON.stringify({fingerprint_column_bytes:bytes,findings:(await raw.query('select count(*)::int n from scout.records')).rows[0].n}));
 await raw.exec('set role authenticated');await assert.rejects(raw.query('select discovery_fingerprint from scout.trackers'),{code:'42501'});await raw.exec('reset role');
 await raw.query('update scout.trackers set url=$2 where id=$1',[tracker.id,'https://example.org/new']);
 assert.equal((await raw.query('select discovery_fingerprint from scout.trackers')).rows[0].discovery_fingerprint,null);
 assert.equal((await raw.query('select count(*)::int n from scout.source_items')).rows[0].n,0);
});

test('an empty duplicate search permits a new finding and commits progress',async t=>{
 const {raw,db,tracker}=await setup(t);
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async()=>rss(),modelFor:model(async({search})=>{
  await search({queries:['HSA unusual title phrase'],urls:[]});return answer([create(finding)]);
 })});
 assert.equal(result.state,'saved');assert.equal(result.created,1);assert.equal(result.processed,1);
 assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,1);
 assert.equal((await raw.query('select pending from scout.source_items')).rows[0].pending,false);
});

test('an item URL changed during investigation cannot be consumed or receive the old attempt error',async t=>{
 for(const fails of [false,true])await t.test(fails?'failed investigation':'completed investigation',async t=>{
  const {raw,db,tracker}=await setup(t),replacement=publication+'-replacement';
  await raw.query("insert into scout.source_items(tracker_id,item_key,url,request_url,request_fingerprint) values($1,'item',$2,$2,'prior')",[tracker.id,publication]);
  const result=await intake(db,{trackerId:tracker.id,sourceFetch:async()=>new Response('Current article',{headers:{'content-type':'text/plain'}}),modelFor:model(async()=>{
   await raw.query("update scout.source_items set url=$2,last_error='replacement_pending' where tracker_id=$1",[tracker.id,replacement]);
   if(fails)throw Object.assign(new Error('Unreadable'),{reason:'model_unreadable'});
   return answer([]);
  })});
  assert.equal(result.state,'deferred');assert.equal(result.reason,'stale_record');
  const item=(await raw.query('select * from scout.source_items')).rows[0];
  assert.equal(item.url,replacement);assert.equal(item.pending,true);assert.equal(item.consumed_at,null);assert.equal(item.last_error,'replacement_pending');
  assert.equal(item.request_url,publication);assert.equal(item.request_fingerprint,'prior');
 });
});

test('reviewed extraction commits a resource hash without an HTTP timestamp and identical material skips investigation',async t=>{
 const {raw,db,tracker}=await setup(t);let blocked=false,version=0,failure=null,calls=0,extractions=0;
 await raw.query("update scout.trackers set url=$2,collector='web_page' where id=$1",[tracker.id,publication]);
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async url=>{
  if(url.startsWith('https://r.jina.ai/')){extractions++;return Response.json({code:200,data:{httpStatus:200,content:'# Reviewed article '+version}});}
  assert.equal(url,publication);
  return blocked?new Response(null,{status:403,headers:{'cf-mitigated':'challenge'}}):new Response('Direct article',{headers:{'content-type':'text/plain'}});
 },modelFor:model(async({search})=>{
  calls++;if(failure==='model')throw Object.assign(new Error('Unreadable'),{reason:'model_unreadable'});
  if(failure==='save'){await search({queries:['Reject'],urls:[]});return answer([create({...finding,description:'Reject',score:0})]);}
  return answer([]);
 })});
 assert.equal((await run()).processed,1);
 const direct=(await raw.query('select * from scout.source_items')).rows[0];assert.ok(direct.request_checked_at);
 blocked=true;assert.equal((await run()).processed,1);
 let item=(await raw.query('select * from scout.source_items')).rows[0];
 assert.equal(item.request_url,publication);assert.equal(item.request_checked_at,null);assert.notEqual(item.request_fingerprint,direct.request_fingerprint);
 const reviewed=item.request_fingerprint;assert.match(reviewed,/^[a-f0-9]{64}$/);
 const completedCalls=calls;assert.equal((await run()).processed,0);assert.equal(calls,completedCalls);
 await raw.query('update scout.source_items set pending=true where tracker_id=$1',[tracker.id]);
 assert.equal((await run()).processed,1);assert.equal(calls,completedCalls);
 version++;failure='model';assert.equal((await run()).state,'deferred');
 item=(await raw.query('select * from scout.source_items')).rows[0];
 assert.equal(item.pending,true);assert.equal(item.last_error,'model_unreadable');assert.equal(item.request_fingerprint,reviewed);assert.equal(item.request_checked_at,null);
 failure=null;assert.equal((await run()).processed,1);
 const committed=(await raw.query('select * from scout.source_items')).rows[0];assert.notEqual(committed.request_fingerprint,reviewed);
 await raw.exec("alter table scout.records add constraint reject_extraction_fixture check(description<>'Reject')");
 version++;failure='save';assert.equal((await run()).state,'deferred');
 item=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(item.pending,true);assert.equal(item.request_fingerprint,committed.request_fingerprint);
 assert.equal(item.request_url,committed.request_url);assert.equal(item.request_checked_at,null);
 failure=null;assert.equal((await run()).processed,1);assert.ok(extractions>0);
 assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,0);
});

test('inconclusive article freshness still investigates available feed material without acknowledging the failed read',async t=>{
 const {raw,db,tracker}=await setup(t);let calls=0;
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async url=>{if(url===feedURL)return rss();throw new Error('Unavailable');},modelFor:model(async({item,input})=>{
  calls++;assert.equal(item.url,publication);assert.equal(input.content.content.title,'CHM webinar');return answer([]);
 })});
 assert.equal(calls,1);assert.equal(result.processed,1);assert.equal(result.state,'no_findings');
 const item=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(item.pending,false);assert.equal(item.request_checked_at,null);assert.equal(item.last_error,'source_unavailable');assert.equal(result.skipped,0);
 assert.ok(result.diagnostics.some(d=>d.url===publication&&d.stage==='fetch'&&d.http_status===null&&d.error_message==='Unavailable'));
 await raw.query('update scout.source_items set request_url=$2,request_checked_at=$3,request_fingerprint=$4 where tracker_id=$1',
  [tracker.id,publication,'2026-12-01T12:00:00Z','prior']);
 const committed=(await raw.query('select * from scout.source_items')).rows[0],changedURL=publication+'?updated';
 const warned=await intake(db,{trackerId:tracker.id,sourceFetch:async url=>{if(url===feedURL)return rss([['a',changedURL,'Updated title']]);throw new Error('Unavailable');},modelFor:model(async({item})=>{assert.equal(item.url,changedURL);return answer([]);})});
 assert.equal(warned.processed,1);
 const retained=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(retained.pending,false);assert.equal(retained.last_error,'source_unavailable');
 for(const field of ['request_url','request_checked_at','request_fingerprint'])assert.deepEqual(retained[field],committed[field]);
});

test('CBD discovery and item investigation reuse the API response while retaining the public finding URL',async t=>{
 const {raw,db,tracker}=await setup(t),publicURL='https://www.cbd.int/conferences/2026/parallel-meetings/ocean';let reads=0;
 await raw.query("update scout.trackers set url=$2,collector='web_page' where id=$1",[tracker.id,publicURL]);
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async url=>{reads++;assert.equal(new URL(url).pathname,'/api/v2017/articles');return Response.json([{title:{en:'CHM webinar'},content:{en:'<p>Technical information-sharing webinar</p>'}}]);},modelFor:(_item,options)=>async(_p,input,schema)=>{
  if(schema.properties.items)return {items:[{url:publicURL,summary:'CHM webinar'}]};
  assert.equal(input.content.content[0].title,'CHM webinar');assert.match(input.content.content[0].content,/Technical information-sharing/);
  await options.functions[0].run({queries:['HSA'],urls:[]});return answer([create(finding)]);
 }});
 assert.equal(reads,1);assert.equal(result.created,1);assert.deepEqual((await raw.query('select sources from scout.records')).rows[0].sources,[{url:publicURL,role:'finding'}]);
});
