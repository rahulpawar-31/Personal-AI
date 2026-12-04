# Reconcile uncertain execution without replaying writes

ADR-0003's claim-before-execute guard still prevents concurrent approvals from
executing the same Pending Action twice. This extends that decision: a claim is
not proof of completion, and a timeout is not proof of failure.

## Pending Actions

Claiming persists the reviewed execution parameters and a processing start time
before credentials or integrations are called. Processing and unknown rows are
visible through the existing pending-list endpoint, but neither offers approval.
`GET /api/actions/:id` returns the owner's persisted status and receipt.

Credential lookup failure is a definite pre-execution error. An integration
exception, error result, or two-minute execution timeout becomes `unknown`.
Completion persistence failure also returns an explicit unknown response, with
the external receipt when available. No path automatically retries the write.
Processing rows older than ten minutes (including legacy rows with no start
time) become unknown when their owner lists or inspects actions. This replaces
ADR-0003's original decision to hide every processing row from the UI.

The user checks the connected service and records `completed` or `not_completed`
through `POST /api/actions/:id/reconcile`. This records a reported outcome; it
never executes an intent or moves it back to pending. The UI warns that a timed
out request may still finish later. A definite late receipt records actual
completion while preserving an earlier user report as evidence.

## Morning briefs

The scheduler persists a fenced attempt before building. Generation does not
send to Slack or save through the manual digest path. A fenced save prevents an
abandoned builder from overwriting a newer digest. Failures before delivery are
retryable within the existing three-hour morning window; abandoned generation
can be reclaimed after ten minutes. Old workers cannot save or begin delivery
after losing their attempt id.

Delivery is marked `sending` before Slack is called. Only a receipt marks the
day sent. A missing receipt, delivery exception, or abandoned sending attempt
becomes unknown, without automatic resend. App-only briefs complete after the
fenced save. A database outage cannot turn an uncertain send into retryable work.
The Settings page exposes the latest attempt, and carries prior unconfirmed
days forward when a new day's attempt starts. User reconciliation records sent
or not sent, without sending anything; an uncertain day checked as not sent is
not retried automatically. Late receipts remain recorded even after that check.

## Deployment and limits

Startup adds `pending_actions.processing_started_at`,
`pending_actions.execution_params`, and `user_brief_prefs.brief_attempt` if absent.
No destructive migration or external queue is required. Stop old workers before
deploying the new scheduler: mixed versions would use different daily guards.
Existing `last_sent_date` markers are respected; past delivery cannot be
reconstructed from them. Before enabling a previously failed legacy day again,
check Slack manually.

Production uses PostgreSQL. JSON fallback remains a single-process development
adapter; its execution files now use private atomic replacements, and corrupt
records fail closed instead of discarding claims. Unknown recovery is
inspection-driven, not a new global scanner. The 7 AM calendar check, pre-meeting
briefs, wrap-ups and alerts retain their existing scheduling behavior; this
change covers Pending Action execution and morning briefs.
