ALTER TABLE "tasks"
  ADD COLUMN "manual_request_id" uuid;
--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_owner_manual_request_id_uniq"
  ON "tasks" USING btree ("owner_id", "manual_request_id")
  WHERE ("manual_request_id" IS NOT NULL);
--> statement-breakpoint
ALTER TABLE "tasks"
  DROP CONSTRAINT "tasks_source_xor_check",
  ADD CONSTRAINT "tasks_source_xor_check"
    CHECK ((num_nonnulls(source_approval_id, source_invocation_id, series_id, manual_request_id) <= 1));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION tasks_guard_frozen_fields()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    IF (NEW.id, NEW.owner_id, NEW.kind, NEW.source_approval_id, NEW.source_invocation_id,
        NEW.series_id, NEW.series_revision, NEW.series_slot_key, NEW.manual_request_id,
        NEW.recreated_from_task_id,
        NEW.fire_at_utc, NEW.wall_time, NEW.timezone_id, NEW.fold, NEW.resolved_utc_offset_seconds,
        NEW.tzdb_version, NEW.occurrence, NEW.original_note, NEW.time_basis, NEW.display_version, NEW.created_at)
      IS DISTINCT FROM
       (OLD.id, OLD.owner_id, OLD.kind, OLD.source_approval_id, OLD.source_invocation_id,
        OLD.series_id, OLD.series_revision, OLD.series_slot_key, OLD.manual_request_id,
        OLD.recreated_from_task_id,
        OLD.fire_at_utc, OLD.wall_time, OLD.timezone_id, OLD.fold, OLD.resolved_utc_offset_seconds,
        OLD.tzdb_version, OLD.occurrence, OLD.original_note, OLD.time_basis, OLD.display_version, OLD.created_at) THEN
      RAISE EXCEPTION 'task frozen facts are immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION tasks_require_creation_source()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    IF num_nonnulls(NEW.source_approval_id, NEW.source_invocation_id, NEW.series_id, NEW.manual_request_id) <> 1 THEN
      RAISE EXCEPTION 'task requires exactly one creation source'
        USING ERRCODE = '23514', CONSTRAINT = 'tasks_source_xor_check';
    END IF;
    RETURN NEW;
  END;
  $function$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS tasks_creation_source_required ON "tasks";
--> statement-breakpoint
CREATE TRIGGER tasks_creation_source_required
  BEFORE INSERT OR UPDATE OF source_approval_id, source_invocation_id, series_id, manual_request_id
  ON "tasks" FOR EACH ROW EXECUTE FUNCTION tasks_require_creation_source();
