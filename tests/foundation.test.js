import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const migrations = await Promise.all((await readdir(new URL('../supabase/migrations/', import.meta.url))).sort()
  .map(async name => [name, await readFile(new URL('../supabase/migrations/' + name, import.meta.url), 'utf8')]));
const reader = '00000000-0000-0000-0000-000000000001';
const admin = '00000000-0000-0000-0000-000000000002';
const outsider = '00000000-0000-0000-0000-000000000003';

// Minimal Supabase Auth fixtures; these tests exercise PostgreSQL RLS, not GoTrue/PostgREST.
const auth = `
  create role anon;
  create role authenticated;
  create role service_role bypassrls;
  create schema auth;
  create schema vault;create table vault.secrets(name text,secret text);
  create table auth.users (id uuid primary key, raw_app_meta_data jsonb default '{}', raw_user_meta_data jsonb default '{}');
  create table auth.identities (user_id uuid, provider text, identity_data jsonb);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
  insert into auth.users (id) values ('${reader}'), ('${admin}'), ('${outsider}');
  insert into auth.identities select id, 'google', '{"iss":"https://accounts.google.com","email_verified":true,"custom_claims":{"hd":"oceanagentics.com"}}'::jsonb
    from auth.users where id in ('${reader}','${admin}');
`;
const fixture = `
  create schema otherservice;
  create table otherservice.private_records (id integer primary key, owner_id uuid, body text);
  insert into otherservice.private_records values (1, '${outsider}', 'Other service private record');
  grant usage on schema otherservice to authenticated;
  grant select on otherservice.private_records to authenticated;
  alter table otherservice.private_records enable row level security;
  create policy own_records on otherservice.private_records to authenticated using (owner_id = auth.uid());
  alter default privileges in schema otherservice grant select on tables to authenticated;
`;
const sharedState = `
  select c.relname, c.relacl::text, c.relrowsecurity, pg_get_userbyid(c.relowner) as owner,
    (select jsonb_agg(t) from otherservice.private_records t) as data,
    (select jsonb_agg(p) from pg_policies p where schemaname = 'otherservice') as policies,
    (select jsonb_agg(d) from pg_default_acl d where defaclnamespace = 'otherservice'::regnamespace) as defaults
  from pg_class c where c.relnamespace = 'otherservice'::regnamespace order by c.relname;
`;

