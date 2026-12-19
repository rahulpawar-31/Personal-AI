# Report source coverage

Morning digests and end-of-day wrap-ups keep their existing data fields and add
`sources` plus a `coverage` summary. Each source records a server-owned label,
`checkedAt`, `fetchedAt`, the query's bounded `coverage`, and one status:

- `ok`: the source returned matching items.
- `empty`: the query succeeded and returned no matching items.
- `error`: the source could not be checked; `fetchedAt` is null.
- `not_connected`: the source was not queried because its connection is absent.

The summary distinguishes `complete`, `partial`, `unavailable`, and
`not_connected`. Complete means the configured bounded queries succeeded, not
that the whole mailbox, every task, or every repository was scanned. Source
timestamps are separate from `generatedAt`. The app labels results at least
30 minutes old as older and offers refresh; saved timestamps are never rewritten
on read. Legacy saved reports have unknown coverage until refreshed.

Connectors offer opt-in `throwOnError` reads so reports can distinguish failures
from successful empty results while preserving default behavior for other
callers. Digest sources settle independently; one failed source does not erase
other tools' successful data. Public source errors use fixed wording and never
copy provider messages, URLs, tokens, or credentials. Credential-store failures
abort construction instead of pretending all integrations were disconnected.

The Today dashboard also checks its independent calendar, task and PR fetches.
Failed refreshes leave prior items visible with an explicit warning and suppress
claims that the day, task list, or PR list is empty. Refreshing the digest also
refreshes these lists. Report coverage is shown in the app and Slack. Partial
wrap-ups include a caveat in standup drafts, including clipboard copies.

No database migration is needed: metadata is stored in the existing report JSON.
Existing provider query caps remain in place and are disclosed; this change does
not add full pagination or completeness guarantees beyond those queries.
