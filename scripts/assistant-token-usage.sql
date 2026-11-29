-- Run with psql -X -d "$DATABASE_URL" -f scripts/assistant-token-usage.sql
-- Override the template's schema with -v mastra_schema=your_schema if needed.
-- Reads persisted model inference spans for the last seven UTC calendar dates.
-- A span absent from storage is outside the report. An open span may be live
-- or abandoned. Token totals and field coverage below use closed spans only.
-- SDK-normalized counts (including zero) do not prove a raw provider receipt.
-- The SDK provider label can identify a gateway. Keep the requested model and
-- SDK response model separate. SQL NULL means no value was seen.
\set ON_ERROR_STOP on
\if :{?mastra_schema}
\else
  \set mastra_schema mastra
\endif

WITH inference AS (
    SELECT
        "startedAt"::date AS utc_day,
        "endedAt" IS NOT NULL AS closed,
        outcome,
        NULLIF(attributes->>'provider', '') AS sdk_provider,
        NULLIF(attributes->>'responseModel', '') AS response_model,
        NULLIF(attributes->>'model', '') AS requested_model,
        (attributes #> '{usage,inputTokens}')::text AS input_value,
        (attributes #> '{usage,outputTokens}')::text AS output_value,
        (attributes #> '{usage,inputDetails,cacheRead}')::text AS cache_read_value
    FROM :"mastra_schema".mastra_ai_spans
    WHERE "spanType" = 'model_inference'
      -- Mastra writes UTC to its indexed, timezone-naive legacy startedAt.
      AND "startedAt" >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date - 6
      AND "startedAt" < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
), counts AS (
    SELECT
        utc_day,
        closed,
        outcome,
        sdk_provider,
        requested_model,
        response_model,
        CASE WHEN closed AND input_value ~ '^[0-9]+$' THEN input_value::numeric END AS input_tokens,
        CASE WHEN closed AND output_value ~ '^[0-9]+$' THEN output_value::numeric END AS output_tokens,
        CASE WHEN closed AND cache_read_value ~ '^[0-9]+$' THEN cache_read_value::numeric END AS cache_read_tokens
    FROM inference
)
SELECT
    utc_day,
    sdk_provider,
    requested_model,
    response_model,
    COUNT(*) AS inference_spans,
    COUNT(*) FILTER (WHERE NOT closed) AS open_spans,
    COUNT(*) FILTER (WHERE closed) AS closed_spans,
    COUNT(*) FILTER (WHERE closed AND outcome = 'success') AS successful_spans,
    COUNT(*) FILTER (WHERE closed AND outcome = 'success' AND (input_tokens IS NULL OR output_tokens IS NULL)) AS successful_missing_counts,
    COUNT(*) FILTER (WHERE closed AND outcome = 'interrupted' AND (input_tokens IS NULL OR output_tokens IS NULL)) AS interrupted_missing_counts,
    COUNT(*) FILTER (WHERE closed AND input_tokens IS NULL AND output_tokens IS NULL) AS missing_both,
    COUNT(*) FILTER (WHERE (input_tokens IS NULL) <> (output_tokens IS NULL)) AS missing_one,
    COUNT(*) FILTER (WHERE input_tokens = 0 AND output_tokens = 0) AS both_zero,
    ROUND(100.0 * COUNT(*) FILTER (WHERE input_tokens IS NOT NULL AND output_tokens IS NOT NULL)
        / NULLIF(COUNT(*) FILTER (WHERE closed), 0), 1) AS closed_both_fields_pct,
    SUM(input_tokens) AS observed_input_tokens,
    SUM(output_tokens) AS observed_output_tokens,
    -- Cache reads are a subset of input. Keep their coverage and subtotal separate.
    COUNT(cache_read_tokens) AS spans_with_cache_read,
    SUM(cache_read_tokens) AS observed_cache_read_tokens
FROM counts
GROUP BY utc_day, sdk_provider, requested_model, response_model
ORDER BY utc_day DESC, sdk_provider, requested_model, response_model;
