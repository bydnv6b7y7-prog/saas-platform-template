-- A missing relation yields no receipt. An empty, fully migrated deployment yields 0.
SELECT (SELECT count(*) FROM public."user") AS users
WHERE NOT EXISTS (
  SELECT 1 FROM (VALUES
    ('public.user'), ('public.session'), ('public.account'),
    ('public.subscription'), ('public.stored_object'),
    ('public.runtime_settings'), ('public.usage_buckets'),
    ('public.prepaid_ledger'), ('public.prepaid_subscription_grant'),
    ('mastra.ag_ui_runs'), ('mastra.ag_ui_events'), ('mastra.attachment_run_refs')
  ) AS required(name)
  WHERE to_regclass(required.name) IS NULL
);
