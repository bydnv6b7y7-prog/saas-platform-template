# Account deletion

**English** | [简体中文](account-deletion.zh-CN.md)

Updated: 2026-12-12. Implements App Store guideline 5.1.1(v): an app that
supports account creation must let people delete their account.

## Contract

| | |
| --- | --- |
| Endpoint | `POST /api/auth/account/delete` (Better Auth plugin `account-deletion`, `packages/auth/src/account-deletion.ts`) |
| Body | `{ "email": "<account email>" }` — trimmed/lowercased by the server |
| Auth | Cookie session (`sessionMiddleware`); Better Auth origin/CSRF checks apply |
| Identity confirmation | The typed email must equal the session user's email, or `400 EMAIL_CONFIRMATION_MISMATCH`. The client-side "type your email" dialog is UX, not the security boundary |
| Rate limit | 5 requests / 60 s per client |
| Response | `{ "success": true, "scheduled": 1, "unconfirmed": 0 }` with the session cookie cleared (`Cache-Control: no-store`) |
| Admin parity | `/admin/remove-user` runs the same routine (`createAdminAccess(…, { onDeleteUser })`); stock behavior is preserved when the option is omitted |
| Web UI | `/account/delete` (account menu → Delete account) — also the deep-link target for the native iOS app |

## Semantics

`success` means the local account has been permanently deleted. The example counts above cover Stripe only. `scheduled` counts subscriptions confirmed to stop at period end by this request. `unconfirmed` counts outstanding card subscriptions or Checkouts. Neither count covers Apple, PostHog or assistant cleanup. Impersonated sessions cannot delete accounts.

1. Lock the account, recheck identity and permissions, capture subscriptions and write restricted `cleanup_review` tasks in one transaction. Remove email verification records, hashed usage buckets, impersonations initiated by the user and the user row. An admin deletion writes its success audit in the same transaction. A rollback sends no external requests.
2. After commit, request cancellation for each eligible card subscription, invoke the registered assistant cleanup hook and request PostHog person and event deletion when configured. Failures leave the account deleted and open tasks visible in Operations. Send confirmation email on a best-effort basis. Self-service deletion clears the session cookie.
3. Configure both `POSTHOG_PERSONAL_API_KEY` and `POSTHOG_PROJECT_ID` for deletion. Keep the delete key separate from the ingestion token and the reporting key. After acceptance, allow at least 24 hours before checking the UUID, completion time and whether the identity has reappeared.
4. Run `bun run admin:review-cleanup` periodically. It reads remote status and updates local tasks. Verified tasks lose their direct references and are kept for 30 days. After 30 days unresolved tasks lose sensitive references and remain marked expired for manual review. Investigate assistant cleanup failures separately. See [operations and recovery](./admin-implementation.zh-CN.md) (Chinese).

The assistant checks that the account still exists when admitting a run. Each run stores a one-way owner digest so cleanup can also find interrupted first messages that never created a memory thread. A live run or an error clearing replay or memory leaves an open review task. Check it after the run ends and before its recovery reference expires.

## Deleted vs retained

| Deleted (cascade or explicit) | Retained by design |
| --- | --- |
| `user`, `session`, `account` | `subscription` (Stripe ledger; webhooks are authoritative) |
| `verification` rows for the email | `iap_account` / `iap_subscription` rows — detached ownership records; `claimed_at` preserved (ownership rule) |
| — | `iap_ownership_audit`, `iap_admin_action`, `runtime_settings_audit`, `app_client_config_audit` (plain-text actor IDs) |
| `usage_buckets` rows for the user's hash | |
| The user's uploads (`stored_object`): `user_id` set NULL, objects and rows deleted at the next hourly clean-up ([object storage](./object-storage.md)) | |
| Mastra threads, messages, state and working memory after successful cleanup | |
| `app_feedback` sent while signed in; its R2 screenshot at the next hourly clean-up | `app_feedback` sent while signed out — never linked to an account ([app feedback](./app-feedback-rating.md)) |
| PostHog person + events (once verified) | |

Registration and report entries keep their facts with a null user foreign key. Stripe subscriptions, pack orders, credit ledgers, provider references and some audit records can still contain identifiers. Set appropriate access limits and retention periods.

## Subscriptions on deletion

- **Stripe** checks `active`, `trialing`, `past_due`, `incomplete`, `unpaid` and `paused` rows without a scheduled cancellation. Request a period-end stop only for identified subscriptions. Pending Checkouts await signed events matching the original owner, customer and environment. When `unconfirmed` is positive, prompt the user to contact support and verify the renewal status. Deletion does not issue a refund.
- **Apple** requires the user to stop renewals in App Store subscriptions. The page and confirmation email both include a reminder.

## Tests

- Unit: `packages/auth/src/account-deletion.test.ts` (verification identifier
  set, usage-hash fixed vectors, PostHog request shape).
- Integration (dedicated database only):
  `ACCOUNT_DELETION_TEST_DATABASE_URL=postgres://…127.0.0.1/northwind_account_deletion_test bun test packages/auth/src/account-deletion.postgres.test.ts`
- Web: `apps/web/src/lib/account.test.ts` (request shape + error mapping).

## Native iOS integration

Post the signed-in user's email with the shared cookie jar, or deep-link to
`https://<web-origin>/account/delete`. Apple authorization-code token
revocation stays a separate reviewed flow (see
[native iOS auth](./native-ios-auth.md)).
