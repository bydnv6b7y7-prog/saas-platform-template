# Mastra + CopilotKit assistant

**English** | [简体中文](ai-assistant.zh-CN.md)

> The template assistant helps signed-in users work with their notes.

## Architecture

```text
signed-in React user
  → floating Northwind AI orb
  → responsive CopilotKit Sidebar sidecar (multi-route client, credentials included)
  → existing Hono API /api/copilotkit/*
  → CopilotRuntime v2
  → @ag-ui/mastra local agent bridge
  → Mastra agent + notes tools + notes-workflow skill
  → user-scoped notes repository + selected Mastra model provider
  → PostgreSQL schema: mastra
      ├─ Mastra threads, messages, and traces
      └─ AG-UI runs and append-only protocol events
```

There is no second AI server. The existing Bun/Hono process owns the runtime, and the existing
PostgreSQL pool is shared with `PostgresStore`. CopilotKit uses its multi-route AG-UI transport;
the UI selects `assistant` explicitly.

### Conversation history contract

History has three deliberately separate responsibilities:

1. **Conversation history** — Mastra Memory stores each thread and its messages.
2. **Model context** — the notes agent configures Mastra Memory with `lastMessages: 16` and
   semantic recall disabled.
3. **UI replay projection** — append-only AG-UI run/events reproduce streaming, tool, interrupt,
   and terminal states after reconnect. They are transport state, not an additional source of
   model memory.

This follows Mastra's [message-history model](https://mastra.ai/docs/memory/message-history) and
AG-UI's [event protocol](https://docs.ag-ui.com/concepts/events): durable messages answer “what was
said,” while ordered lifecycle events answer “how this run should be rendered and resumed.”

The server derives `resourceId` from the Better Auth session and scopes AG-UI replay to the
authenticated user and thread.

Deleting a conversation is a hard, owner-scoped lifecycle operation: the API first removes its
derived AG-UI runs/events (events cascade from runs), then calls Mastra `memory.deleteThread()` to
remove the thread and its messages. Active runs return `409`; cleanup is
retryable if storage is temporarily unavailable. Archive is intentionally not aliased to delete—an
archive/recovery state will be added only when the product exposes a real recovery lifecycle.

The server lockfile resolves Mastra Core 1.86.0, `@ag-ui/mastra` 2.1.0, AG-UI Core/Client 1.0.5,
and CopilotKit Runtime 1.90.2. The adapter copies the server's request context for each run and
resume. The product keeps assistant instructions on the server with `runGuidance: false`.

## Notes workflow skill

