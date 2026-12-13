# PostHog analytics and attribution

**English** | [简体中文](analytics.zh-CN.md)

PostHog is the analytics destination for browser behavior, acquisition attribution, signup, and subscription conversion. Browser and server events use the same project token and the same Better Auth `user.id` after identification.

## Source-of-truth invariants

| Concern | Source of truth | Persistence and timing |
| --- | --- | --- |
| Browser privacy policy | Server-resolved `opt_in` / `opt_out` policy from trusted `CF-IPCountry`; explicit deployment mode and unknown countries fail closed to `opt_in` | The browser receives only the policy class, never the country. The strict-country list is runtime-configurable and must be reviewed by product/legal. |
| Browser preference | `northwind.analytics-consent.v1` in local storage, overridden by GPC/DNT | An explicit choice always overrides the regional default. In `opt_in`, `pending` sends nothing; in `opt_out`, `pending` permits capture. `denied` and browser privacy signals always send nothing. Withdrawal stops capture and clears the PostHog browser identity. |
| Anonymous acquisition | `posthog-js` browser identity | UTM/referrer properties persist in PostHog browser storage only while analytics is enabled and before authentication. Activity collected while disabled is neither sent nor replayed later. |
| Approximate geography | Browser requests may be enriched by PostHog; server events set `disableGeoip: true`; the PostHog project owns raw-IP discard | Derived browser geography may be retained for analysis, but the raw client address must be discarded at ingestion. Enabling discard is prospective and does not delete historical IP data. |
| Account identity | Better Auth `user.id` | `identify(user.id)` merges pre-login browser activity; logout calls `reset()`. Email is never the distinct ID. |
| Signup | Better Auth user-create database hook | `user_signed_up` | Auth server | `auth_method`, `signup_platform`, `observable_at_signup`, `event_source` |
| `note_created` | Successful Web save | `definition_version`, `source`, `has_attachment`. Page and confirmed assistant saves share the same contract. |
| `payment_succeeded` | Payment verifier | `channel`, `product`, `event_source`, `purchase_type`. Identifiable verified positive payments use the event time and a deterministic deduplication ID. |
| Checkout intent | Pricing action in the browser | `billing_checkout_started` means the authenticated client requested Hosted Checkout; it is not revenue. |
| Subscription activation | Verified Stripe webhook through Better Auth | `subscription_started` is emitted only after Stripe confirms the subscription. Stripe event time and a deterministic UUID make webhook retries idempotent. |
| Cancellation / end | Verified Stripe webhook through Better Auth | Scheduled cancellation and actual subscription end remain separate events. |

Analytics failures never fail authentication, billing projection, or Stripe webhook handling. PostHog is a downstream observer, not an authorization or billing authority.

## Event contract

The shared type contract lives in `packages/analytics/src/index.ts`. A product adds its own events by declaration merging into `ProductAnalyticsEvents` from its own code (`apps/web/src/product/analytics.ts`), so they are typed like platform events without the platform naming them.

| Event | Owner | Important properties |
| --- | --- | --- |
| `user_signed_up` | Auth server | `auth_method` |
| `assistant_opened` | Web | `source`, sanitized `path` |
| `billing_interval_selected` | Web | `billing_interval` |
| `billing_checkout_started` | Web | plan, interval, USD amount in cents |
| `billing_checkout_failed` | Web | bounded failure category; never a raw error message |
| `subscription_started` | Stripe webhook | plan, interval, status, catalog price in minor units, currency |
| `subscription_cancel_scheduled` | Stripe webhook | plan, interval, status |
| `subscription_ended` | Stripe webhook | plan, interval, status |

Browser capture requires the effective policy to allow it. The browser filters paths and campaign fields, suppresses product events in Admin, staff and impersonated sessions, and resets identity on logout or withdrawal. Autocapture, replay and generic error capture stay off. Keep query strings, email, content, raw errors and payment references out of analytics.

