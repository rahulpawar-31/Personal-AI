---
name: verify
description: Verify a change to DevOS Agent by running the project's real checks (unit and property tests, design-system lint, client build, auth smoke test) and reporting what actually passed. Use before committing or opening a PR, and whenever asked to check, verify or smoke-test a change.
---

# Verify a DevOS change

Run the checks below from the repo root, cheapest first, and stop at the first failure so it can be fixed before spending time on slower checks. Every claim in the report must point to output from this session.

## 1. See what changed

```bash
git status -sb
git diff --stat
```

Say which areas changed (server, client, design system, config). This decides which checks matter most, but run all of 2 to 6 before a PR, because CI runs all of them.

## 2. Unit and property tests (seconds)

```bash
npm test --prefix server
npm test --prefix client
```

These run `node --test` over `tests/*.test.js`. Files named `*.properties.test.js` generate hundreds of inputs from a seed. A failure prints `seed=...`. Re-run it with `PROP_SEED=<seed> npm test --prefix server` (or `--prefix client`) to get the same inputs.

## 3. Design-system lint

```bash
npm run lint:design-system
```

## 4. Client build

```bash
npm run build --prefix client
```

## 5. Auth smoke test (boots a real server)

```bash
bash server/tests/smoke-auth.sh
```

This starts its own throwaway server on port 4173 with fake secrets and a JSON-file store. It checks that about 60 routes refuse requests without a token, and that one user cannot see another user's data. It needs no `.env` and no real credentials. If port 4173 is busy, set `SMOKE_TEST_PORT=<free port>`. It is slow: the first run took over 5 minutes locally, so run it last, give the command a long timeout (or run it in the background), and do not start a second copy while one is running.

## 6. If the change is a user-facing behaviour

Run the part of the app that changed and look at the result: start the server (`npm run server`) and call the affected route with `curl`, or run the client (`npm run client`) and read what the page returns. Say what was run and what came back. Do not claim a UI works from the build alone. Do not use browser automation tools in this project.

## Rules

- A failing check gets fixed in the code, not by editing the test, unless the test itself is wrong. If the test is wrong, say why.
- Flaky tests: never skip them, add sleeps, or re-run until they pass. If the root cause cannot be found, report it and let the user decide.
- After three failed rounds on the same check, stop and hand it to the user with the output.
- Never edit `.env` or `.env.example` as part of verifying.
- A property test marked `todo` is a known, recorded issue. It does not fail the run. Mention any `todo` tests that touch the changed code.

## Report

List each command, whether it passed, and the key line of its output (test counts, build result, smoke-test summary). Say plainly what was not run and why. If everything passed, say so without hedging.
