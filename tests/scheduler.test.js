import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';

const scheduler=await readFile(new URL('../supabase/scout-loop.sql',import.meta.url),'utf8');
const tick=scheduler.match(/create or replace function scout\.loop_tick[\s\S]+?end \$\$;/)[0];
async function fixture(){
 const db=new PGlite();
 await db.exec(`create schema scout;create schema cron;create schema net;create schema vault;
 create table scout.trackers(id uuid default gen_random_uuid(),enabled boolean default true,cadence interval default '1 day',
  last_checked_at timestamptz,last_successful_check timestamptz,retire_on date,lease_until timestamptz,failure_count int default 0);
 insert into scout.trackers default values;
 create table scout.source_items(tracker_id uuid,pending boolean);
 create table cron.job(jobid int,jobname text);
 insert into cron.job values(1,'scout-collection'),(2,'unrelated');
 create table cron.job_run_details(jobid int,runid int,end_time timestamptz);
 insert into cron.job_run_details values(1,1,now()),(2,2,now());
 create table vault.decrypted_secrets(name text,decrypted_secret text);
 insert into vault.decrypted_secrets values('scout_loop_backend_key','fixture');
 create table net.requests(url text,timeout_milliseconds int);
 create function net.http_post(url text,headers jsonb,body jsonb,timeout_milliseconds int) returns bigint
 language sql as $$insert into net.requests values(url,timeout_milliseconds) returning 1::bigint$$;`);
 await db.exec(tick);
 return {db};
}

test('scheduler bounds its completed history without deleting another service’s rows',async()=>{
 const {db}=await fixture();try{
  await db.exec(`insert into cron.job_run_details select 1,n,now()-interval '2 days' from generate_series(3,102) n;
   insert into cron.job_run_details values(1,103,now());select scout.loop_tick('next');`);
  assert.equal((await db.query('select count(*)::int n from cron.job_run_details where jobid=1')).rows[0].n,54);
  assert.deepEqual((await db.query('select runid from cron.job_run_details where jobid=1 and end_time>now()-interval \'1 day\' order by runid')).rows,[{runid:1},{runid:103}]);
  assert.deepEqual((await db.query('select runid from cron.job_run_details where jobid=2')).rows,[{runid:2}]);
 }finally{await db.close();}
});

test('one Slack job dispatches daily repair at 8 a.m. New York and pending delivery otherwise; calendars dispatch independently',async()=>{
 const {db}=await fixture();try{
  assert.match(scheduler,/'scout-collection','\*\/6 \* \* \* \*'/);
  assert.match(scheduler,/'scout-notify','\*\/6 \* \* \* \*'/);
  assert.match(scheduler,/'scout-calendar','0 \* \* \* \*'/);
  assert.match(scheduler,/active:=false/);
  for(const [day,morning] of [['2026-11-09',13],['2026-07-06',12]]){
   let repaired=0;
   for(const hour of [12,13])for(const minute of ['00','06']){
    await db.exec(tick.replaceAll('clock_timestamp()',`'${day}T${hour}:${minute}:00Z'::timestamptz`));
    await db.query("select scout.loop_tick('notify')");
    const requests=(await db.query('select * from net.requests')).rows;
    assert.equal(requests.length,1);
    const daily=hour===morning&&minute==='00';if(daily)repaired++;
    assert.ok(requests[0].url.endsWith('scout-notify?kind='+(daily?'unposted':'pending')));
    assert.equal(requests[0].timeout_milliseconds,120000);
    await db.exec('delete from net.requests');
   }
   assert.equal(repaired,1);
   await db.query("select scout.loop_tick('calendar')");
   const calendar=(await db.query('select * from net.requests')).rows;
   assert.equal(calendar.length,1);assert.ok(calendar[0].url.endsWith('scout-calendar/reconcile'));assert.equal(calendar[0].timeout_milliseconds,120000);
   await db.exec('delete from net.requests');
   for(const mode of ['morning','weekly'])await db.query('select scout.loop_tick($1)',[mode]);
   assert.equal((await db.query('select * from net.requests')).rows.length,0);
  }
  await db.exec(tick);
  await db.query("select scout.loop_tick('next')");
  const collection=(await db.query('select * from net.requests')).rows;
  assert.equal(collection.length,1);assert.ok(collection[0].url.endsWith('scout-reader'));assert.equal(collection[0].timeout_milliseconds,145000);
  for(const [lastAttempt,midnight] of [
   ['2026-07-06T23:59:00Z','2026-07-07T04:00:00Z'],
   ['2026-11-09T23:59:00Z','2026-11-10T05:00:00Z'],
   ['2026-03-08T05:00:00Z','2026-03-09T04:00:00Z'],
   ['2026-11-01T04:00:00Z','2026-11-02T05:00:00Z']
  ]){
   await db.query('update scout.trackers set failure_count=3,last_checked_at=$1',[lastAttempt]);
   for(const at of [new Date(Date.parse(midnight)-60000).toISOString(),midnight]){
    await db.exec('delete from net.requests');
    await db.exec(tick.replaceAll('clock_timestamp()',`'${at}'::timestamptz`));
    await db.query("select scout.loop_tick('next')");
    const requests=(await db.query('select * from net.requests')).rows;
    assert.equal(requests.length,at===midnight?1:0,at);
    if(requests.length)assert.ok(requests[0].url.endsWith('scout-reader'));
   }
  }
 }finally{await db.close();}
});
