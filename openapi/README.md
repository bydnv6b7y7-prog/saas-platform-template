# OpenAPI 3.0.3 Contract (Native iOS & REST Clients)

Full integration guide (Swift 6 setup, `Origin` middleware, `.iso8601WithFractionalSeconds`, AG-UI SSE streaming, zero-base64 attachments, and adding product REST routes):
- English: [`docs/native-ios-api.md`](../docs/native-ios-api.md)
- 简体中文：[`docs/native-ios-api.zh-CN.md`](../docs/native-ios-api.zh-CN.md)

[`openapi.yaml`](./openapi.yaml) is generated directly from the live `@hono/zod-openapi` route definitions in [`apps/server/src/openapi/document.ts`](../apps/server/src/openapi/document.ts). Do not edit `openapi.yaml` by hand.

## Regenerating & Drift Check

```bash
bun run openapi:export   # Regenerate openapi/openapi.yaml
bun run openapi:check    # Verify committed spec matches live routes (CI / pre-release)
```

`apps/server/src/openapi/openapi.test.ts` also fails `bun run test` if `openapi/openapi.yaml` drifts from the live routes or introduces OpenAPI 3.1-only constructs incompatible with `swift-openapi-generator`.

## Consuming with Apple `swift-openapi-generator`

1. Copy `openapi/openapi.yaml` into your Swift target alongside `openapi-generator-config.yaml`:

```yaml
generate:
  - types
  - client
accessModifier: public
```

2. Initialize the generated `Client` with `swift-openapi-urlsession` (`URLSessionTransport`) on your shared `URLSessionConfiguration.default` (`HTTPCookieStorage.shared`) **and** `.iso8601WithFractionalSeconds` (server timestamps come from JavaScript `Date.toISOString()` and include `.000Z`, which `OpenAPIRuntime`'s default `.iso8601` transcoder rejects):

```swift
let client = Client(
    serverURL: apiBaseURL,
    configuration: .init(dateTranscoder: .iso8601WithFractionalSeconds),
    transport: URLSessionTransport(configuration: .init(session: sharedCookieSession)),
    middlewares: [OriginHeaderMiddleware(origin: apiOrigin)]
)
```

3. Attach a small `ClientMiddleware` that adds the API/auth origin in the `Origin` header on mutating methods (`POST`, `PATCH`, `DELETE`), matching [`docs/native-ios-auth.md`](../docs/native-ios-auth.md).
4. Upload attachment bytes directly to the returned presigned `PUT` URL using an ephemeral `URLSession` (`upload(for:fromFile:)` without cookies), then call the matching confirm endpoint. Send the message or save the note within one hour of first confirmation. If an abandoned upload expires, reserve and upload it again.
5. Cache downloaded chat attachments from `GET /api/assistant/attachments/{id}` by attachment UUID rather than the short-lived `302` redirect URL.

## Intentionally Outside OpenAPI

- **AI Chat Streaming (AG-UI SSE)**: `POST /api/copilotkit/agent/assistant/{run,connect,stop/:runId}` — consume directly over native `URLSession.bytes(for:)` with an incremental UTF-8 line buffer.
- **Better Auth**: `/api/auth/*` and `/api/auth/app-store/*` — see [`docs/native-ios-auth.md`](../docs/native-ios-auth.md) and [`docs/app-store-subscriptions.md`](../docs/app-store-subscriptions.md).
