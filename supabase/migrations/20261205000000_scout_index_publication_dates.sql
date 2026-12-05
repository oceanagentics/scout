begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
alter table scout.source_items add column published_on date;
commit;