Server business events have a separate policy. Production capture checks the current account and staff role and pauses during deletion. Browser preferences govern device analytics. The signup observability signal determines activation eligibility only. Explain both forms of processing in the privacy notice.

## Regional policy

`ANALYTICS_PRIVACY_MODE` is a server-only runtime setting for the web process:

- `opt_in` (safe default): analytics stays off until the visitor allows it.
- `opt_out`: analytics starts enabled, with GPC/DNT and the persistent privacy control able to disable it.
- `geo`: the server reads Cloudflare's `CF-IPCountry`. Countries in `ANALYTICS_OPT_IN_COUNTRIES` use `opt_in`; all other valid countries use `opt_out`. Missing, `XX`, or malformed values use `opt_in`.

The default strict list is EEA + UK + Switzerland + Canada and is a conservative engineering baseline, not an exhaustive legal conclusion. Product/legal owns changes to `ANALYTICS_OPT_IN_COUNTRIES`. A partially invalid override is rejected rather than silently weakening the strict list; the root loader then falls back to `opt_in`. The policy is resolved once per loaded document; a full reload re-evaluates it without adding a policy request to every client-side route transition. Production may use `geo` only while Cloudflare IP Geolocation is enabled and the origin accepts web traffic only from trusted Cloudflare paths; otherwise use `opt_in`. Responses vary on `CF-IPCountry`, and PostHog never receives the country value from this policy resolver.

## Configuration

Use the same US Cloud project token in both runtimes:

```dotenv
# apps/web/.env or Web image build arguments
VITE_POSTHOG_PROJECT_TOKEN=phc_xxx
VITE_POSTHOG_HOST=https://ingest.northwind.dev

# apps/server/.env or API runtime environment
POSTHOG_PROJECT_TOKEN=phc_xxx
POSTHOG_HOST=https://us.i.posthog.com
```

Browser events use the first-party Cloudflare Worker as `api_host`; the SDK keeps `ui_host=https://us.posthog.com` so links, the toolbar, and replay tooling remain associated with the US Cloud project. The Worker must forward the trusted Cloudflare client address as `X-Forwarded-For` so PostHog derives user geography rather than proxy geography, strip inbound cookies, and preserve the documented `/static/*`, `/array/*`, and API routing behavior. Server events bypass the Worker and go directly to the US ingestion host. The two runtimes share a project token and identity contract, but intentionally do not share an ingestion host.

The template allows PostHog to be disabled. If `REQUIRED_INTEGRATIONS` includes `posthog`, configure both runtime tokens and the intended hosts. Re-provision after server changes and rebuild the Web image after browser changes. Ingestion failures must leave signup, payment and product use available. Review the processing agreement, project region, retention and raw-IP discard settings before collecting production data.

## Admin growth metrics

Follow the [Admin setup guide](./admin-implementation.zh-CN.md) (Chinese) for the UTC `admin_growth_v1` endpoint and read-only credentials. Report visitors, 24-hour activation, activity, retention and attribution for the observable sample separately from local account totals. Update the definition version, query and fixtures together when changing the core action. Use separate credentials for [person and event deletion](./account-deletion.md).

`list_price_minor` describes the catalog. Checkout and subscription activation measure behavior. `payment_succeeded` supports funnel analysis. Sales, refunds and net totals come from Stripe reconciliation and the Apple Subscriber Report. Reporting jobs never replay analytics events.

Official references: [JavaScript Web SDK](https://posthog.com/docs/libraries/js), [Cloudflare reverse proxy](https://posthog.com/docs/advanced/proxy/cloudflare), [discarding IP addresses at project level](https://posthog.com/docs/privacy/data-storage#discarding-ip-addresses-at-project-level), [identifying users](https://posthog.com/docs/getting-started/identify-users), [UTM segmentation](https://posthog.com/docs/data/utm-segmentation), [Node.js SDK](https://posthog.com/docs/libraries/node), and [event deduplication](https://posthog.com/docs/data/events#event-deduplication).
