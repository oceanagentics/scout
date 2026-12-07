begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
-- Historical discovery times are unknown; the default applies only to new rows.
alter table scout.source_items add column discovered_at timestamptz;
alter table scout.source_items alter column discovered_at set default clock_timestamp();
commit;
