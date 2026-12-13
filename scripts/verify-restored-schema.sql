-- A missing relation yields no receipt. An empty, fully migrated deployment yields 0.
SELECT (SELECT count(*) FROM public."user") AS users
WHERE NOT EXISTS (
  SELECT 1 FROM (VALUES
    ('runtime_settings_audit', 'reason'),
    ('prepaid_order', 'confirmed_at'),
    ('registration_fact', 'id'),
    ('registration_fact', 'user_id'),
    ('registration_fact', 'created_at'),
    ('registration_fact', 'verified_at'),
    ('registration_fact', 'live'),
    ('registration_fact', 'internal'),
    ('registration_fact', 'analytics_eligible'),
    ('registration_fact', 'origin'),
    ('registration_fact', 'method'),
    ('registration_fact', 'platform'),
    ('report_batch', 'id'),
    ('report_batch', 'source'),
    ('report_batch', 'scope'),
    ('report_batch', 'day'),
    ('report_batch', 'digest'),
    ('report_batch', 'format'),
    ('report_batch', 'rows'),
    ('report_batch', 'active'),
    ('report_batch', 'imported_at'),
    ('report_entry', 'source'),
    ('report_entry', 'scope'),
    ('report_entry', 'live'),
    ('report_entry', 'reference'),
    ('report_entry', 'original'),
    ('report_entry', 'channel'),
    ('report_entry', 'product'),
    ('report_entry', 'kind'),
    ('report_entry', 'amount'),
    ('report_entry', 'currency'),
    ('report_entry', 'day'),
    ('report_entry', 'occurred_at'),
    ('report_entry', 'user_id'),
    ('report_entry', 'batch_id'),
    ('report_entry', 'reason'),
    ('report_entry', 'recorded_at'),
    ('cleanup_review', 'id'),
    ('cleanup_review', 'service'),
    ('cleanup_review', 'reference'),
    ('cleanup_review', 'project'),
    ('cleanup_review', 'person_uuid'),
    ('cleanup_review', 'checkout_proof'),
    ('cleanup_review', 'cancellation_key'),
    ('cleanup_review', 'state'),
    ('cleanup_review', 'created_at'),
    ('cleanup_review', 'resolved_at')
  ) AS needed(relation_name, field_name)
  WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = 'public'
    AND c.table_name = needed.relation_name AND c.column_name = needed.field_name)
) AND EXISTS (SELECT FROM information_schema.columns
              WHERE table_schema = 'mastra' AND table_name = 'ag_ui_runs' AND column_name = 'owner_scope')
  AND NOT EXISTS (
  SELECT 1 FROM (VALUES
    ('public.user'), ('public.session'), ('public.account'),
    ('public.subscription'), ('public.stored_object'),
    ('public.runtime_settings'), ('public.usage_buckets'),
    ('public.runtime_settings_audit'), ('public.feature_flags_audit'),
    ('public.registration_fact'), ('public.report_entry'), ('public.report_batch'), ('public.cleanup_review'),
    ('public.app_feedback'), ('public.app_feedback_screenshot'),
    ('public.feature_flags'), ('public.admin_audit_log'),
    ('public.prepaid_ledger'), ('public.prepaid_subscription_grant'),
    ('mastra.ag_ui_runs'), ('mastra.ag_ui_events'), ('mastra.attachment_run_refs')
  ) AS required(name)
  WHERE to_regclass(required.name) IS NULL
);
