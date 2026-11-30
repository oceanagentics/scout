import {randomUUID} from 'node:crypto';
import {readUrl} from './url.js';
import {createWebServices} from './services/gateway.js';
import {ingestSource} from './ingestion.js';
// Claim one tracker; commit each source-date group before moving to newer posts.
export async function intake(db,{trackerId=null,modelFor,sourceFetch=fetch,serviceKeys}){
  const tracker=(await db.query(`update scout.trackers set lease_id=$2,lease_until=clock_timestamp()+interval '140 seconds',
    last_checked_at=date_trunc('milliseconds',clock_timestamp()),
    failure_count=case when failure_count>=3 then 1 else failure_count+1 end
    where id=(select id from scout.trackers where url is not null
      and (retire_on is null or retire_on>(clock_timestamp() at time zone 'America/New_York')::date)
      and (lease_until is null or lease_until<=clock_timestamp())
      and (case when $1::uuid is not null then id=$1 else enabled
        and (failure_count<3 or (last_checked_at at time zone 'America/New_York')::date
          <(clock_timestamp() at time zone 'America/New_York')::date)
        and (exists(select 1 from scout.source_items si where si.tracker_id=scout.trackers.id and si.pending) or last_checked_at is null or last_successful_check is distinct from last_checked_at
          or date_trunc('day',last_successful_check at time zone 'America/New_York')+cadence
            <=date_trunc('day',clock_timestamp() at time zone 'America/New_York')) end)
      order by last_checked_at nulls first,id for update skip locked limit 1)
    returning *,
      ((last_checked_at at time zone 'America/New_York')::date
        - interval '1 month')::date::text as oldest_date`,[trackerId,randomUUID()])).rows[0];
  if(!tracker)return {state:'idle',created:0,changed:0};
  const through=new Date(tracker.last_checked_at).toISOString(),deadline=Date.parse(through)+120000;
  const cache=new Map(),metrics={requests:0,bytes:0};
  const {scrape,search}=createWebServices({keys:serviceKeys,fetch:sourceFetch,metrics});
  const read=(url,options={})=>{
   const remaining=deadline-Date.now();if(remaining<=0)throw Object.assign(new Error('runtime_bound'),{reason:'runtime_bound'});
   return readUrl(url,{fetch:sourceFetch,cache,metrics,scrape,...options,
    signal:AbortSignal.any([AbortSignal.timeout(remaining),...(options.signal?[options.signal]:[])])});
  };
  const result=await ingestSource(db,tracker,{modelFor,readUrl:read,sourceFetch,search,through,deadline});
  if(result.state==='deferred'){
   const updated=await db.query(`update scout.trackers set last_error=$4,failure_count=$5,lease_id=null,lease_until=null
    where id=$1 and lease_id=$2 and url=$3 and lease_until>clock_timestamp() returning id`,
    [tracker.id,tracker.lease_id,tracker.url,/^[a-z_]{1,48}$/.test(result.reason)?result.reason:'reader_failed',result.processed?1:tracker.failure_count]);
   result.state=!updated.rows.length?'stale':'deferred';
  }
  return {...result,tracker_id:tracker.id,source:metrics};
}
