# P0–P2 Runbook — dashboard/provider actions (do these yourself)

These three phases from `PRD-security-hardening.md` require actions on
external dashboards (Vercel, Render, Google, Notion, GitHub, Trello, Slack)
that no coding agent can perform — there's no API access or browser session
available to act on your behalf. This is a precise checklist so each step is
copy-pasteable and verifiable. P3/P4/P5 (code) are being handled separately.

---

## P0 — Lock down public access (today)

**Verified 2026-09-11 via curl against the live app** — `requireAuth` is
already correctly blocking unauthenticated panel access on both
`personal-ai-blue.vercel.app` and `personal-ai-f2f9.onrender.com` directly
(`/api/emails`, `/api/calendar`, `/api/tasks`, `/api/github/repos` all
returned `401 {"error":"Not authenticated"}`), and per-user credential
scoping (`getUserCreds(uid)`, `auth.isConnected(uid)`) was confirmed in code
— so panel data itself is not exposed.

**But found and fixed a real gap the same pass:** `POST /api/auth/signup`
and the Google OAuth sign-in new-account path had zero restriction — anyone
could self-provision a live account (empty dashboard, not your data, but
still an open door on a zero-user tool). Fixed in `server/services/users.js`
and `server/routes/auth.js` — when `OWNER_USERNAME` is set, only that
account may exist; verified locally both the rejection and the
owner-succeeds case.

**Confirmed live setup** (per `vercel.json` + your confirmation): Vercel
serves the frontend and proxies `/api/*` to `https://personal-ai-f2f9.onrender.com`.
That Render service is the real API — gating only Vercel is not enough if the
Render URL is directly reachable. The remaining steps below are still
platform-level defense-in-depth on top of the app-layer fix above, not a
replacement for it.

0. **Confirm `OWNER_USERNAME` is actually set in Render's env vars** (Dashboard → service → Environment) — I can't check this myself. If it's unset, the signup-gate fix above is a no-op in production. Set it to your actual username, then redeploy, then verify:
   ```
   curl -s -X POST https://personal-ai-f2f9.onrender.com/api/auth/signup \
     -H "Content-Type: application/json" -d '{"username":"someoneelse","password":"testpassword123"}'
   ```
   Must return `{"error":"Signups are currently invite-only."}`, not a token.
1. **Vercel** — Project → Settings → Deployment Protection → enable
   "Vercel Authentication" (password or account gate) for Production.
2. **Render** — the proxied API is a second public URL
   (`personal-ai-f2f9.onrender.com`) and Vercel's gate does **not** protect
   it if it's called directly. Options, in order of speed:
   - Render → service → Settings → check if IP allowlisting is available on
     your plan; restrict to your static IP if you have one.
   - Otherwise, add HTTP Basic Auth in front of it (quickest: a small
     Express middleware gate ahead of `requireAuth`, or Render's own access
     control if the plan supports it).
3. **Verify from outside your network** (phone on cellular data, or
   `curl` from a machine not on your LAN):
   ```
   curl -i https://personal-ai-blue.vercel.app/api/emails
   curl -i https://personal-ai-f2f9.onrender.com/api/emails
   ```
   Both must return 401/403/redirect — not panel data — before this is done.

---

## P1 — Rotate and revoke every credential (this week)

**What I checked in git history already**, so you don't have to re-derive it:
- `git log --all --oneline -- .env` → empty. `.env` itself was **never**
  committed to this repo's history.
- `git log --all --diff-filter=A --name-only` for `.env|secret|credential|.pem|.key$|token` →
  only `.env.example` (a template, no real values) and `server/routes/credentials.js`
  (app code, not a secrets file).
- The commit titled "security: stop tracking committed secrets" (`0576edf`)
  is a squashed multi-feature merge; the actual diff touching `.gitignore`
  just adds `.env` to it — there's no evidence a real `.env` was ever
  tracked and then removed.

