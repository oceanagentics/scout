begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

do $$ begin
 if exists(select 1 from scout.trackers where lease_until>clock_timestamp()) then
  raise exception 'Drain Scout reader leases before removing RSS versions';
 end if;
end $$;

alter table scout.source_items drop column observed_version,drop column consumed_version;

commit;
