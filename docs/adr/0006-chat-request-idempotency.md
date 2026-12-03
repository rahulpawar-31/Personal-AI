# Chat request identity and conservative effect replay

## Decision

The browser creates a new `requestId` for each deliberate chat submission and
keeps the exact message, history and engine with that identity. A failed transport
or client timeout offers **Retry previous request**, including after a reload.
Retries reuse the identity and payload; a new submission always uses a new ID.

Both chat routes atomically claim `(authenticated user_id, request_id)` in
`chat_requests` before classification, tool calls or credential lookup. PostgreSQL
is the production arbiter across replicas. Reuse with different content or a
different chat engine returns `409 REQUEST_ID_CONFLICT`. Concurrent duplicates
return `409 REQUEST_IN_PROGRESS`, and a completed request replays its persisted
terminal answer without calling a model or executing any intent again. Classic
chat replays a final SSE event instead of replaying individual tokens.

Terminal responses are encrypted with the existing credential cipher because
answers can contain personal data. Only a request-content hash is stored beside
the encrypted payload. Existing account deletion cascades PostgreSQL claims.
The JSON adapter is for one development process, uses restrictive file permissions
and atomic rename, and fails closed on corrupt data. It does not coordinate
multiple development processes. The runtime files are gitignored.

Within one logical request, equal intent/parameter combinations share one promise,
independent of provider-specific tool-call IDs. This deliberately coalesces two
identical writes in the same message; ask for genuinely distinct work separately.
Read-only results are reused as the request's snapshot. Different deliberate
human submissions are independent even if their text is identical.

A whole-agent retry can generate different write arguments, so automatic provider
fallback is allowed only before any effectful intent starts, including creation of
a Pending Action. After that boundary, interruption returns deterministic receipts
for the work already attempted instead of asking another model to re-plan it.
An aborted attempt cannot start a new tool invocation later. Drafts stay immediate
under ADR-0004; sends and other protected writes still require Pending Action approval.

## Failure and recovery behavior

- Claims are never released for automatic retry. A server crash or result-save
  failure can occur after the external service committed an effect.
- A processing claim older than five minutes returns `REQUEST_OUTCOME_UNKNOWN`.
  This changes its explanation, not its eligibility to execute.
- Unknown results instruct the user to inspect Pending Actions and the connected
  service before creating separate work. There is no blind retry or automatic
  reconciliation against providers that lack idempotency support.
- A terminal provider error is replayed too. To deliberately try new work after
  inspecting any effects, send a new submission with a new identity.
- Legacy API callers omitting `requestId` get a server-generated identity and do
  not receive cross-request deduplication. API integrations must retain and reuse
  a supplied ID for transport retries. IDs accept 16–128 alphanumeric, `_` or `-`
  characters; the shipped browser uses `crypto.randomUUID()`.

## Operational scope

The migration is additive and runs in `initDB()`. Deploy schema-capable server
code before relying on the browser retry behavior. No external queue or new
service is needed. This protects chat submissions and their tool execution, not
unrelated direct email/task/calendar endpoints. Approval recovery is a separate
state machine and retains its own atomic claim.

Keep request claims as tombstones: removing one permits its ID to execute again.
No time-based deletion is enabled by this change. Backups and access restrictions
apply to this table as to other account data. Key rotation reads current and
previous keys; if a historical replay can no longer decrypt, it becomes unknown
and remains blocked rather than reexecuting. This table is not covered by the
existing integration-key re-encryption command; retain the previous secret while
old replays are needed, or handle their migration explicitly.
