BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0049') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0048') THEN
    RAISE EXCEPTION '0048 must be applied before 0049';
  END IF;

  CREATE TABLE search_budget_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    personal_daily_limit integer NOT NULL DEFAULT 10 CHECK (personal_daily_limit BETWEEN 0 AND 1000000),
    free_daily_calls integer NOT NULL DEFAULT 50 CHECK (free_daily_calls BETWEEN 0 AND 1000000),
    paid_daily_budget_fen integer NOT NULL DEFAULT 0 CHECK (paid_daily_budget_fen BETWEEN 0 AND 1000000)
  );
  INSERT INTO search_budget_settings DEFAULT VALUES;

  -- Keep logical invocation and owner IDs, including prior days, for deduplication.
  CREATE TABLE search_budget_reservations (
    invocation_id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    budget_day date NOT NULL,
    baidu_reserved boolean NOT NULL
  );
  CREATE INDEX search_budget_reservations_day_owner_idx
    ON search_budget_reservations (budget_day, owner_id) WHERE baidu_reserved;

  INSERT INTO schema_migrations (version) VALUES ('0049');
END;
$migration$;
COMMIT;
