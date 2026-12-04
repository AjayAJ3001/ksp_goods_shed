-- KSP Goods Shed: database update for the server.
-- Same changes the new backend makes by itself on start (initDb in src/db.js).
-- Safe to run more than once. No tables or columns are added or removed; no data is deleted.
--
-- Run:  psql "<your server DATABASE_URL>" -f server-db-update.sql

BEGIN;

-- 1. One truck can take bags from several sets / wagons (one load line per wagon).
ALTER TABLE loads DROP CONSTRAINT IF EXISTS loads_truck_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS loads_truck_wagon_key ON loads (truck_id, wagon_id);
CREATE INDEX IF NOT EXISTS loads_truck_idx ON loads (truck_id);

-- 2. Faster wagon balance lookups.
CREATE INDEX IF NOT EXISTS loads_wagon_idx ON loads (wagon_id);

-- 3. Repair: a load's set no must be one of its wagon's sets
--    (a wagon's set no is "3", or "1,2" when two sets share the wagon).
UPDATE loads l SET set_no = split_part(w.shed_no, ',', 1)::int
FROM wagons w
WHERE w.id = l.wagon_id
  AND w.shed_no ~ '^[0-9]+(,[0-9]+)*$'
  AND NOT (l.set_no::text = ANY (string_to_array(w.shed_no, ',')));

COMMIT;

-- ---------- Checks (read only) ----------

-- Expect 3 rows: loads_truck_wagon_key, loads_truck_idx, loads_wagon_idx
SELECT indexname FROM pg_indexes
WHERE tablename = 'loads' AND indexname IN ('loads_truck_wagon_key', 'loads_truck_idx', 'loads_wagon_idx');

-- Expect 0 rows: the old "one load per truck" rule is gone
SELECT conname FROM pg_constraint WHERE conname = 'loads_truck_id_key';

-- Expect 0 rows: every wagon's set no is like 3 or 1,2
SELECT id, wagon_no, shed_no FROM wagons
WHERE shed_no IS NOT NULL AND shed_no !~ '^[0-9]+(,[0-9]+)*$';

-- Expect 0 rows: no wagon has more bags taken than it holds
SELECT w.id, w.wagon_no, w.article_count, SUM(l.bags) AS taken
FROM wagons w JOIN loads l ON l.wagon_id = w.id
GROUP BY w.id
HAVING SUM(l.bags) > w.article_count;
