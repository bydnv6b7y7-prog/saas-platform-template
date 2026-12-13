-- PostHog SQL endpoint admin_growth_v1. Use a dedicated production project with UTC reporting.
-- Variables are Text from_day, to_day, core_event and Number definition.
-- No identifiable data leaves the endpoint. Keep the literal event and version pinned to this definition.
WITH observed AS (
    SELECT person_id, event, toTimeZone(timestamp, 'UTC') AS ts,
        toDate(toTimeZone(timestamp, 'UTC')) AS event_day,
        event = '$pageview' AS seen,
        event = 'user_signed_up' AND properties.event_source = 'auth_database_hook'
            AND properties.signup_platform = 'web' AS joined,
        event = 'note_created' AND toString(properties.definition_version) = '1'
            AND properties.source IN ('page', 'assistant') AS acted,
        properties.$pathname = '/pricing' AS priced,
        toString(properties.observable_at_signup) IN ('true', '1') AS eligible,
        lower(ifNull(toString(properties.$referring_domain), '')) AS referring,
        lower(ifNull(toString(properties.utm_source), '')) AS campaign,
        toString(properties.plan) AS plan_code,
        toString(properties.product) AS paid_product,
        event = 'payment_succeeded' AND properties.channel = 'subscription'
            AND properties.event_source = 'stripe_webhook' AND properties.purchase_type = 'initial' AS initial_payment
    FROM events
    WHERE event IN ('$pageview', 'user_signed_up', 'note_created', 'billing_checkout_started', 'payment_succeeded')
      AND timestamp < now() AND person_id IS NOT NULL
), coverage AS (
    SELECT addDays(min(event_day), 1) AS begins, subtractDays(max(event_day), 1) AS through_day
    FROM observed WHERE seen
), people AS (
    SELECT person_id,
        minIf(ts, seen AND event_day >= toDate({variables.from_day})) AS visit_time,
        minIf(ts, joined) AS signup_time,
        minIf(ts, joined AND eligible) AS eligible_time,
        minIf(ts, acted) AS activation_time,
        groupUniqArrayIf(event_day, acted) AS action_days,
        minIf(ts, seen AND priced AND event_day >= toDate({variables.from_day})) AS price_time,
        groupArrayIf(ts, event = 'billing_checkout_started') AS checkout_times,
        minIf(ts, event = 'billing_checkout_started' AND event_day >= toDate({variables.from_day})) AS checkout_time,
        argMinIf(ifNull(plan_code, ''), ts, event = 'billing_checkout_started' AND event_day >= toDate({variables.from_day})) AS first_plan,
        groupArrayIf(tuple(ts, ifNull(paid_product, '')), initial_payment) AS payments,
        argMinIf(multiIf(
            campaign IN ('google', 'bing', 'duckduckgo', 'baidu') OR
                referring IN ('google.com', 'www.google.com', 'bing.com', 'www.bing.com', 'duckduckgo.com', 'www.baidu.com'), 'search',
            campaign IN ('x', 'twitter', 'linkedin', 'facebook', 'instagram', 'reddit') OR
                referring IN ('x.com', 't.co', 'twitter.com', 'www.linkedin.com', 'www.facebook.com', 'www.instagram.com', 'www.reddit.com'), 'social',
            referring = '$direct' AND campaign = '', 'direct',
            referring NOT IN ('', '$direct'), 'referral', 'unknown'
        ), ts, seen) AS first_source
    FROM observed
    GROUP BY person_id
), cohorts AS (
    SELECT people.*, begins, through_day,
        toDate({variables.from_day}) AS start_day,
        least(through_day, toDate({variables.to_day})) AS end_day,
        toDate(activation_time) AS first_day,
        toDate(visit_time) BETWEEN start_day AND end_day AS visitor,
        visitor AND addDays(toDate(visit_time), 7) <= through_day AS mature_visitor,
        toDate(eligible_time) BETWEEN start_day AND end_day AND addDays(toDate(eligible_time), 1) <= through_day AS mature_signup,
        first_day BETWEEN start_day AND end_day AS activated,
        toDate(price_time) BETWEEN start_day AND end_day AND addDays(toDate(price_time), 7) <= through_day AS mature_price,
        toDate(checkout_time) BETWEEN start_day AND end_day AND addDays(toDate(checkout_time), 7) <= through_day AS mature_checkout
    FROM people CROSS JOIN coverage
), measures AS (
    SELECT through_day, arrayJoin([
        tuple('dau', countIf(has(action_days, end_day)), NULL, end_day),
        tuple('wau', countIf(arrayExists(d -> d BETWEEN subtractDays(end_day, 6) AND end_day, action_days)), NULL, subtractDays(end_day, 6)),
        tuple('mau', countIf(arrayExists(d -> d BETWEEN subtractDays(end_day, 29) AND end_day, action_days)), NULL, subtractDays(end_day, 29)),
        tuple('visitors_7d', countIf(mature_visitor AND signup_time >= visit_time AND signup_time < addSeconds(visit_time, 604800)),
            countIf(mature_visitor), start_day),
        tuple('activation_24h', countIf(mature_signup AND activation_time >= eligible_time AND activation_time < addSeconds(eligible_time, 86400)),
            countIf(mature_signup), start_day),
        tuple('d1', countIf(activated AND addDays(first_day, 1) <= through_day AND has(action_days, addDays(first_day, 1))),
            countIf(activated AND addDays(first_day, 1) <= through_day), start_day),
        tuple('d7', countIf(activated AND addDays(first_day, 7) <= through_day AND has(action_days, addDays(first_day, 7))),
            countIf(activated AND addDays(first_day, 7) <= through_day), start_day),
        tuple('d30', countIf(activated AND addDays(first_day, 30) <= through_day AND has(action_days, addDays(first_day, 30))),
            countIf(activated AND addDays(first_day, 30) <= through_day), start_day),
        tuple('pricing_to_checkout', countIf(mature_price AND arrayExists(t -> t >= price_time AND t < addSeconds(price_time, 604800), checkout_times)),
            countIf(mature_price), start_day),
        tuple('checkout_then_paid', countIf(mature_checkout AND first_plan != '' AND arrayExists(p ->
            tupleElement(p, 1) >= checkout_time AND tupleElement(p, 1) < addSeconds(checkout_time, 604800)
            AND tupleElement(p, 2) = first_plan, payments)), countIf(mature_checkout), start_day),
        tuple('direct', countIf(visitor AND first_source = 'direct'), NULL, start_day),
        tuple('search', countIf(visitor AND first_source = 'search'), NULL, start_day),
        tuple('social', countIf(visitor AND first_source = 'social'), NULL, start_day),
        tuple('referral', countIf(visitor AND first_source = 'referral'), NULL, start_day),
        tuple('unknown', countIf(visitor AND first_source = 'unknown'), NULL, start_day)
    ]) AS item, begins
    FROM cohorts
    WHERE through_day >= start_day
    GROUP BY through_day, begins, start_day, end_day
)
SELECT tupleElement(item, 1) AS metric, tupleElement(item, 2) AS successes, tupleElement(item, 3) AS denominator,
       toString(toDate({variables.from_day})) AS range_start, toString(toDate({variables.to_day})) AS range_end,
       toString(through_day) AS covered_through, 'note_created' AS action_name, 1 AS action_version
FROM measures
WHERE tupleElement(item, 4) >= begins AND {variables.core_event} = 'note_created' AND {variables.definition} = 1
