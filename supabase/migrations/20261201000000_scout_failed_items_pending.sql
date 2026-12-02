begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

do $$ begin
 if exists(select 1 from scout.trackers where lease_until>clock_timestamp()) then
  raise exception 'Drain Scout reader leases before reopening failed items';
 end if;
end $$;

-- These reasons were written only after an unsuccessful investigation. Detail
-- read warnings can accompany successful supplied-material investigations.
update scout.source_items set pending=true,consumed_version=null,consumed_at=null
 where not pending and not ignored and last_error in (
  'runtime_bound','model_unreadable','output_incomplete','invalid_output','invalid_json',
  'output_truncated','url_retrieval_failed','retrieval_metadata_missing');

commit;