test('final schema protects findings, operational state and tracker management in a shared database', async () => {
  const db = new PGlite();
  try {
    await db.exec(auth + fixture);
    const before = (await db.query(sharedState)).rows;
    for (const [, sql] of migrations) {
      await db.exec(sql);
    }
    await db.query('update auth.users set raw_app_meta_data=$1 where id=$2',[{scout:{admin:true}},admin]);
    const tracker = (await db.query("insert into scout.trackers(name,url,collector,cadence,enabled) values('Source','https://example.org','web_index','1 day',true) returning id")).rows[0].id;
    assert.equal((await db.query('select last_successful_check from scout.trackers where id=$1',[tracker])).rows[0].last_successful_check,null);
    await db.query("update scout.trackers set last_successful_check='2026-01-01' where id=$1",[tracker]);
    const record = (await db.query("insert into scout.records(type,description) values('announcement','Private finding') returning id")).rows[0].id;
    await db.query("update scout.records set sources=$2::jsonb,enddate='2026-11-17',endtime='14:30' where id=$1", [record,JSON.stringify([{url:'https://example.org/source',role:'finding'}])]);
    await assert.rejects(db.query("update scout.records set endtime='25:00' where id=$1", [record]), { code: '23514' });
    const publicReads = ['scout.records','scout.findings()'];
    assert.equal((await db.query("select to_regclass('scout.delivery_state') name")).rows[0].name,null);
    await db.exec('set role anon');
    for (const view of publicReads) await assert.rejects(db.query('select * from ' + view), { code: '42501' });
    await assert.rejects(db.query('select scout.access_role()'), { code: '42501' });
    await db.exec('reset role; set role authenticated');
    for (const [user, role] of [[outsider,null],[reader,'reader'],[admin,'admin']]) {
      await db.query("select set_config('request.jwt.claim.sub',$1,false)", [user]);
      assert.equal((await db.query('select scout.access_role() role')).rows[0].role, role);
      assert.equal((await db.query('select * from otherservice.private_records')).rows.length, user === outsider ? 1 : 0);
      for (const view of publicReads) assert.equal((await db.query('select * from ' + view)).rows.length, role ? 1 : 0, view);
      await assert.rejects(db.query("insert into scout.records(type,description) values('announcement','Forged')"), { code: '42501' });
      await assert.rejects(db.query("update scout.records set description='Forged'"), { code: '42501' });
      await assert.rejects(db.query('delete from scout.records'), { code: '42501' });
      await assert.rejects(db.query('select * from scout.source_items'),{code:'42501'});
      for(const field of ['lease_id','last_checked_at','last_successful_check','last_error','failure_count'])
        await assert.rejects(db.query('update scout.trackers set '+field+'='+field),{code:'42501'});
      await assert.rejects(db.query("update auth.users set raw_app_meta_data='{}'"), { code: '42501' });
      for (const enabled of [true,false]) {
        await assert.rejects(db.query('update scout.trackers set enabled=$1', [enabled]), { code: '42501' });
        await assert.rejects(db.query("insert into scout.trackers(name,url,collector,cadence,enabled) values('Forged','https://example.org/new','web_index','1 day',$1)", [enabled]), { code: '42501' });
      }
      assert.equal((await db.query("update scout.trackers set cadence='2 days' returning id")).rows.length, role === 'admin' ? 1 : 0);
      assert.equal((await db.query("update scout.trackers set collector='web_page' returning id")).rows.length, role === 'admin' ? 1 : 0);
      if (role !== 'admin') await assert.rejects(db.query("insert into scout.trackers(name,url,collector,cadence) values('Forged','https://example.org/new','web_index','1 day')"), { code: '42501' });
    }
    const finding = (await db.query('select * from scout.findings()')).rows[0];
    assert.deepEqual(finding.sources, [{url:'https://example.org/source',role:'finding'}]);
    assert.equal(finding.enddate, '2026-11-17');
    assert.equal(finding.endtime, '14:30');
    await db.query("update scout.trackers set url='https://example.org/edited' where id=$1", [tracker]);
    assert.equal((await db.query('select enabled from scout.trackers where id=$1', [tracker])).rows[0].enabled, false);
    assert.equal((await db.query('select last_successful_check from scout.trackers where id=$1',[tracker])).rows[0].last_successful_check,null);
    const inserted = (await db.query("insert into scout.trackers(name,url,collector,cadence) values('Unproven','https://example.org/new','web_index','1 day') returning enabled")).rows[0];
    assert.equal(inserted.enabled, false);
    await db.exec('reset role; set role service_role');
    await db.query('update scout.trackers set enabled=true where id=$1', [tracker]);
    assert.equal((await db.query('select enabled from scout.trackers where id=$1', [tracker])).rows[0].enabled, true);
    await db.query("update scout.trackers set last_successful_check='2026-01-01' where id=$1",[tracker]);
    for (const edit of ["url=null"]) {
      await db.query('update scout.trackers set ' + edit + ',enabled=true where id=$1', [tracker]);
      assert.equal((await db.query('select enabled from scout.trackers where id=$1', [tracker])).rows[0].enabled, false);
      assert.equal((await db.query('select last_successful_check from scout.trackers where id=$1',[tracker])).rows[0].last_successful_check,null);
    }
    await db.exec('reset role');
    assert.equal((await db.query("select bool_and(c.relrowsecurity) protected from pg_class c where c.relnamespace='scout'::regnamespace and c.relkind='r'")).rows[0].protected, true);
    await db.exec('create table scout.future_private_table(id integer)');
    for (const role of ['anon','authenticated']) assert.equal((await db.query("select has_table_privilege($1,'scout.future_private_table','SELECT') allowed", [role])).rows[0].allowed, false);
    assert.deepEqual((await db.query(sharedState)).rows, before);
  } finally { await db.close(); }
});

test('final Workspace access requires verified provider proof, never editable metadata', async () => {
  const db = new PGlite(), proof = { iss:'https://accounts.google.com', email_verified:true, custom_claims:{hd:'oceanagentics.com'} };
  try {
    await db.exec(auth);
    for (const [, sql] of migrations) await db.exec(sql);
    await db.exec("insert into scout.records(type,description) values('announcement','Private finding')");
    await db.query('update auth.users set raw_user_meta_data=$1,raw_app_meta_data=$2 where id=$3', [proof, {scout:{admin:true}}, outsider]);
    for (const identity of [null,['email',proof],['other',proof],['google',{...proof,iss:'https://attacker.example'}],
      ['google',{...proof,custom_claims:{hd:'other.example'}}],['google',{...proof,email_verified:false}],
      ['google',{...proof,email_verified:'true'}],['google',{...proof,custom_claims:null}],['google',proof]]) {
      await db.query('delete from auth.identities where user_id=$1', [outsider]);
      if (identity) await db.query('insert into auth.identities values($1,$2,$3)', [outsider,...identity]);
      await db.exec('set role authenticated');
      await db.query("select set_config('request.jwt.claim.sub',$1,false)", [outsider]);
      const allowed = identity?.[0] === 'google' && identity[1] === proof;
      assert.equal((await db.query('select scout.access_role() role')).rows[0].role, allowed ? 'admin' : null);
      assert.equal((await db.query('select * from scout.findings()')).rows.length, allowed ? 1 : 0);
      await assert.rejects(db.query('update auth.identities set identity_data=$1', [proof]), {code:'42501'});
      await db.exec('reset role');
    }
    await db.query('delete from auth.identities where user_id=$1', [outsider]);
    await db.exec('set role authenticated');
    assert.equal((await db.query('select scout.access_role() role')).rows[0].role, null);
    assert.equal((await db.query('select * from scout.findings()')).rows.length, 0);
  } finally { await db.close(); }
});