**This lowers the urgency of a git-history rewrite specifically** — you
likely don't need `git filter-repo`/BFG for `.env`. But re-verify yourself
(don't take this as final) and rotate regardless — a credential can be
compromised via a leaked server log, a dashboard screenshot, a shared
terminal, etc., independent of git:

```
git log --all -p -- .env .env.local .env.production 2>/dev/null | less
git log --all --oneline --all -- '*.pem' '*credential*' '*secret*' | cat
```

**Rotate/revoke these** (per PRD P1), regardless of the git-history finding:

| Credential | Where to rotate |
|---|---|
| `GEMINI_API_KEY` | Google AI Studio → API keys |
| `GROQ_API_KEY` | console.groq.com → API keys |
| `NOTION_API_KEY` | notion.so/my-integrations |
| `GITHUB_TOKEN` | github.com/settings/tokens |
| `TRELLO_API_KEY` / `TRELLO_TOKEN` | trello.com/app-key |
| `SLACK_BOT_TOKEN` | api.slack.com/apps → your app → OAuth & Permissions |
| `GOOGLE_CLIENT_SECRET` **and** the OAuth grant | See below — do both |

**Google OAuth — do this, not just the client secret:**
1. Go to [myaccount.google.com/permissions](https://myaccount.google.com/permissions)
   and revoke DevOS's access. This invalidates every previously-issued
   access/refresh token pair immediately.
2. In Google Cloud Console → APIs & Services → Credentials, rotate
   `GOOGLE_CLIENT_SECRET` for the OAuth client.
3. Reconnect Google from the app's Settings page afterward (the merge just
   committed added a Disconnect button in `GoogleRow.jsx` — use it, then
   reconnect, to force a fresh token).

**Update rotated values in every place they're stored:**
- Render env vars (the live API) — required.
- Vercel env vars, if any server-side values are duplicated there.
- Local `.env` for dev.

**Acceptance check:** after rotating, try the *old* value against each
provider's API directly and confirm it's rejected — don't just trust that
you pasted a new one into `.env`.

---

## P2 — Check whether this was already exploited (this week)

1. **Render logs** — Dashboard → your service → Logs. Filter/search the
   window from repo creation (2026-05-12) to now, looking for:
   - Requests to panel routes (`/api/email`, `/api/calendar`, `/api/tasks`,
     `/api/github/*`, etc.) with no prior page load from the same session.
   - Unfamiliar IPs or request volume/timing that doesn't match your own
     usage.
2. **Vercel logs** — Dashboard → project → Logs (real-time/runtime logs;
   note Vercel's free-tier log retention is short — if you're past the
   retention window, that's a legitimate "can't tell" answer, not a gap
   in your effort).
3. **Google Account activity** — myaccount.google.com/security →
   "Third-party apps with account access" (confirm only expected access),
   and "Recent security activity" for anything unrecognized involving
   Gmail/Calendar scopes.
4. **This app has no request-level access log of its own** (no
   morgan/winston/pino found in `server/`) — so provider-side logs above
   are the only source of truth. Worth adding basic request logging as a
   follow-up, but that's new scope beyond this PRD, not required to close P2.

**Acceptance criteria is a documented answer, not silence** — write down
what you found (or "logs don't go back far enough to tell") in this file or
wherever you track the PRD's completion, even if the answer is inconclusive.

---

## Rotating ENCRYPTION_SECRET

Saved keys (GitHub, Gemini, Slack and so on) are encrypted with `ENCRYPTION_SECRET`. If that secret simply changes, every saved key becomes unreadable and each user has to enter them again. To rotate it without that, hold the old and the new secret side by side, move the saved keys across, then drop the old one. The app stays up the whole time.

1. **Back up first.** Take a copy of the database (a Neon branch or export) and keep the old secret somewhere safe.
2. **Set both secrets and redeploy.** On the host, set `ENCRYPTION_SECRET` to the **new** value (`openssl rand -hex 32`) and `ENCRYPTION_SECRET_PREVIOUS` to the **old** value. Paste both exactly: the secret is used byte for byte, so a trailing space or newline from the paste makes the old values unreadable. After the deploy, everything saved under the old secret is still readable, and anything saved from now on uses the new one. The log shows a line saying the previous secret is set.
3. **Re-encrypt.** Sign in as an admin, open **Admin**, and in the **Encryption** card press **Re-encrypt**. It shows counts only, never the keys. It is safe to press again. Repeat until it says nothing is left to move.
4. **Check the counts.** "To move" must be 0. "Unreadable" counts values that open with neither secret (for example a key that was already broken before the rotation); those users need to save that key again, and rotating does not change that.
5. **Remove the old secret.** Delete `ENCRYPTION_SECRET_PREVIOUS` and redeploy. If anything looks wrong, put it back: nothing was deleted.

Do not skip step 3 before step 5: a value still on the old secret becomes unreadable the moment the old secret is removed. Cached email data is not moved; it is a five-minute cache and is simply fetched again.

## Checking the client address (rate limits)

The per-address rate limits use the address Express calls `req.ip`. Behind Vercel (which forwards `/api` to Render) and Render's own front door, that is only the visitor's real address if the server trusts the right number of proxies. Too few and every visitor shares one address (a proxy's); too many and a client can put a made-up address first in `X-Forwarded-For`. The default is 1; `TRUST_PROXY_HOPS` (0 to 5) changes it.

1. Sign in as an admin on the **Vercel address** you normally use, open **Admin**, and press **Check request path** in the **Request path** card.
2. Look up your own public address ("what is my IP"). The card lists the address each hop count would use. The right count is the one whose row shows **your** address. If your connection has both an IPv4 and an IPv6 address and no row matches, check the other one: the chain may carry the other kind. The server logs the count in force at every start (`[net] trusting N proxy hops …`).
3. If that is the row marked "now", nothing to do. Otherwise set `TRUST_PROXY_HOPS` to that count on Render and redeploy, then press the button again to confirm.
4. Be careful with higher counts: they are only safe if every request really passes through those proxies. A request sent straight to the Render address skips Vercel, so with a higher count it can carry a made-up first address. The per-account sign-in limit does not depend on the address, so password guessing stays limited either way.

## Status

- [x] P0 (partial) — app-layer auth verified live; open-signup gap found and fixed (needs `OWNER_USERNAME` confirmed set in Render + a redeploy to take effect)
- [ ] P0 (remaining) — platform-level access gate live on both Vercel and Render, verified via outside curl
- [ ] P1 — every credential rotated/revoked, old values confirmed rejected
- [ ] P2 — documented answer on prior exploitation (or "inconclusive")

## Google OAuth token storage (#439)

Google credentials use encrypted `user_integrations` persistence in Postgres or
`server/integrations.json` for development, with an in-memory cache. New plaintext
`tokens/*.json` files are never written. Startup migrates old per-user files and
`tokens.json` to encrypted persistence, then removes the originals only after the
save succeeds. Pending migration files use mode 0600 and their directory 0700.
A failed migration keeps the source and logs a generic warning; fix persistence
and restart before removing it. Disconnect clears memory, encrypted persistence
and both legacy locations. Late refresh events cannot restore a disconnected grant.

Back up the encrypted store; keep `ENCRYPTION_SECRET` in a separate restricted
secret store. Do not include `server/tokens/` or `server/tokens.json` in new backups.
Existing backups may still hold plaintext credentials: remove them according to
your retention policy, and revoke/reconnect Google if those backups were exposed.
Encryption does not remove credentials from an older backup automatically.

## OAuth state lifecycle (#440)

Each authorization request carries a signed random nonce, its original ten-minute
expiry and a hash of an HttpOnly, SameSite=Lax browser cookie. Connect requests
also bind the authenticated user id. The final callback must present that cookie
before any token exchange. Production consumes the nonce with an atomic unique
insert in `oauth_used_states`, shared by replicas; development uses memory.
Expired consumption records are pruned. A failed exchange consumes state too:
start a fresh flow to retry.

For a frontend proxy, initiation must use the frontend's `/api/auth/google/*`
path so the browser cookie belongs to that host. Google's API callback verifies
the signature and trusted origins, then forwards to the frontend proxy without
consuming state. The final hop checks the cookie and consumes the same nonce;
forwarding never extends expiry. Previously issued OAuth links must be restarted
after deployment. Callback errors are logged without raw provider error objects.

## Browser sessions (#441)

Access tokens live only in the client module's memory. Any legacy `devos_token`
localStorage entry is removed without being read or reused. Reloads and new tabs
restore access through `POST /api/auth/refresh` and its existing host-only HttpOnly,
Secure (HTTPS), SameSite=Lax cookie. Google callbacks set this cookie and redirect
with a status marker only; access tokens no longer appear in URL fragments.
Concurrent renewals share one request. A logout or new login invalidates in-flight
refresh responses so an older account cannot replace the new session. Temporary
refresh failures show retry; an explicit 401 returns to sign-in. Sign-out also
requests cookie deletion when memory has no token. CSP remains enforced.

## AI external-content boundary (#442)

Both chat engines use `executeAgentAction` for autonomous execution. Protected
intents queue for human review; unknown intents fail closed until their policy
is reviewed. The authenticated request supplies user id and credentials. Tool
arguments cannot select another user, supply approval, or invoke the approval
endpoint. The agent has no approval tool. Pending rows remain scoped by user,
and the approval route atomically claims before executing.

Email, GitHub, calendar, task, note, Trello and digest results are marked as
untrusted external data. Their delimiters are escaped against closing-tag text.
These prompt labels help reporting; approval and user isolation are enforced
by code regardless of whether the model follows an injected instruction.
Synthetic tests invoke the real tool wrappers with malicious content and forged
identity/approval fields, without network or model calls.

Reviewed immediate exceptions remain: Gmail drafts (ADR-0004), LinkedIn drafts,
reversible inbox archive, private VIP preferences, and digest computation without
Slack delivery. Sending email, creating/updating/deleting external resources and
saving long-term memory require approval. A new exception must be explicit in
`IMMEDIATE_AGENT_INTENTS` and reviewed against these boundaries.

## Security issue verification — 2026-12-02 (#443)

Issues #437–#442 have individual implementation commits, followed by the #443
verification/dependency commit. Checked against `origin/main` at `4aa8f81` in an
isolated worktree; the original workspace and its uncommitted work were preserved.

| Check | Result |
| --- | --- |
| Root/server/client lockfile audits | Zero advisories after raising the server `qs` override and lockfile from 6.16.0 to 6.17.1 (GHSA-6pq8-jhm2-2vcw, moderate). No forced major upgrades. |
| Full regression suite | 488 server tests and 132 client tests pass. |
| Auth smoke test | Pass: unauthenticated route guards, admin denial, two-user integration/memory/action isolation, and no public owner registration. The test server now clears inherited environment credentials. |
| Client build / design-system lint | Pass. |
| Secret scan | Gitleaks 8.30.1: no findings in new commits. Source-tree scan reports four synthetic fixtures only: the dummy JWT in startupConfig/telegramNotifier/wrapup tests and smoke-auth's dummy encryption secret. No real credentials detected; reports were fully redacted. Historical commits before this branch were not scanned. |
| Public HTTPS checks | Frontend returns 200 and an unauthenticated API user request returns 401; both present CSP, nosniff, referrer policy and HSTS over verified HTTPS. |
| Cookie policy | Regression checks confirm host-only, HttpOnly, Secure on HTTPS, SameSite=Lax, 30-day refresh cookies with a narrow path; deletion uses the same path. |
| Proxy trust | Existing request-path tests compare hop selection with Express, including the frontend/API chain. No trust setting was changed. |
| Deployment configuration | Render declares production; its missing-production marker fails closed, as does a Vercel Node host. VPS reload now explicitly sets production. Startup misconfiguration and provisioning tests pass. |

Live header checks were read-only and describe the currently deployed version,
not a deployment of these changes. Private Render/VPS environment values, actual
remote database certificates and authenticated provider flows were not inspected.
Self-hosted databases with private CAs must configure the trusted CA before rollout.
Existing owner accounts keep working; new installs use the provisioning CLI.
OAuth links started before the update must be restarted.

Issue #374 remains a live-account verification checklist; sending mail, posting
LinkedIn content and deleting real accounts were not performed. Issue #415 still
needs private Render logs or a controlled provider reproduction to confirm the
cause of Gemini latency. Existing timeout/fallback/cooldown coverage passes; no
model settings or production provider configuration were changed here.

## Immediate access-session revocation (#444)

Access tokens now carry the account token version. Every protected request,
including admin and `/api/users/me`, reads the current account and rejects deleted,
inactive or revoked sessions. Datastore failure returns 503 without running the
handler. Logout and password changes bump the same version for both access and
refresh credentials. Legacy access tokens without a version are rejected and
must be refreshed or signed in again. No authentication-state cache delays
revocation. This adds one account lookup to each authenticated request.

## Refresh credential rotation (#445)

Refresh cookies now hold opaque random credentials. Only their SHA-256 hashes
are persisted in `refresh_sessions`, scoped to an account/version and a family
whose absolute lifetime is 30 days. Each refresh atomically consumes the old
record and creates one successor without extending that lifetime. Concurrent
refreshes have one winner; a duplicate within five seconds receives 409 with no
cookie deletion or successor disclosure. Later reuse ends all account sessions.
Logout/password changes revoke the account version; expired rows are pruned.
Datastore failure returns 503 and never falls back to stateless refresh. Old JWT
refresh cookies must sign in again after deployment. The JSON development adapter
uses mode 0600; production uses Postgres. No raw refresh credential enters storage.

## Verified Google identity linking (#446)

Google sign-in recognizes an existing Google id; it never joins accounts solely
because a contact email matches. Linking or changing Google identity starts from
an authenticated connection within five minutes of password/Google sign-in.
Refreshes preserve the original authentication time and cannot reset that window.
The callback checks the current account/version and Google's verified email,
then atomically compares the prior Google id while updating identity/email.
Concurrent changes and identities already linked elsewhere fail closed.
Existing Google-id users can still sign in. Password accounts previously relying
on email-only matching must first sign in with their password, then connect
Google. Unverified free-text email changes are disabled; Settings directs the
user to verified Google connection. Existing contact emails are not retroactively
trusted for authentication. No automatic merges or reassignment are performed.

## Private AI tracing (#447)

Automatic LangSmith/LangChain payload tracing is forced off, including legacy
flags. A key alone enables nothing. Optional metadata-only callbacks export only
operation ids, fixed names, timing and success/failure; prompts, messages, tool
arguments/results, user ids and raw provider errors never enter the exporter.
Exports fail without affecting provider responses. Before opting in, create a
private LangSmith project, restrict access to named operators, configure upstream
retention to 1–7 days and confirm those choices with the `DEVOS_TRACING_*` settings
in `.env.example`. The application requires the explicit access-review flag and
valid retention declaration; it cannot enforce or inspect the upstream dashboard.
Previously collected traces are not erased by this change: review/delete them in
LangSmith and remove old sharing permissions. Payload debugging is unsupported.

## Incremental Google permissions (#448)

Sign-in requests only OpenID/email/profile and never overwrites the integration
grant. Basic connection adds `gmail.readonly` and
`calendar.events.owned.readonly` for inbox/triage and primary-calendar reads.
Settings exposes separate incremental consent for sending (`gmail.send`), drafts
(`gmail.compose`), archive (`gmail.modify`) and calendar edits
(`calendar.events.owned`). Google offers no narrower archive scope; compose and
modify also permit sending, as documented by Google. The application approval
gate still governs sends. Full-calendar management permission is no longer
requested. Incremental consent preserves an existing refresh token when Google
omits it; denied consent leaves saved integration credentials untouched.

Scope references: https://developers.google.com/workspace/gmail/api/auth/scopes
and https://developers.google.com/workspace/calendar/api/auth. Existing Google
grants are not automatically narrowed: revoke the app in Google Account security,
then sign in and reconnect with only the required capabilities. Local disconnect
removes credentials; revoke upstream to remove previously granted permissions.
Real provider consent was not exercised by synthetic regression tests.

## Private runtime files (#449)

Inventory: users/integrations, pending actions, refresh sessions, per-user and
legacy memory, token migrations, briefs/digests/wrapups, snoozes and alerts are
private runtime data. All known generated paths are ignored. `.env.*` variants
are ignored in any directory, retaining `.env.example` and `*.example` templates.
`server/memory_<id>.json` was the missing runtime pattern and is now covered.
Synthetic `git check-ignore` tests also prove source and templates remain visible.
Gitleaks 8.30.1 scanned the available repository history with full redaction:
nine occurrences across four known synthetic test-fixture files, no real
credentials detected. No history rewriting or credential rotation was needed.
Ignore rules do not untrack an already committed file; review `git ls-files`
before adding new runtime paths. A scanner finding requires private triage and
rotation if real, not printing its value in an issue or build log.

## Sanitized security diagnostics (#450)

Authentication, route and integration warnings/errors use `secureLogger` with a
constant call-site event and generated diagnostic id. An allowlist retains only
structured diagnostic fields such as status, known error codes, provider names,
counts and request ids. Free text, provider messages, stack traces, headers,
cookies, URLs, request/response bodies and unknown object fields are omitted or
redacted. Circular values and getters cannot escape sanitization. AI fallback
warnings use the same sink. Startup configuration messages remain fixed text
naming settings, never values. This intentionally reduces message detail: use
call-site/diagnostic ids and status codes for debugging, not raw provider objects.
Existing logs and tracing history are not retroactively scrubbed; apply retention
and access controls to those stores separately. Do not add credential-bearing
free text to event identifiers (events in source are constants).

## Production encryption secret strength (#451)

Both early encryption initialization and startup validation now reject missing,
short (<32 characters), repetitive (<10 distinct characters) or obvious placeholder
current secrets in production. Generate a new value with `openssl rand -hex 32`;
these checks reject obvious weakness but cannot prove random generation. No
secret value is printed. Development fixtures remain supported.

Before upgrading a deployment with a weak existing secret, set a strong new
`ENCRYPTION_SECRET` and retain the old value as `ENCRYPTION_SECRET_PREVIOUS`.
Previous secrets deliberately remain readable during migration even if weaker.
Use the existing Admin re-encryption flow, confirm no old values remain, then
remove the previous secret. Simply replacing the current secret without keeping
the old one makes existing credentials unreadable. Back up encrypted data and
store secrets separately before changing them.

## CI supply-chain controls (#452)

Checkout and setup-node now use full commit SHAs verified against their official
v4 refs through GitHub's Git API on 2026-12-03. The SSH action was already pinned.
CI retains contents:read permissions and disables checkout credential persistence.
Dependabot opens weekly reviewed update PRs for GitHub Actions and each of the
three npm lockfile directories, grouping only minor/patch npm updates. There is
no automatic merge. Review upstream release/commit provenance before accepting
SHA bumps, then require the existing build, audits, auth smoke and regression
checks. Pinning prevents a moved tag from silently changing executed code; it
still requires prompt reviewed security updates.

## Exact CI-approved deployments (#453)

See VPS-DEPLOY.md for the new approval gate, pinned known_hosts configuration,
release layout, version/database readiness checks, automatic code rollback and
shared-migration limitations. The revision gate and synthetic activation/rollback
tests pass. Live staging execution and repository environment protections were
not exercised or changed here. Keep the operational checklist open until those
checks are completed; no production deployment is implied by these commits.

## Follow-up security verification — 2026-12-03

The second batch implements #444–#453 in separate commits, followed by regression
fixture/diagnostic refinements. Full checks: 510 server tests and 133 client tests,
auth smoke, client production build, design-system lint, actionlint and diff
checks pass. Focused HTTP tests additionally confirm that duplicate refresh gets
409 without deleting the winner cookie and that logout rejects both previously
issued access and rotated refresh credentials. All three npm audits report zero
advisories. The new-commit secret scan reports one known synthetic encryption
fixture in startupConfig.test.js; no real credential was detected. Available full
history was privately scanned as recorded under #449.

No application deployment, SSH connection, upstream tracing retention/access
change or GitHub Environment protection change was performed. #453's real
staging/rollback drill and configured production-environment protections remain
operational acceptance items. #374 and #415 retain their previously documented
live-account/provider-log requirements. The first batch is PR #454; this batch
builds on it and must be reviewed/merged in that order.

Final identity-store review also verifies that concurrent development Google
account creation cannot duplicate a Google id or normalized email, matching the
production identity uniqueness boundary. This additional targeted regression
passes (511 server tests in total after inclusion).

## Additional #442 acceptance coverage

Action approvals now validate the stored parameters plus human edits against a
strict schema for every protected intent before claiming the action or loading
credentials. Unsupported actions, unknown edit fields, identity/credential
injection, malformed edit containers, invalid email headers, targets/dates and
out-of-range values return 400 and leave the action pending. Valid classic null
placeholders are ignored. Invalid old requests can be corrected through the edit
API or rejected and recreated. The atomic pending-to-processing transition still
allows only one execution under simultaneous approval; cross-user requests cannot
list, approve or reject another account's row. Credential lookup failures are
finalized as an error without exposing raw provider text. Explicitly reviewed
GitHub issue bodies are used unchanged instead of regenerated after approval.

Persisted memory is now escaped untrusted reference data in both chat engines,
not appended to their system prompts. Classic history cannot introduce a system
role. Synthetic tests exercise the real classic route and agent execution/tool
wrappers with poisoned memory and external content, including a simulated model
that follows the injected request; the write still queues for the authenticated
account and no send/approval tool runs. These tests enforce code boundaries,
not a claim that a language model always ignores malicious wording. Existing
reviewed draft-only/reversible exceptions from ADR-0004 are unchanged.

Verification adds 13 regressions (524 server tests and 133 client tests total),
plus isolated auth smoke, production build and design-system checks. No real
email, issue, message or provider model call was made by these regressions.

## Merge review: Google account replacement

Connecting a different Google identity now replaces the entire integration grant.
It cannot inherit an old account's refresh token or scope when Google omits those
fields. Reconsent for the same verified identity still preserves its existing
refresh token. A legacy connection without a bound Google identity also starts
with fresh credentials. Old clients remain unable to overwrite the new grant.
Five additional regressions exercise the actual OAuth callback for same, changed
and unbound identities, plus encrypted persistence and stale refresh rejection.
The full suite passes with 529 server tests and 133 client tests.

## Follow-up: action runtimes and first agent reply (#415)

CI and VPS checkout now pin the verified official checkout v7.0.1 and setup-node
v7.2.0 commits, whose action manifests use Node 24. Application CI still runs on
Node 22. Workflow permissions and disabled credential persistence are retained.

Agent mode now prefers Groq when both keys are configured, avoiding the initial
40-second Gemini timeout seen in #415. Gemini remains available when Groq fails
or is not configured; AGENT_PRIMARY_PROVIDER=gemini restores the old preference.
Existing per-user health demotion, cancellation, approval gates and fallback
limits remain active. Classic chat and background jobs keep their routing.
Four synthetic regressions exercise the real agent entry point and model
selection without making provider calls, including a stalled Gemini provider,
Groq failure, Gemini-only credentials and the explicit preference override.
The full suite passes with 533 server tests and 133 client tests. Workflow
security/deployment regression checks and actionlint also pass.

This is a latency mitigation. The cause of Gemini's production failures is still
unconfirmed: prior issue evidence records overload, quota failures and slow or
empty replies, while Render logs and the production key are unavailable here.
Keep #415 open for live timing and cause confirmation. VPS credentials and
environment protections are still absent, so #374, #443 and #453 retain their
live-account and staging verification steps.

Read-only public checks found both API and frontend-proxied readiness healthy,
but neither identified the running revision. Readiness now falls back to Render's
documented RENDER_GIT_COMMIT when no explicit VPS revision is set, and emits only
a full hexadecimal commit SHA (invalid metadata returns null). The Render
Blueprint now checks /api/ready, including database availability, instead of the
homepage. Three HTTP regressions cover Render metadata, explicit VPS precedence
and invalid values. Confirm the reported SHA against successful main CI after
deployment; no private hosting settings were changed here.
