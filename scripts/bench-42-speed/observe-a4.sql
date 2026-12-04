-- Install only in the benchmark's freshly initialized database.
CREATE SCHEMA bench_42_observation;
CREATE TABLE bench_42_observation.people (person_id uuid PRIMARY KEY);
CREATE TABLE bench_42_observation.events (
  ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  person_id uuid NOT NULL,
  native_session_id text NOT NULL,
  request_id text NOT NULL,
  task_id uuid NOT NULL,
  claim_id uuid,
  stage text NOT NULL,
  backend_pid integer NOT NULL
);
CREATE INDEX ON bench_42_observation.events (person_id, native_session_id, request_id);

CREATE FUNCTION bench_42_observation.a4_transition()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  stages text[] := ARRAY[]::text[];
  observed_stage text;
BEGIN
  IF NEW.source <> 'prompt' OR NOT EXISTS (
    SELECT 1 FROM bench_42_observation.people WHERE person_id = NEW.person_id
  ) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state = 'queued' THEN
      stages := array_append(stages, 'a4.enqueue_commit');
    END IF;
  ELSE
    IF NEW.state = 'reserved' AND NEW.claim_id IS NOT NULL
      AND OLD.claim_id IS DISTINCT FROM NEW.claim_id THEN
      stages := array_append(stages, 'a4.claim_commit');
    END IF;
    IF NEW.state = 'recovering' AND NEW.claim_id IS NOT NULL
      AND OLD.claim_id IS DISTINCT FROM NEW.claim_id THEN
      stages := array_append(stages, 'a4.recovery_claim_commit');
    END IF;
    IF OLD.state = 'reserved' AND NEW.state = 'dispatching' THEN
      stages := array_append(stages, 'a4.arm_commit');
    END IF;
    IF OLD.native_message_id IS NULL AND NEW.native_message_id IS NOT NULL THEN
      stages := array_append(stages, 'a4.native_receipt_commit');
    END IF;
    IF OLD.state IS DISTINCT FROM NEW.state THEN
      IF NEW.state IN ('succeeded', 'failed', 'cancelled') THEN
        stages := array_append(stages, 'a4.terminal_commit');
      ELSIF NEW.state = 'uncertain' THEN
        stages := array_append(stages, 'a4.uncertain_commit');
      END IF;
    END IF;
  END IF;

  FOREACH observed_stage IN ARRAY stages LOOP
    INSERT INTO bench_42_observation.events
      (person_id, native_session_id, request_id, task_id, claim_id, stage, backend_pid)
    VALUES
      (NEW.person_id, NEW.native_session_id, NEW.request_id, NEW.id,
       CASE WHEN observed_stage IN ('a4.arm_commit', 'a4.native_receipt_commit')
         THEN NEW.native_attempt_id ELSE NEW.claim_id END,
       observed_stage, pg_backend_pid());
  END LOOP;
  RETURN NEW;
END $$;

CREATE TRIGGER bench_42_observe_a4
AFTER INSERT OR UPDATE OF state, claim_id, native_message_id ON public.allrice_d_entry_task_queue
FOR EACH ROW EXECUTE FUNCTION bench_42_observation.a4_transition();