The notes agent registers one instruction-only skill through Mastra's `Agent.skills`. Its
version-controlled Markdown file contains the skill name, description, and instructions. The
server bundles the Markdown as text. Mastra shows the model the catalog entry and lets it call
`skill` to load the instructions when a request involves notes. This registration requires no
Mastra workspace or filesystem tools. [Notes workflow](../apps/server/src/product/skills/notes-workflow/SKILL.md) · [Product agent](../apps/server/src/product/index.ts) · [Mastra agent skills](https://mastra.ai/docs/skills) · [Agent Skills specification](https://agentskills.io/specification)

To add another instruction-only skill, create `apps/server/src/product/skills/<name>/SKILL.md`.
Set its frontmatter `name` to the directory name and describe when it applies in `description`.
Import the Markdown as text in the product agent and add `bundledSkill("<name>", markdown)` to its `skills` array.
The helper validates the file with Mastra before registering it. [Registration helper](../apps/server/src/mastra/bundled-skill.ts)

- To read notes, `listNotes` queries the current session user's notes, newest first. The tool
  returns titles, short excerpts and attachment indicators.
- To create a note, `createNote` presents a draft. **Save note** calls the authenticated
  `notes.create` mutation. **Discard** closes the draft without writing. The assistant can report
  a saved note once the tool returns `ok: true`. [Note tools in the UI](../apps/web/src/product/notes/assistant.tsx) · [Notes API](../packages/product/src/routers/notes.ts)

## Implemented capabilities

- Full AG-UI bridge through `@ag-ui/mastra`: run, streamed text, tool, state, interrupt, stop, and
  reconnect lifecycles stay on CopilotKit's protocol-native multi-route transport. Internal
  reasoning is deliberately excluded from the product stream (see Security below).
- The signed-in Web Shell resolves Assistant Usage first and then lazy-loads `CopilotSidebar`.
  The user opens it from a contextual floating orb. Desktop width is 360–520px (420px default),
  resizable by pointer or keyboard and persisted locally; below 1100px the same surface is a
  full-screen dialog with focus trapping, Escape dismissal, and background inertness.
- The visible run stage is reduced only from events for the current AG-UI run. Replayed history is
  ignored. The stage disappears on the first visible text or a
  matching terminal event. There are no timers, percentages, or synthetic progress states.
- Mastra Observability exports model and tool traces to PostgreSQL.
- Model selection supports native DeepSeek, the OpenRouter gateway, and the existing
  OpenAI-compatible path without extra provider SDKs or implicit failover.
- Completed and in-flight AG-UI events are append-only and replayable across reconnects or API
  instances. A renewable PostgreSQL lease permits one active run per thread, propagates stop, and
  terminalizes an expired process-owned run as interrupted.
- Every signed-in user can open the in-sidecar History drawer, page 20 owner-scoped Mastra threads
  at a time, restore the full AG-UI stream, or start a lazily created conversation. The first
  completed answer saves a normalized title from the first user message; no title model call is
  made.
- The server validates application request context with Zod. The browser supplies the current
  page path, and the authenticated session supplies the resource ID used for note access.
- Access is resolved server-side as Admin, Stripe subscription, or Free. Admin accounts receive
  Pro limits without a synthetic subscription; subscribed accounts are authorized only from the
  webhook-synchronized projection. Each logical user request reserves its five-minute and UTC-day
  buckets before model spend and refunds both on failed handoff, cancellation, or failure. A verified
  frontend-tool follow-up continues that request without consuming a second quota unit.

## Security and product boundaries

- Every runtime request requires a valid Better Auth session.
- Runner storage keys are non-reversible hashes namespaced by authenticated user. PostgreSQL leases
  serialize one run per thread, propagate stop requests across instances, and recover an unfinished
  stream after process loss. Generic local thread-listing and clearing endpoints are not exposed.
- Authorization, Cookie, and all `x-*` headers are denied at the model-forwarding boundary.
- DeepSeek thinking is disabled at the provider boundary. Reasoning/thinking AG-UI events from any
  provider are filtered before both browser delivery and chat-event persistence; verified product
  stages replace private chain-of-thought.
- CopilotKit anonymous telemetry is disabled; product traces stay in the configured Mastra store.
- Provider API keys come only from the API process environment. They never enter the product
  database, AG-UI state, Mastra RequestContext, trace metadata, logs, Web bundles, or responses.
- Client-facing generic memory proxy routes are disabled.
- `GET /api/assistant/threads`, `PATCH /api/assistant/threads/:threadId`, and
  `DELETE /api/assistant/threads/:threadId` require authentication, filter or validate Mastra
  `resourceId` against the session user, return 404 for a foreign thread, and expose only sanitized
  thread DTOs. Delete also clears the matching user-scoped AG-UI replay projection. Search and
  archive are not exposed.

## Usage configuration

Free / Pro limits are maintained at Admin → Settings (`/admin/config`), with a persisted
snapshot and before/after audit history. New requests read the latest limits; running requests
keep their original reservation and existing usage is never reset by a settings change.
See [configuration ownership and migration](./configuration.md). Provider, model, and credentials
remain deployment configuration.

## Provider configuration

Provider choice, model id, and credential are server deployment configuration. There is no
in-product credential editor or runtime database override. Put the selected provider key in
Dokploy or another deployment secret store and inject it only into the API process:

```dotenv
# Direct DeepSeek
COPILOT_MODEL_PROVIDER=deepseek
COPILOT_MODEL=deepseek-v4-flash
DEEPSEEK_API_KEY=sk-...

# Or OpenRouter; model is the upstream provider/model id
# COPILOT_MODEL_PROVIDER=openrouter
# COPILOT_MODEL=openai/gpt-5-mini
# OPENROUTER_API_KEY=sk-or-v1-...

# Or retain the existing OpenAI-compatible path
# COPILOT_MODEL_PROVIDER=openai-compatible
# COPILOT_MODEL=gpt-5-mini
# LLM_API_KEY=sk-...
# LLM_BASE_URL=https://example.com/v1
```

`COPILOT_MODEL` also accepts the full Mastra id, such as `deepseek/deepseek-v4-flash` or
`openrouter/deepseek/deepseek-v4-flash`. Provider choice is explicit: credentials from another
provider are never used as fallback. The notes assistant requires a model
that supports tool calling. Check Mastra's current
[DeepSeek models](https://mastra.ai/models/providers/deepseek) and
[OpenRouter gateway](https://mastra.ai/models/gateways/openrouter) registries before changing it.

## Setup

1. Configure `COPILOT_MODEL_PROVIDER`, optional `COPILOT_MODEL`, and the matching credential in
   `apps/server/.env` or the Dokploy deployment secret.
2. Apply the reviewed database migrations, then the Mastra-owned schema:

   ```bash
   bun run db:migrate
   ```

For Dokploy, put the values in the ignored `.env.dokploy.local` deployment-secret file and rerun
`bun run scripts/dokploy-provision.ts`. Only the API container receives the selected provider key;
the migration, ingestion, and Web containers do not.

## Rotation

Create a new provider key, update the API deployment secret, redeploy the API, verify `/readyz`
and a real assistant request, then revoke the old key at the provider. Provider/model changes use
the same redeploy path. There is intentionally no hot database override or silent fallback.

The release migration runner creates the AG-UI event tables and then creates or updates the
Mastra-owned tables before the API deploy. Runtime storage uses `disableInit: true`, so the API
never performs DDL. `/readyz` requires both storage layers plus the selected model configuration;
its response reports only the non-secret provider and model ids.

## Operational checks

- `/internal/metrics` exposes `app_copilot_configured` without credential values.
- The CopilotKit runner uses the shared PostgreSQL pool; it does not create a SQLite file or make an
  API container stateful. In-flight events are persisted before lease completion so another API
  instance can replay them.
- Mastra shutdown is awaited before the shared PostgreSQL pool closes, so buffered traces flush.
- An unauthenticated `/api/copilotkit/*` request must return `401`.
- With the selected environment configuration missing or inconsistent, the runtime fails closed
  with `503` and does not expose credential material.

The deployment policy follows OWASP guidance on least privilege and secret lifecycle management:
[Secrets Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html).
