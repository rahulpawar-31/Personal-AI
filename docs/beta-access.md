# Private beta access and first task setup

Production stays invitation-only. The sign-in page reads `/api/auth/config` and offers **Request access** when unrestricted signup is disabled. If that check fails, existing members can still sign in; new-account options stay disabled.

## Inviting someone

1. A visitor submits an email address and the task they want to try. The form saves a request; it does not create an account or send email. Duplicate requests and existing account emails receive the same acknowledgment.
2. An administrator opens **Admin → Beta access**, reviews requests, and creates an invitation. Administrators can also enter an email directly.
3. Copy the link while it is displayed and share it privately with the intended person. This release does not send invitation emails. Creating a replacement revokes earlier unused links for that email. Administrators can revoke an unused link at any time.
4. The recipient opens the link and chooses a username and password. The email is fixed by the invitation. The new account has ordinary user permissions; invitations cannot grant administrator access or claim the configured owner username.

Links contain a random, single-use token and expire after seven days. The token is in the URL fragment, which browsers exclude from HTTP requests and referrer headers. It is submitted only to the inspection/redemption endpoints and is not saved in local storage. The server persists a SHA-256 hash, not the token. The administrator sees the usable link only when it is created. Share links as carefully as account credentials.

The production PostgreSQL adapter serializes invitation replacement and redemption for the same email. Account creation and token consumption commit in one transaction. A failed username insert leaves the invitation usable. If account creation succeeds but session creation fails, the recipient is asked to sign in with their new credentials.

Initial owner provisioning still uses the existing out-of-band owner provisioning script. Neither public signup nor a beta invitation establishes ownership.

## First task setup

New users choose one task, connect its tool, and open a suggested question in chat. The question is prefilled, and the user chooses when to send it. They can skip the connection and open Settings, or explore the dashboard. **Settings → Set up a first task** reopens this flow.

- Email and meetings: Google read access. Draft, send, and calendar write permissions remain separate choices in Settings.
- Code review: a GitHub token, repository owner, and repository name.
- Tasks: Todoist, or a Notion integration with a shared tasks database.

Additional connections, personal AI keys, and role preferences remain in Settings. Shared AI requires the deployment's existing model configuration. Mail drafts stay unsent; agent sends and calendar changes remain Pending Actions requiring review. Pending Actions display the proposed text before approval.

## Storage and verification

Startup creates additive `access_requests` and `signup_invites` tables and an email index. Existing accounts and signup policy do not change. Requests store email, chosen task, status, and timestamp. Invitation records store email, chosen task, creator ID, token hash, and lifecycle timestamps. Only administrators can list this data. Pending and dismissed requests older than 90 days are pruned when a new request is saved; invited/joined requests and invitation history remain until account deletion or operator cleanup. Account deletion removes matching request and invitation records in the same database transaction.

Without PostgreSQL, development uses ignored `server/access.json`, written atomically with mode `0600`. Its queue serializes operations within one process. It consumes an invitation before writing the separate users file, so a disk failure can burn a development invitation; create a replacement. Production requires PostgreSQL and does not use this fallback.

The route tests exercise validation, request deduplication, admin guards, default permissions, expiry, revocation, replay, session failure, and rate limits. To exercise the actual PostgreSQL transactions locally, use a disposable loopback database:

```sh
TEST_ACCESS_DATABASE_URL=postgres://USER:PASSWORD@127.0.0.1:5432/DISPOSABLE_DB npm test --prefix server
```

The integration test creates and removes its own schema and rejects non-loopback hosts. CI runs it against a pinned PostgreSQL service. No real provider credentials or outbound email are required.
