-- Cut over the four legacy WeChat outbound delivery queues to channel_deliveries,
-- retarget binding foreign keys to channel_bindings, retire legacy ciphertext columns,
-- and enforce read-only grants on news_wechat_bindings / news_wechat_pairings (#401 Inc-2).
-- Pre-condition: drain active in-flight (< 5 min) legacy sending rows before applying.

BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
DECLARE
  v_fk_name text;
  v_stale_count bigint;
  v_mismatch_count bigint;
  v_missing_count bigint;
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0092') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0091') THEN
    RAISE EXCEPTION '0091 must be applied before 0092';
  END IF;

  -- Temporarily lift FORCE RLS across every source, auxiliary, and target table touched
  -- by this single atomic cutover so a plain non-BYPASSRLS table owner can migrate rows.
  ALTER TABLE channel_deliveries NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE channel_bindings NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE channel_pairings NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE news_wechat_bindings NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE news_wechat_pairings NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE news_subscriptions NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE news_editions NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE news_deliveries NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE bot_run_wechat_deliveries NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE standing_task_deliveries NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE standing_task_drafts NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE standing_task_runs NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE proactive_deliveries NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE proactive_matters NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE proactive_feedback NO FORCE ROW LEVEL SECURITY;

  -- A2: Abort if any legacy sending row is still inside the 5-minute in-flight window.
  -- Never force fresh sending rows to a terminal state or re-enqueue them.
  SELECT
    (SELECT count(*) FROM news_deliveries
       WHERE status = 'sending' AND permitted_at >= clock_timestamp() - interval '5 minutes')
    + (SELECT count(*) FROM bot_run_wechat_deliveries
       WHERE status = 'sending' AND permitted_at >= clock_timestamp() - interval '5 minutes')
    + (SELECT count(*) FROM standing_task_deliveries
       WHERE channel = 'wechat' AND status = 'sending' AND permitted_at >= clock_timestamp() - interval '5 minutes')
    + (SELECT count(*) FROM proactive_deliveries
       WHERE status = 'sending'
         AND (permitted_at IS NULL OR permitted_at >= clock_timestamp() - interval '5 minutes'))
  INTO v_stale_count;
  IF v_stale_count > 0 THEN
    RAISE EXCEPTION '0092 aborted: % active legacy WeChat sending rows (< 5m) must drain before cutover', v_stale_count;
  END IF;

  -- Timed-out (> 5m) legacy sending rows converge strictly to unknown without re-enqueueing.
  UPDATE news_deliveries
     SET status = 'unknown'
   WHERE status = 'sending' AND permitted_at < clock_timestamp() - interval '5 minutes';
  UPDATE bot_run_wechat_deliveries
     SET status = 'unknown'
   WHERE status = 'sending' AND permitted_at < clock_timestamp() - interval '5 minutes';
  UPDATE standing_task_deliveries
     SET status = 'unknown', recorded_at = clock_timestamp()
   WHERE channel = 'wechat' AND status = 'sending' AND permitted_at < clock_timestamp() - interval '5 minutes';
  UPDATE proactive_deliveries
     SET status = 'unknown', recorded_at = clock_timestamp()
   WHERE status = 'sending'
     AND permitted_at IS NOT NULL
     AND permitted_at < clock_timestamp() - interval '5 minutes';

  -- A3: Verify every legacy binding generation and credential exists intact in channel_bindings.
  -- Pairings are intentionally NOT required to match 1:1 because channel_pairings is authoritative.
  SELECT count(*) INTO v_missing_count
    FROM news_wechat_bindings lb
   WHERE NOT EXISTS (
     SELECT 1 FROM channel_bindings cb
      WHERE cb.id = lb.id
        AND cb.owner_id = lb.owner_id
        AND cb.channel_kind = 'wechat_ilink'
        AND cb.platform_user_id = lb.platform_user_id
        AND cb.credential_ciphertext IS NOT NULL
   );
  IF v_missing_count > 0 THEN
    RAISE EXCEPTION '0092 aborted: % news_wechat_bindings rows missing intact channel_bindings equivalents', v_missing_count;
  END IF;

  -- A6: Verify every non-null binding reference across legacy tables matches channel_bindings
  -- (including revoked generations; never rebind historical rows to a newer active binding).
  SELECT
    (SELECT count(*) FROM news_subscriptions s
      WHERE s.binding_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM channel_bindings cb
           WHERE cb.owner_id = s.owner_id AND cb.id = s.binding_id AND cb.channel_kind = 'wechat_ilink'
        ))
    + (SELECT count(*) FROM news_editions e
        WHERE NOT EXISTS (
          SELECT 1 FROM channel_bindings cb
           WHERE cb.owner_id = e.owner_id AND cb.id = e.binding_id AND cb.channel_kind = 'wechat_ilink'
        ))
    + (SELECT count(*) FROM bot_run_wechat_deliveries d
        WHERE d.binding_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM channel_bindings cb
             WHERE cb.owner_id = d.owner_id AND cb.id = d.binding_id AND cb.channel_kind = 'wechat_ilink'
          ))
  INTO v_missing_count;
  IF v_missing_count > 0 THEN
    RAISE EXCEPTION '0092 aborted: % legacy binding references missing from channel_bindings', v_missing_count;
  END IF;

  -- A5: Persist monotonic delivery cancellation watermark on proactive_matters BEFORE
  -- deleting pending rows from proactive_deliveries. Do NOT require created_at >= eligible_at.
  ALTER TABLE proactive_matters
    ADD COLUMN delivery_cancelled_revision integer NOT NULL DEFAULT 0
      CONSTRAINT proactive_matters_delivery_cancelled_revision_check
      CHECK (delivery_cancelled_revision >= 0);

  UPDATE proactive_matters m
     SET delivery_cancelled_revision = GREATEST(
       m.delivery_cancelled_revision,
       m.revision,
       COALESCE((
         SELECT max(d.revision) FROM proactive_deliveries d
          WHERE d.owner_id = m.owner_id AND d.matter_id = m.id AND d.status = 'pending'
       ), 0)
     )
   WHERE m.status = 'stopped'
      OR EXISTS (
        SELECT 1 FROM proactive_feedback f
         WHERE f.owner_id = m.owner_id
           AND f.matter_id = m.id
           AND f.command <> 'continue'
           AND f.processed_at IS NULL
           AND f.cancelled_at IS NULL
      );

  -- A1: Validate every pending delivery candidate has a valid frozen wechat_ilink binding.
  -- Never silently skip broken rows and rely on removed legacy scanners.
  SELECT count(*) INTO v_missing_count
    FROM bot_run_wechat_deliveries d
   WHERE d.status = 'pending'
     AND (d.binding_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM channel_bindings cb
        WHERE cb.owner_id = d.owner_id AND cb.id = d.binding_id AND cb.channel_kind = 'wechat_ilink'
     ));
  IF v_missing_count > 0 THEN
    RAISE EXCEPTION '0092 aborted: % pending bot_run_wechat_deliveries rows lack valid channel_bindings', v_missing_count;
  END IF;

  SELECT count(*) INTO v_missing_count
    FROM standing_task_deliveries q
    LEFT JOIN standing_task_drafts d ON (d.owner_id, d.run_id) = (q.owner_id, q.run_id)
    LEFT JOIN standing_task_runs r ON (r.owner_id, r.id) = (q.owner_id, q.run_id)
   WHERE q.channel = 'wechat' AND q.status = 'pending'
     AND (
       d.run_id IS NULL
       OR r.id IS NULL
       OR d.authority->>'wechatBindingId' IS NULL
       OR d.authority->>'wechatBindingId' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NOT EXISTS (
         SELECT 1 FROM channel_bindings cb
          WHERE cb.owner_id = q.owner_id
            AND cb.id = (d.authority->>'wechatBindingId')::uuid
            AND cb.channel_kind = 'wechat_ilink'
       )
     );
  IF v_missing_count > 0 THEN
    RAISE EXCEPTION '0092 aborted: % pending standing_task_deliveries wechat rows lack valid frozen wechatBindingId', v_missing_count;
  END IF;

  SELECT count(*) INTO v_missing_count
    FROM proactive_deliveries d
   WHERE d.status = 'pending'
     AND NOT EXISTS (
       SELECT 1 FROM channel_bindings cb
        WHERE cb.owner_id = d.owner_id AND cb.id = d.binding_id AND cb.channel_kind = 'wechat_ilink'
     );
  IF v_missing_count > 0 THEN
    RAISE EXCEPTION '0092 aborted: % pending proactive_deliveries rows lack valid channel_bindings', v_missing_count;
  END IF;

  -- Transfer published-but-undelivered news editions (coverage IN ('complete','partial')).
  -- coverage='failed' projects directly as skipped; coverage IS NULL has not finished collecting.
  INSERT INTO channel_deliveries (
    id, owner_id, channel_kind, binding_id, source_kind, source_id,
    idempotency_key, client_id, status, payload_text, metadata_json, eligible_at
  )
  SELECT
    gen_id,
    e.owner_id,
    'wechat_ilink',
    e.binding_id,
    'news',
    e.id::text,
    'news:' || e.id::text || ':wechat_ilink',
    'along-dlv-' || gen_id::text,
    'pending',
    '',
    jsonb_build_object('local_date', e.local_date::text),
    clock_timestamp()
  FROM (
    SELECT e.*, gen_random_uuid() AS gen_id
      FROM news_editions e
     WHERE e.coverage IN ('complete', 'partial')
       AND NOT EXISTS (SELECT 1 FROM news_deliveries nd WHERE nd.edition_id = e.id)
  ) e
  ON CONFLICT (idempotency_key) DO NOTHING;

  -- Transfer pending bot_run_wechat_deliveries (unbound/sending/terminal rows stay in legacy table).
  INSERT INTO channel_deliveries (
    id, owner_id, channel_kind, binding_id, source_kind, source_id,
    idempotency_key, client_id, status, payload_text, metadata_json, eligible_at
  )
  SELECT
    gen_id,
    d.owner_id,
    'wechat_ilink',
    d.binding_id,
    'bot_run',
    d.run_id::text,
    'bot_run:' || d.run_id::text || ':wechat_ilink',
    'along-dlv-' || gen_id::text,
    'pending',
    '',
    jsonb_build_object('bot_name', d.bot_name, 'requested_at', d.requested_at::text),
    d.requested_at
  FROM (
    SELECT d.*, gen_random_uuid() AS gen_id
      FROM bot_run_wechat_deliveries d
     WHERE d.status = 'pending' AND d.binding_id IS NOT NULL
  ) d
  ON CONFLICT (idempotency_key) DO NOTHING;

  -- Transfer pending standing_task_deliveries for channel='wechat' only.
  INSERT INTO channel_deliveries (
    id, owner_id, channel_kind, binding_id, source_kind, source_id,
    idempotency_key, client_id, status, payload_text, metadata_json, eligible_at
  )
  SELECT
    gen_id,
    q.owner_id,
    'wechat_ilink',
    (q.wechat_binding_id)::uuid,
    'standing',
    q.run_id::text,
    'standing:' || q.run_id::text || ':wechat_ilink',
    'along-dlv-' || gen_id::text,
    'pending',
    '',
    jsonb_build_object('standing_task_id', q.standing_task_id::text, 'due_at', q.due_at::text),
    COALESCE(q.retry_at, q.due_at)
  FROM (
    SELECT
      q.*,
      r.standing_task_id,
      d.authority->>'wechatBindingId' AS wechat_binding_id,
      gen_random_uuid() AS gen_id
      FROM standing_task_deliveries q
      JOIN standing_task_drafts d ON (d.owner_id, d.run_id) = (q.owner_id, q.run_id)
      JOIN standing_task_runs r ON (r.owner_id, r.id) = (q.owner_id, q.run_id)
     WHERE q.channel = 'wechat' AND q.status = 'pending'
  ) q
  ON CONFLICT (idempotency_key) DO NOTHING;

  -- Transfer pending proactive_deliveries.
  INSERT INTO channel_deliveries (
    id, owner_id, channel_kind, binding_id, source_kind, source_id,
    idempotency_key, client_id, status, payload_text, metadata_json, eligible_at
  )
  SELECT
    gen_id,
    d.owner_id,
    'wechat_ilink',
    d.binding_id,
    'proactive',
    d.matter_id::text || ':' || d.revision::text,
    'proactive:' || d.matter_id::text || ':' || d.revision::text || ':wechat_ilink',
    'along-dlv-' || gen_id::text,
    'pending',
    '',
    jsonb_build_object(
      'matter_id', d.matter_id::text,
      'revision', d.revision,
      'settings_revision', d.settings_revision,
      'eligible_at', d.eligible_at::text
    ),
    GREATEST(d.retry_at, d.eligible_at)
  FROM (
    SELECT d.*, gen_random_uuid() AS gen_id
      FROM proactive_deliveries d
     WHERE d.status = 'pending'
  ) d
  ON CONFLICT (idempotency_key) DO NOTHING;

  -- A1: Strict 6-column reconciliation after ON CONFLICT DO NOTHING for every source.
  SELECT count(*) INTO v_mismatch_count
    FROM news_editions e
    LEFT JOIN channel_deliveries cd
      ON cd.idempotency_key = 'news:' || e.id::text || ':wechat_ilink'
   WHERE e.coverage IN ('complete', 'partial')
     AND NOT EXISTS (SELECT 1 FROM news_deliveries nd WHERE nd.edition_id = e.id)
     AND (
       cd.id IS NULL
       OR cd.owner_id <> e.owner_id
       OR cd.source_kind <> 'news'
       OR cd.source_id <> e.id::text
       OR cd.channel_kind <> 'wechat_ilink'
       OR cd.binding_id <> e.binding_id
     );
  IF v_mismatch_count > 0 THEN
    RAISE EXCEPTION '0092 aborted: % news_editions failed channel_deliveries reconciliation', v_mismatch_count;
  END IF;

  SELECT count(*) INTO v_mismatch_count
    FROM bot_run_wechat_deliveries d
    LEFT JOIN channel_deliveries cd
      ON cd.idempotency_key = 'bot_run:' || d.run_id::text || ':wechat_ilink'
   WHERE d.status = 'pending' AND d.binding_id IS NOT NULL
     AND (
       cd.id IS NULL
       OR cd.owner_id <> d.owner_id
       OR cd.source_kind <> 'bot_run'
       OR cd.source_id <> d.run_id::text
       OR cd.channel_kind <> 'wechat_ilink'
       OR cd.binding_id <> d.binding_id
     );
  IF v_mismatch_count > 0 THEN
    RAISE EXCEPTION '0092 aborted: % bot_run_wechat_deliveries failed channel_deliveries reconciliation', v_mismatch_count;
  END IF;

  SELECT count(*) INTO v_mismatch_count
    FROM standing_task_deliveries q
    JOIN standing_task_drafts d ON (d.owner_id, d.run_id) = (q.owner_id, q.run_id)
    LEFT JOIN channel_deliveries cd
      ON cd.idempotency_key = 'standing:' || q.run_id::text || ':wechat_ilink'
   WHERE q.channel = 'wechat' AND q.status = 'pending'
     AND (
       cd.id IS NULL
       OR cd.owner_id <> q.owner_id
       OR cd.source_kind <> 'standing'
       OR cd.source_id <> q.run_id::text
       OR cd.channel_kind <> 'wechat_ilink'
       OR cd.binding_id <> (d.authority->>'wechatBindingId')::uuid
     );
  IF v_mismatch_count > 0 THEN
    RAISE EXCEPTION '0092 aborted: % standing_task_deliveries failed channel_deliveries reconciliation', v_mismatch_count;
  END IF;

  SELECT count(*) INTO v_mismatch_count
    FROM proactive_deliveries d
    LEFT JOIN channel_deliveries cd
      ON cd.idempotency_key = 'proactive:' || d.matter_id::text || ':' || d.revision::text || ':wechat_ilink'
   WHERE d.status = 'pending'
     AND (
       cd.id IS NULL
       OR cd.owner_id <> d.owner_id
       OR cd.source_kind <> 'proactive'
       OR cd.source_id <> d.matter_id::text || ':' || d.revision::text
       OR cd.channel_kind <> 'wechat_ilink'
       OR cd.binding_id <> d.binding_id
     );
  IF v_mismatch_count > 0 THEN
    RAISE EXCEPTION '0092 aborted: % proactive_deliveries failed channel_deliveries reconciliation', v_mismatch_count;
  END IF;

  -- Physically retire handed-over legacy pending rows so no duplicate eligibility remains
  -- and without fabricating business skipped statuses. Terminal, unbound, and non-wechat rows remain.
  DELETE FROM bot_run_wechat_deliveries WHERE status = 'pending' AND binding_id IS NOT NULL;
  DELETE FROM standing_task_deliveries WHERE channel = 'wechat' AND status = 'pending';
  DELETE FROM proactive_deliveries WHERE status = 'pending';

  -- A6: Drop unnamed 0043 composite FKs via exact pg_constraint lookup, plus explicit 0052 FK,
  -- and retarget all three to channel_bindings(owner_id, id).
  SELECT c.conname INTO v_fk_name
    FROM pg_constraint c
   WHERE c.conrelid = to_regclass(format('%I.news_subscriptions', current_schema()))
     AND c.contype = 'f'
     AND c.confrelid = to_regclass(format('%I.news_wechat_bindings', current_schema()))
     AND (
       SELECT array_agg(a.attname::text ORDER BY k.ord)
         FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
     ) = ARRAY['owner_id', 'binding_id'];
  IF v_fk_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE news_subscriptions DROP CONSTRAINT %I', v_fk_name);
  END IF;
  ALTER TABLE news_subscriptions
    ADD CONSTRAINT news_subscriptions_owner_id_binding_id_fkey
    FOREIGN KEY (owner_id, binding_id) REFERENCES channel_bindings (owner_id, id);

  v_fk_name := NULL;
  SELECT c.conname INTO v_fk_name
    FROM pg_constraint c
   WHERE c.conrelid = to_regclass(format('%I.news_editions', current_schema()))
     AND c.contype = 'f'
     AND c.confrelid = to_regclass(format('%I.news_wechat_bindings', current_schema()))
     AND (
       SELECT array_agg(a.attname::text ORDER BY k.ord)
         FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
     ) = ARRAY['owner_id', 'binding_id'];
  IF v_fk_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE news_editions DROP CONSTRAINT %I', v_fk_name);
  END IF;
  ALTER TABLE news_editions
    ADD CONSTRAINT news_editions_owner_id_binding_id_fkey
    FOREIGN KEY (owner_id, binding_id) REFERENCES channel_bindings (owner_id, id);

  ALTER TABLE bot_run_wechat_deliveries DROP CONSTRAINT IF EXISTS bot_run_wechat_binding_fk;
  ALTER TABLE bot_run_wechat_deliveries
    ADD CONSTRAINT bot_run_wechat_binding_fk
    FOREIGN KEY (owner_id, binding_id) REFERENCES channel_bindings (owner_id, id);

  -- A3: Drop NOT NULL and clear retired secret ciphertexts while preserving historical identities.
  ALTER TABLE news_wechat_bindings ALTER COLUMN credential_ciphertext DROP NOT NULL;
  ALTER TABLE news_wechat_pairings ALTER COLUMN secret_ciphertext DROP NOT NULL;
  UPDATE news_wechat_bindings SET credential_ciphertext = NULL;
  UPDATE news_wechat_pairings SET secret_ciphertext = NULL;

  -- Narrow runtime grants on retired legacy binding/pairing tables to read-only SELECT.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON TABLE news_wechat_bindings, news_wechat_pairings FROM along_app;
    GRANT SELECT ON TABLE news_wechat_bindings, news_wechat_pairings TO along_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON TABLE news_wechat_bindings, news_wechat_pairings FROM along_worker;
    GRANT SELECT ON TABLE news_wechat_bindings, news_wechat_pairings TO along_worker;
  END IF;

  -- Restore FORCE RLS on every touched table before commit.
  ALTER TABLE channel_deliveries FORCE ROW LEVEL SECURITY;
  ALTER TABLE channel_bindings FORCE ROW LEVEL SECURITY;
  ALTER TABLE channel_pairings FORCE ROW LEVEL SECURITY;
  ALTER TABLE news_wechat_bindings FORCE ROW LEVEL SECURITY;
  ALTER TABLE news_wechat_pairings FORCE ROW LEVEL SECURITY;
  ALTER TABLE news_subscriptions FORCE ROW LEVEL SECURITY;
  ALTER TABLE news_editions FORCE ROW LEVEL SECURITY;
  ALTER TABLE news_deliveries FORCE ROW LEVEL SECURITY;
  ALTER TABLE bot_run_wechat_deliveries FORCE ROW LEVEL SECURITY;
  ALTER TABLE standing_task_deliveries FORCE ROW LEVEL SECURITY;
  ALTER TABLE standing_task_drafts FORCE ROW LEVEL SECURITY;
  ALTER TABLE standing_task_runs FORCE ROW LEVEL SECURITY;
  ALTER TABLE proactive_deliveries FORCE ROW LEVEL SECURITY;
  ALTER TABLE proactive_matters FORCE ROW LEVEL SECURITY;
  ALTER TABLE proactive_feedback FORCE ROW LEVEL SECURITY;

  INSERT INTO schema_migrations (version) VALUES ('0092');
END;
$migration$;
COMMIT;
