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
import {discoverSearch} from '../reader/sources/search.js';
import {webItems} from '../reader/sources/web.js';

beforeEach(t=>t.mock.method(dns,'lookup',async()=>[{address:'93.184.216.34',family:4}]));
const publication='https://example.org/articles/chm',feedURL='https://example.org/feed/';
const finding={description:'HSA: Clearing-House Mechanism technical webinar',details:'A technical demonstration of information-sharing tools.',type:'event',score:85,organizations:['HSA'],date:'2099-12-10',starttime:null,timezone:null,enddate:null,endtime:null,supporting_urls:[]};
const create=fields=>({action:'create',id:null,fields,reason:null});
const update=(r,fields)=>({action:'update',id:r.id,fields,reason:null});
const answer=decisions=>({status:'complete',published_on:null,decisions});
const response=output=>Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(output)}]}]});
const rss=(entries=[['a',publication,'CHM webinar']])=>new Response('<rss version="2.0"><channel>'+entries.map(([id,url,title])=>`<item><guid>${id}</guid><link>${url}</link><title>${title}</title><description>Summary ${title}</description></item>`).join('')+'</channel></rss>',{headers:{'content-type':'application/rss+xml'}});
async function setup(t){
 const raw=new PGlite();t.after(()=>raw.close());
 await raw.exec(`create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create schema vault;create table vault.secrets(name text,secret text);create table auth.users(id uuid primary key,raw_app_meta_data jsonb default '{}');create table auth.identities(user_id uuid,provider text,identity_data jsonb);create function auth.uid() returns uuid language sql as $$select null::uuid$$;`);
 for(const name of (await readdir(new URL('../supabase/migrations/',import.meta.url))).sort()){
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
    assert.match(input.content.content,/Workshop revision/);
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
    return answer([update(found.records.find(r=>r.id===target.id),{...finding,description:'HSA: corrected workshop',source_name:'  HSA  ',score:version===0?0:null,supporting_urls:[page,pdf,image,reference]})]);
   }});
 };
 const first=await run();assert.equal(first.created,2);assert.equal(first.changed,1);
 let records=(await raw.query('select * from scout.records')).rows;assert.equal(records.length,3);
 const final=records.find(r=>r.id===target.id);assert.equal(final.description,'HSA: corrected workshop');assert.equal(final.score,0);assert.equal(final.sources[0].name,'HSA');
 assert.deepEqual(final.sources.map(s=>s.url),[feedURL,page,pdf,image]);
 version++;assert.equal((await run()).changed,1);
 records=(await raw.query('select * from scout.records order by id')).rows;assert.equal(records.find(r=>r.id===target.id).score,null);
 version++;assert.equal((await run()).changed,0);assert.deepEqual((await raw.query('select * from scout.records order by id')).rows,records);
 assert.deepEqual(models,['gpt-6-luna','gpt-6.1-terra','gpt-6-luna','gpt-6.1-terra','gpt-6-luna','gpt-6.1-terra']);
});

