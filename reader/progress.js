import {isExpiredPublication} from '../shared/finding-dates.js';
const fail=reason=>Object.assign(new Error(reason),{reason});
export async function verifyLease(tx,tracker){
 if(!(await tx.query(`select id from scout.trackers where id=$1 and lease_id=$2 and url=$3 and lease_until>clock_timestamp() for update`,[tracker.id,tracker.lease_id,tracker.url])).rows.length)throw fail('stale_lease');
}
export async function pendingItems(db,tracker){
 return (await db.query('select *,published_on::text as published_on from scout.source_items where tracker_id=$1 and pending order by (last_error is not null),item_key',[tracker.id])).rows;
}
export async function registerItems(db,tracker,discovery,deadline){
 // Page trackers and native-file singletons have already checked the item itself.
 const sourceIsItem=tracker.collector==='web_page'||discovery.source.request_url!=null&&!Object.hasOwn(discovery.source,'content');
 const items=discovery.items.filter(item=>tracker.collector!=='web_index'||!isExpiredPublication(item.published_on,tracker.oldest_date));
 await db.transaction(async tx=>{
  await verifyLease(tx,tracker);
  if(items.length)await tx.query(`insert into scout.source_items(tracker_id,item_key,url,published_on)
   select $1,x.key,x.url,x.published_on from jsonb_to_recordset($2::jsonb) as x(key text,url text,published_on date)
   on conflict(tracker_id,item_key) do update set url=excluded.url,pending=true,
   published_on=case when scout.source_items.url is distinct from excluded.url then excluded.published_on else coalesce(excluded.published_on,scout.source_items.published_on) end,
   last_error=case when scout.source_items.url is distinct from excluded.url then null else scout.source_items.last_error end
   where not scout.source_items.ignored and (scout.source_items.url is distinct from excluded.url or $3::boolean and excluded.url=$4
    or scout.source_items.pending and excluded.published_on is not null and scout.source_items.published_on is distinct from excluded.published_on)`,
   [tracker.id,JSON.stringify(items.map(i=>({key:i.key,url:i.url,published_on:i.published_on??null}))),sourceIsItem,tracker.url]);
  if(!discovery.retainMissing&&!discovery.unchanged&&!discovery.excluded)await tx.query('delete from scout.source_items where tracker_id=$1 and not pending and not ignored and not(item_key=any($2::text[]))',[tracker.id,discovery.items.map(i=>i.key)]);
  if(!discovery.excluded)await tx.query('update scout.trackers set discovery_request_url=$2,discovery_checked_at=$3,discovery_fingerprint=$4 where id=$1',
   [tracker.id,discovery.source.request_url,discovery.source.checked_at,discovery.source.fingerprint??null]);
 },{deadline});
}
// Warnings can accompany success; failed investigations must remain pending.
export async function consumeItem(tx,tracker,row,resource,lastError=null){
 const result=await tx.query(`update scout.source_items set pending=false,consumed_at=clock_timestamp(),
  request_url=coalesce($4,request_url),request_checked_at=case when $4::text is null then request_checked_at else $5::timestamptz end,
  request_fingerprint=case when $4::text is null then request_fingerprint else $6 end,last_error=$7,published_on=coalesce($8::date,published_on)
  where tracker_id=$1 and item_key=$2 and url=$3 and pending returning item_key`,
  [tracker.id,row.item_key,row.url,resource?.request_url??null,resource?.checked_at??null,resource?.fingerprint??null,lastError,row.published_on??null]);
 if(!result.rows.length)throw fail('stale_record');
}
export async function completeSource(db,tracker,through,deadline){
 await db.transaction(async tx=>{
  await verifyLease(tx,tracker);
  await tx.query('update scout.trackers set last_successful_check=$2,last_error=null,failure_count=0,lease_id=null,lease_until=null where id=$1',[tracker.id,through]);
 },{deadline});
}
