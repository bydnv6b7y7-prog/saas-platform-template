CREATE TABLE mastra.attachment_run_refs (
  run_id bigint NOT NULL REFERENCES mastra.ag_ui_runs(id) ON DELETE CASCADE,
  attachment_id uuid NOT NULL REFERENCES public.stored_object(id) ON DELETE CASCADE,
  source_url text NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE INDEX attachment_run_refs_run_idx ON mastra.attachment_run_refs(run_id);
--> statement-breakpoint
CREATE INDEX attachment_run_refs_object_idx ON mastra.attachment_run_refs(attachment_id);
--> statement-breakpoint
-- Keep late RUN_STARTED events written by an older API during a rolling upgrade.
-- Absolute URLs retain their origin for the application's trusted-origin check.
CREATE FUNCTION mastra.replay_attachment_candidates(scoped_thread text, payload jsonb)
RETURNS TABLE (attachment_id uuid, source_url text) LANGUAGE sql STABLE AS $$
  SELECT DISTINCT o.id, part.url
    FROM (SELECT trim(both from (item #>> '{source,value}')) AS url
            FROM jsonb_path_query(payload, '$.input.messages[*] ? (@.role == "user").content[*] ? ((@.type == "image" || @.type == "document") && @.source.type == "url")') item) part
    JOIN public.stored_object o
      ON o.id = substring(split_part(split_part(part.url, '?', 1), '#', 1) FROM '/api/assistant/attachments/([a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})$')::uuid
   WHERE o.purpose = 'assistant-attachment' AND o.confirmed_at IS NOT NULL AND o.released_at IS NULL
     AND scoped_thread = 'user-thread:' || encode(sha256(convert_to(o.user_id, 'UTF8') || decode('00','hex') ||
         convert_to(coalesce(payload->>'threadId', payload#>>'{input,threadId}'), 'UTF8')), 'hex');
$$;
--> statement-breakpoint
CREATE FUNCTION mastra.record_replay_attachments() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO mastra.attachment_run_refs(run_id, attachment_id, source_url)
    SELECT NEW.run_id, o.id, c.source_url FROM mastra.ag_ui_runs r
    CROSS JOIN LATERAL mastra.replay_attachment_candidates(r.thread_id, NEW.event) c
    JOIN public.stored_object o ON o.id = c.attachment_id
    WHERE r.id = NEW.run_id AND o.released_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM mastra.attachment_run_refs f WHERE f.run_id = r.id
        AND f.attachment_id = o.id AND (f.source_url = '' OR f.source_url = c.source_url)
    ) ORDER BY o.id FOR UPDATE OF o;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER record_replay_attachments AFTER INSERT ON mastra.ag_ui_events
  FOR EACH ROW WHEN (NEW.event->>'type' = 'RUN_STARTED')
  EXECUTE FUNCTION mastra.record_replay_attachments();
--> statement-breakpoint
INSERT INTO mastra.attachment_run_refs(run_id, attachment_id, source_url)
SELECT DISTINCT r.id, c.attachment_id, c.source_url FROM mastra.ag_ui_runs r
  JOIN mastra.ag_ui_events e ON e.run_id = r.id AND e.event->>'type' = 'RUN_STARTED'
  CROSS JOIN LATERAL mastra.replay_attachment_candidates(r.thread_id, e.event) c;