test('Terra receives provisional Luna updates for web and native sources and can accept or reject them',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-17T12:00:00Z')});
 for(const [native,accept] of [[false,true],[true,false]])await t.test(`${native?'native':'web'} ${accept?'accept':'reject'}`,async t=>{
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

test('RSS indexes process unattempted items and discover new entries before retrying known failures',async t=>{
 const {raw,db,tracker}=await setup(t),failed=publication+'-a',ready=publication+'-b',added=publication+'-c';
 await raw.query("insert into scout.source_items(tracker_id,item_key,url,last_error) values($1,$2,$2,'terra_failed'),($1,$3,$3,null)",[tracker.id,failed,ready]);
 const seen=[],reads=[],costs=[];let indexReads=0,discoveries=0,recovered=false;
 const run=async()=>{
  const before={...db.metrics};
  const result=await intake(db,{trackerId:tracker.id,serviceKeys:{tavily:'fixture'},sourceFetch:async url=>{
   if(url===feedURL){
    indexReads++;
    return rss([ready,added].map(url=>[url,url,'CHM webinar']));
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
 assert.equal((await run()).reason,'terra_failed');assert.equal(indexReads,2);assert.equal(discoveries,0);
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

test('zero and unassessed sources save without a Terra pass',async t=>{
 const {raw,db,tracker}=await setup(t);const models=[];
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async()=>rss(),modelFor:(item,options)=>async()=>{
  models.push(options.model);await options.functions[0].run({queries:['HSA'],urls:[]});
  return answer([0,null].map(score=>create({...finding,description:'HSA: '+String(score),score})));
 }});
 assert.equal(result.created,2);assert.deepEqual(models,['gpt-6-luna']);
 assert.deepEqual((await raw.query('select score from scout.records order by score nulls last')).rows,[{score:0},{score:null}]);
});

test('Terra failures preserve web and native progress without saving provisional findings',async t=>{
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
  for(const reason of ['runtime_bound','native']){
   failure=reason;deadlines=[];const result=await run();
   assert.equal(result.reason,'terra_failed');assert.equal(result.state,'deferred');assert.equal(result.processed,0);
   assert.equal(result.diagnostics.at(-1).cause,reason==='native'?'url_retrieval_failed':reason);
   assert.ok(!JSON.stringify(result).includes('Private transport body'));
   assert.equal(deadlines[0],deadlines[1]);assert.equal(deadlines[0],Date.now()+120000);
   assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,0);
   assert.equal((await raw.query('select last_successful_check from scout.trackers')).rows[0].last_successful_check,null);
   if(!native){const pending=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(pending.pending,true);assert.equal(pending.last_error,'terra_failed');assert.equal(pending.request_fingerprint,null);assert.equal(pending.consumed_at,null);}
  }
  failure=null;const recovered=await run();assert.equal(recovered.processed,1);assert.equal(recovered.created,2);
  assert.equal((await raw.query('select failure_count from scout.trackers')).rows[0].failure_count,0);
  if(!native){const completed=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(completed.pending,false);assert.equal(completed.last_error,null);}
 }
});

test('discovery timestamps start with new receipts without inventing historical times or adding collection SQL',async t=>{
 const {raw,db,tracker}=await setup(t);
 await raw.exec('alter table scout.source_items drop column discovered_at');
 const run=url=>intake(db,{trackerId:tracker.id,sourceFetch:async source=>source===feedURL?rss([[url,url,'Publication']]):new Response('Publication',{headers:{'content-type':'text/plain'}}),modelFor:()=>async()=>answer([])});
 const before={...db.metrics};
 assert.equal((await run(publication+'-old')).processed,1);
 const baseline={statements:db.metrics.statements-before.statements,mutations:db.metrics.mutations-before.mutations};
 const legacy=(await raw.query('select * from scout.source_items')).rows[0];
 await raw.exec(await readFile(new URL('../supabase/migrations/20261206000000_scout_item_discovery.sql',import.meta.url),'utf8'));
 assert.deepEqual((await raw.query('select * from scout.source_items')).rows,[{...legacy,discovered_at:null}]);
 const start=(await raw.query('select clock_timestamp() as at')).rows[0].at,cost={...db.metrics};
 assert.equal((await run(publication+'-new')).processed,1);
 const added=(await raw.query('select * from scout.source_items where url=$1',[publication+'-new'])).rows[0];
 const end=(await raw.query('select clock_timestamp() as at')).rows[0].at;
 assert.ok(added.discovered_at>=start&&added.discovered_at<=end);
 assert.deepEqual({statements:db.metrics.statements-cost.statements,mutations:db.metrics.mutations-cost.mutations},baseline);
 assert.equal((await run(publication+'-new')).processed,0);
 assert.deepEqual((await raw.query('select * from scout.source_items where url=$1',[added.url])).rows,[added]);
 assert.equal((await raw.query('select discovered_at from scout.source_items where url=$1',[legacy.url])).rows[0].discovered_at,null);
 t.diagnostic(JSON.stringify({mocked_sources_and_model:true,real_local_sql:true,collection_sql:baseline,added_timestamp_bytes:8}));
});

test('changed indexes retain completed receipts across disappearance and retry only new pending work',async t=>{
 for(const kind of ['web','search'])await t.test(kind,async t=>{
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

test('search discovery fingerprints distinct URL membership and ignores ordering',async()=>{
 const tracker={search_query:'BBNJ Secretariat news',search_topic:'news',discovery_fingerprint:null};
 let listed=[publication,publication,publication+'-other'];
 const discover=()=>discoverSearch(tracker,{search:async(query,{topic})=>{
  assert.equal(query,tracker.search_query);assert.equal(topic,'news');return {urls:listed};
 }});
 const first=await discover();assert.equal(first.items.length,2);assert.equal(first.retainMissing,true);
 assert.equal(first.source.request_url,null);assert.equal(first.source.checked_at,null);assert.match(first.source.fingerprint,/^[a-f0-9]{64}$/);
 tracker.discovery_fingerprint=first.source.fingerprint;listed.reverse();
 const unchanged=await discover();assert.equal(unchanged.unchanged,true);assert.deepEqual(unchanged.items,[]);
 listed=[publication];const removed=await discover();assert.equal(removed.unchanged,false);
 tracker.discovery_fingerprint=removed.source.fingerprint;listed.push(publication+'-other');
 const reappeared=await discover();assert.equal(reappeared.unchanged,false);
 assert.deepEqual(reappeared.items.map(i=>i.url),[publication,publication+'-other']);
 assert.ok(reappeared.items.every(i=>!Object.hasOwn(i,'content')));
 listed=['javascript:alert(1)'];await assert.rejects(discover(),{reason:'source_invalid'});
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

test('an Index native-file singleton still checks its own resource without downloading a body',async t=>{
 const {raw,db,tracker}=await setup(t),url=publication+'.pdf';let reads=0,calls=0,unchanged=false,broken=true;
 await raw.query('update scout.trackers set url=$2 where id=$1',[tracker.id,url]);
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async(requested,options)=>{
  reads++;assert.equal(requested,url);
  if(unchanged){assert.ok(options.headers['If-Modified-Since']);return new Response(null,{status:304});}
  return new Response(null,{headers:{'content-type':'application/pdf'}});
 },modelFor:model(async({input})=>{calls++;assert.equal(input.content.media_type,'application/pdf');assert.equal(input.content.content,undefined);
  if(broken)throw Object.assign(new Error('Unreadable PDF'),{reason:'model_unreadable'});return answer([]);})});
 assert.equal((await run()).state,'deferred');
 const failed=(await raw.query('select * from scout.source_items')).rows[0];
 assert.equal(failed.pending,true);assert.equal(failed.consumed_at,null);assert.equal(failed.request_checked_at,null);
 broken=false;assert.equal((await run()).processed,1);assert.equal((await run()).processed,1);
 unchanged=true;assert.equal((await run()).processed,0);assert.equal(reads,4);assert.equal(calls,3);
 const item=(await raw.query('select * from scout.source_items')).rows[0];assert.equal(item.pending,false);assert.equal(item.request_fingerprint,null);assert.ok(item.request_checked_at);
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
 for(const schedule of [
  {date:'2100-01-08',starttime:'10:00',timezone:'UTC',enddate:'2100-01-09',endtime:'18:00'},
  {date:'2100-02',starttime:null,timezone:null,enddate:'2100-03',endtime:null}
 ]){
  Object.assign(namedFinding,schedule);version++;
  assert.equal((await run()).changed,1);
  const saved=(await raw.query('select * from scout.records where id=$1',[id])).rows[0];
  for(const key of Object.keys(schedule))if(schedule[key]!==null)assert.equal(saved[key],schedule[key]);
  if(schedule.date.length===7)assert.equal(saved.endtime,null);
  assert.deepEqual(saved.sources.map(s=>s.url),record.sources.map(s=>s.url));
  version++;assert.equal((await run()).changed,0);
  assert.deepEqual((await raw.query('select * from scout.records where id=$1',[id])).rows[0],saved);
 }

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

test('recoverable model and HTTP failures preserve pending progress while later items complete',async t=>{
 const {raw,db,tracker}=await setup(t);let broken=true;const seen=[];
 for(const key of ['a','b','c','d'])await raw.query(`insert into scout.source_items(tracker_id,item_key,url,request_url,request_checked_at,request_fingerprint)
  values($1,$2,$3,$3,'2026-10-01','prior')`,[tracker.id,key,publication+'-'+key]);
 const prior=(await raw.query("select request_url,request_checked_at,request_fingerprint from scout.source_items where item_key='c'")).rows[0];
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async url=>{
  if(url===feedURL)return rss([]);
  if(broken&&url.endsWith('-c'))throw new Error('Unavailable');
  return new Response('Article '+url,{headers:{'content-type':'text/plain'}});
 },modelFor:model(async({item})=>{
  seen.push(item.url);
  if(broken&&/-(a|b)$/.test(item.url))throw Object.assign(new Error('item failure'),{reason:item.url.endsWith('-a')?'model_unreadable':'output_incomplete'});
  return answer([]);
 })});
 const first=await run();assert.equal(first.state,'deferred');assert.equal(first.processed,1);assert.equal(first.skipped,3);
 assert.deepEqual(seen,[publication+'-a',publication+'-b',publication+'-d']);
 const rows=(await raw.query('select * from scout.source_items order by item_key')).rows;
 assert.deepEqual(rows.map(r=>r.last_error),['model_unreadable','output_incomplete','source_unavailable',null]);
 assert.deepEqual(rows.map(r=>r.pending),[true,true,true,false]);
 for(const row of rows.slice(0,3)){
  assert.equal(row.consumed_at,null);
  assert.equal(row.request_url,row.url);
  assert.deepEqual(row.request_checked_at,prior.request_checked_at);assert.equal(row.request_fingerprint,prior.request_fingerprint);
 }
 assert.equal((await raw.query('select last_successful_check from scout.trackers')).rows[0].last_successful_check,null);
 seen.length=0;assert.equal((await run()).processed,0);assert.deepEqual(seen,[publication+'-a',publication+'-b']);
 broken=false;assert.equal((await run()).processed,3);
 assert.ok((await raw.query('select * from scout.source_items')).rows.every(r=>!r.pending&&r.last_error===null&&r.request_fingerprint!=='prior'));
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
 await raw.query("update scout.trackers set last_successful_check=now(),discovery_fingerprint='prior',lease_id=gen_random_uuid(),lease_until=now()+interval '1 minute' where id=$1",[tracker.id]);
 await raw.query("update scout.trackers set collector='web_page' where id=$1",[tracker.id]);
 const changed=(await raw.query('select * from scout.trackers where id=$1',[tracker.id])).rows[0];
 assert.equal(changed.enabled,true);
 for(const key of ['last_successful_check','discovery_fingerprint','lease_id','lease_until'])assert.equal(changed[key],null);
 assert.deepEqual((await raw.query('select * from scout.source_items')).rows,[original]);
 await raw.query('update scout.trackers set url=$2 where id=$1',[tracker.id,'https://example.org/new']);
 assert.deepEqual((await raw.query('select * from scout.source_items')).rows,[original]);
 t.diagnostic(JSON.stringify({mocked_http_and_models:true,changed_indexes:3,ignored_item_reads:0,ignored_item_investigations:0,cost:db.metrics}));
});

test('read-only search crosses type/date and includes details; stale update or changed create searches roll back',async t=>{
 const {raw,db}=await setup(t);
 const id=(await raw.query("insert into scout.records(description,type,date,details,sources) values('Short label','announcement','2020','Specific technical tool version five','[]') returning id")).rows[0].id;
 const args={queries:['technical five'],urls:[]},lookup=await searchFindings(db,args);assert.equal(lookup.records[0].id,id);
 const item={url:publication};const investigation={decisions:[update(lookup.records[0],finding)],lookups:[{args,records:lookup.records}],invalid_fields:{}};
 await raw.query("update scout.records set modified=array_append(modified,clock_timestamp()) where id=$1",[id]);
 await assert.rejects(db.transaction(tx=>applyDecisions(tx,[{item,investigation}])),{reason:'stale_record'});
 const emptyArgs={queries:['brand new'],urls:[]},empty=await searchFindings(db,emptyArgs);
 await raw.query("insert into scout.records(description,sources) values('Brand new development','[]')");
 await assert.rejects(db.transaction(tx=>applyDecisions(tx,[{item,investigation:{decisions:[create(finding)],lookups:[{args:emptyArgs,records:empty.records}],invalid_fields:{}}}])),{reason:'stale_record'});
 assert.equal((await raw.query('select count(*)::int n from scout.records')).rows[0].n,2);
});

test('details preserve exact saved text without new facts, retain multibyte text, and missing dates retain saved scheduling facts',()=>{
 const old={...normalizeFinding({...finding,details:'Established facts.',date:'2099-12-10',starttime:'09:00',timezone:'UTC',enddate:'2099-12-12',endtime:'17:00'},publication)};
 const merged=mergeFinding(normalizeFinding({...finding,details:null,date:null,starttime:null,timezone:null,enddate:null,endtime:null},publication),old);
 assert.equal(merged.details,old.details);assert.equal(merged.date,'2099-12-10');assert.equal(merged.starttime,'09:00');assert.equal(merged.enddate,'2099-12-12');
 assert.equal(normalizeFinding({...finding,details:'海'.repeat(1366)},publication).details,'海'.repeat(1366));
 assert.equal(normalizeFinding({...finding,details:'x'.repeat(4096)},publication).details.length,4096);
 assert.equal(mergeFinding(normalizeFinding({...finding,details:'海'.repeat(1366)},publication),old).details,'海'.repeat(1366));
 const roles=mergeFinding(normalizeFinding({...finding,supporting_urls:[feedURL]},publication),{...old,sources:[{url:publication,role:'supporting'},{url:feedURL,role:'finding'}]});
 assert.deepEqual(roles.sources,[{url:publication,role:'finding'},{url:feedURL,role:'supporting'}]);
});

test('incoming scores replace saved scores, including zero and unassessed, independently of fact changes',()=>{
 const old=normalizeFinding({...finding,score:92},publication);
 assert.equal(mergeFinding(normalizeFinding({...finding,score:20},'https://example.org/another-source'),old).score,20);
 assert.equal(mergeFinding(normalizeFinding({...finding,score:20,details:'Corrected implementation facts.'},publication),old).score,20);
 assert.equal(mergeFinding(normalizeFinding({...finding,score:20},publication),{...old,score:0}).score,20);
 assert.equal(mergeFinding(normalizeFinding({...finding,score:20},publication),{...old,score:null}).score,20);
 for(const score of [0,null])assert.equal(mergeFinding(normalizeFinding({...finding,score},publication),old).score,score);
});

test('current text limits clip Unicode and make identical updates without finding writes',async t=>{
 const {raw,db}=await setup(t);
 for(const [description,details] of [['x'.repeat(281),null],['Short label','🐟'.repeat(4097)]])
  await assert.rejects(raw.query('insert into scout.records(description,details) values($1,$2)',[description,details]),{code:'23514'});
 const incoming={...finding,description:'🐟'.repeat(281),details:'🐟'.repeat(4097)},item={url:publication},args={queries:['HSA'],urls:[publication]};
 const first=await searchFindings(db,args);
 assert.equal((await db.transaction(tx=>applyDecisions(tx,[{item,investigation:{decisions:[create(incoming)],lookups:[{args,records:first.records}],invalid_fields:{}}}]))).created,1);
 const saved=(await searchFindings(db,args)).records[0];
 assert.equal(saved.description,'🐟'.repeat(280));assert.equal(saved.details,'🐟'.repeat(4096));
 const repeated=await db.transaction(tx=>applyDecisions(tx,[{item,investigation:{decisions:[update(saved,incoming)],lookups:[{args,records:[saved]}],invalid_fields:{}}}]));
 assert.equal(repeated.saved,1);assert.equal(repeated.changed,0);
 assert.deepEqual((await searchFindings(db,args)).records[0],saved);
});

test('RSS handles GUIDs, entities and Atom links, while webpage discovery keeps observed specific URLs',async t=>{
 const atom=rssItems({url:feedURL,media_type:'application/atom+xml',content:'<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>stable</id><link href="https://example.org/article"/><title>A &amp; B</title><summary>Useful</summary></entry></feed>'});
 assert.equal(atom[0].key,'stable');assert.equal(atom[0].content.content.title,'A & B');
 const dated=rssItems({url:feedURL,content:'<feed><entry><link href="https://example.org/dated"/><published>2026-10-17T03:59:59Z</published><updated>2026-11-17T12:00:00Z</updated></entry><entry><link href="https://example.org/unknown"/><updated>2026-11-17T12:00:00Z</updated></entry></feed>'});
 assert.deepEqual(dated.map(i=>i.published_on),['2026-10-16',null]);
 const {raw,db,tracker}=await setup(t);let discoveries=0,investigations=0;
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async()=>new Response('<main><a href="/articles/chm">CHM news</a></main>',{headers:{'content-type':'text/html'}}),modelFor:(item,options)=>async(_p,_input,schema)=>{
  if(schema.properties.items){discoveries++;return {items:[{url:feedURL,summary:'Index'},{url:publication,summary:'CHM news'},{url:'https://example.org/invented',summary:'Unobserved'}]};}
  investigations++;await options.functions[0].run({queries:['HSA'],urls:[]});return answer([create(finding)]);
 }});
 assert.equal(discoveries,1);assert.equal(investigations,2);assert.equal(result.created,1);
 assert.equal(result.state,'deferred');assert.ok(result.diagnostics.some(d=>d.excluded_items===1));
 const progress=(await raw.query('select discovery_checked_at,discovery_fingerprint from scout.trackers where id=$1',[tracker.id])).rows[0];
 assert.equal(progress.discovery_checked_at,null);assert.equal(progress.discovery_fingerprint,null);
});

test('linked-collection discovery retains observed PDF URLs and unknown publication dates',async()=>{
 const root='https://example.org/index',collection=root+'/documents';
 const urls=['20261102CHMStudy.pdf','20261103AnnotatedAgenda.pdf'].map(file=>root+'/'+file);
 const discovered=await webItems({url:root,media_type:'text/markdown',content:'[Documents]('+collection+')'},root,{
  currentDate:'2026-12-05',oldestDate:'2026-11-05',readUrl:async url=>{
   assert.equal(url,collection);return {url,content:urls.map(u=>'[Document]('+u+')').join('\n')};
  },modelFor:(_item,{readUrl})=>async(_prompt,input,schema)=>{
   assert.equal(input.current_date,'2026-12-05');assert.equal(input.oldest_date,'2026-11-05');assert.ok(schema.properties.items);
   await readUrl(collection);return {items:urls.map(url=>({url,summary:'Published document',published_on:null}))};
  }});
 assert.deepEqual(discovered.items.map(i=>({url:i.url,published_on:i.published_on})),urls.map(url=>({url,published_on:null})));
 assert.equal(discovered.excluded,0);
});

test('three unsuccessful attempts pause until the next New York day, explicit retry recovers, and retirement prevents collection',async t=>{
 const {raw,db,tracker}=await setup(t);let calls=0,broken=true;
 const options={sourceFetch:async()=>rss(),modelFor:model(async()=>{calls++;if(broken)throw Object.assign(new Error('provider_unavailable'),{reason:'provider_unavailable'});return answer([]);})};
 for(let i=1;i<=3;i++)assert.equal((await intake(db,options)).state,'deferred');
 assert.equal(calls,3);assert.equal((await intake(db,options)).state,'idle');
 const other=(await raw.query("insert into scout.trackers(name,url,collector,cadence,enabled) values('Healthy','https://example.org/healthy','web_page','1 day',true) returning id")).rows[0];
 assert.equal((await intake(db,{sourceFetch:async()=>new Response('Healthy source',{headers:{'content-type':'text/plain'}}),modelFor:()=>async()=>answer([])})).tracker_id,other.id);
 await raw.query('delete from scout.trackers where id=$1',[other.id]);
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
  },modelFor:(_item,options)=>async(_p,input,schema)=>{
   assert.equal(input.current_date,'2026-11-17');assert.equal(input.oldest_date,'2026-10-17');
   if(schema.properties.items)return {items:publications.map(([key,published_on])=>({url:publication+'/'+key,summary:key,published_on}))};
   if(options.model==='gpt-6-luna')investigated.push(input.url);
   if(input.url.endsWith('/unknown')){await options.functions[0].run({queries:['HSA'],urls:[]});return answer([create(finding)]);}
   return answer([]);
  }});
  assert.equal((await run()).processed,3);
  const rows=(await raw.query('select url,published_on::text,pending from scout.source_items order by url')).rows;
  assert.deepEqual(rows,publications.filter(([key])=>key!=='old').map(([key,date])=>({url:publication+'/'+key,published_on:key==='invalid'?null:date,pending:false})).sort((a,b)=>a.url.localeCompare(b.url)));
  assert.equal(reads.includes(publication+'/old'),false);assert.equal(investigated.length,3);
  assert.deepEqual((await raw.query('select date from scout.records')).rows,[{date:finding.date}]);
  assert.equal((await run()).processed,0);assert.equal(investigated.length,3);
 }
});

test('pending publication-age skips preserve URL identity and committed HTTP metadata',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-17T12:00:00Z')});
 const {raw,db,tracker}=await setup(t),reads=[];let calls=0;
 for(const [key,date] of [['known','2026-10-16'],['same',null],['changed',null]])await raw.query(`insert into scout.source_items
  (tracker_id,item_key,url,published_on,last_error,request_url,request_checked_at,request_fingerprint)
  values($1,$2,$3,$4,'runtime_bound',$3,'2026-10-01',repeat('a',64))`,[tracker.id,key,publication+'-'+key,date]);
 const prior=(await raw.query('select * from scout.source_items order by item_key')).rows;
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async url=>{
  reads.push(url);
  if(url===feedURL)return new Response('<rss><channel>'+['same','changed'].map(key=>`<item><guid>${key}</guid><link>${publication}-${key}${key==='changed'?'?new=1':''}</link><pubDate>2000-01-01</pubDate></item>`).join('')+'</channel></rss>',{headers:{'content-type':'application/rss+xml'}});
  assert.equal(url,publication+'-changed');return new Response('Original URL, unknown publication date',{headers:{'content-type':'text/plain'}});
 },modelFor:()=>async()=>{calls++;return answer([]);}});
 assert.equal(result.processed,3);assert.equal(result.saved,0);assert.equal(calls,1);
 assert.deepEqual(reads,[feedURL,publication+'-changed']);
 const rows=(await raw.query('select *,published_on::text as published_on from scout.source_items order by item_key')).rows;
 assert.deepEqual(rows.map(r=>r.published_on),[null,'2026-10-16','2000-01-01']);
 for(const row of rows){
  assert.equal(row.pending,false);assert.ok(row.consumed_at);assert.equal(row.last_error,null);
  assert.equal(row.url,prior.find(p=>p.item_key===row.item_key).url);
  if(row.item_key!=='changed')for(const key of ['request_url','request_checked_at','request_fingerprint'])assert.deepEqual(row[key],prior.find(p=>p.item_key===row.item_key)[key]);
 }
 assert.equal(result.diagnostics.filter(d=>d.reason==='source_expired').length,2);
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

test('Page checks retain live-page semantics regardless of original publication date',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-17T12:00:00Z')});
 const {raw,db,tracker}=await setup(t);let calls=0;
 await raw.query("update scout.trackers set collector='web_page' where id=$1",[tracker.id]);
 const run=()=>intake(db,{trackerId:tracker.id,sourceFetch:async url=>new Response('<main>Future webinar</main>',{headers:{'content-type':'text/html'}}),
  modelFor:(_item,options)=>async()=>{
   calls++;await options.functions[0].run({queries:['HSA'],urls:[]});
   return {...answer([create(finding)]),published_on:'2000-01-01'};
  }});
 assert.equal((await run()).created,1);assert.equal(calls,2);
 assert.equal((await raw.query('select date from scout.records')).rows[0].date,'2099-12-10');
 assert.equal((await run()).processed,0);assert.equal(calls,2);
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
  return answer([{action:'skip',id:null,fields:null,reason:'No supported development.'}]);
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
 const result=await intake(db,{trackerId:tracker.id,sourceFetch:async url=>{reads++;assert.equal(new URL(url).pathname,'/api/v2017/articles');
  assert.deepEqual(JSON.parse(new URL(url).searchParams.get('q')),{adminTags:{$all:['conferences','2026','parallel-meetings','ocean']}});return Response.json([{title:{en:'CHM webinar'},content:{en:'<p>Technical information-sharing webinar</p>'}}]);},modelFor:(_item,options)=>async(_p,input,schema)=>{
  if(schema.properties.items)return {items:[{url:publicURL,summary:'CHM webinar'}]};
  assert.equal(input.content.content[0].title,'CHM webinar');assert.match(input.content.content[0].content,/Technical information-sharing/);
  await options.functions[0].run({queries:['HSA'],urls:[]});return answer([create(finding)]);
 }});
 assert.equal(reads,1);assert.equal(result.created,1);assert.deepEqual((await raw.query('select sources from scout.records')).rows[0].sources,[{url:publicURL,role:'finding'}]);
});
