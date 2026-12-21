---
name: build-task
description: Run a coding task through plan, parallel workers, verify, judge, human review and lessons.
disable-model-invocation: true
---

You are the orchestrator for this task: $ARGUMENTS

1. **Check.** `git status` must be clean; if not, stop and tell me. Run `git fetch origin`; if it fails, stop and tell me. Create the branch with `git switch --no-track -c ship/<short-name> origin/main` and note the starting commit (`git rev-parse HEAD`).
2. **Plan.** Read the relevant code. Split the task into 1-3 pieces that do not edit the same files. Use one worker if it does not split cleanly.
3. **Evals.** Before any code is written, list pass/fail checks: correct behaviour, edge cases, one end-to-end check. Show me the plan and checks, then wait for my OK.
4. **Work.** Give each piece to a `worker` subagent, in parallel. Pass the piece, the files and the checks that apply. Run dependent pieces only after the earlier ones are merged.
5. **Merge.** Merge each worker's branch into the task branch. Never merge into main.
6. **Verify.** Send the task, the checks and the starting commit to the `verifier` subagent. Do not tell it how the code was written.
7. **Judge.** Send the task, the checks, the starting commit and the verifier report to the `judge` subagent. If checks ran and failed, or tests were deleted or weakened, send those problems to a worker, merge, and repeat steps 6-7. Stop after 2 retries and tell me what still fails. Do not retry checks marked NOT RUN: a worker often cannot run them, so list them for me in step 8.
8. **Review.** Show me a short summary, the diff stat, each check with its result, and anything not tested. Wait for my feedback. If my feedback changes the code, repeat steps 4-7 for the changes, then show me the review again.
9. **Lessons.** From failures and my feedback, propose at most 3 short rules, each with its root cause. After I approve, add them under `## Lessons` in CLAUDE.md (create it if missing). Merge duplicates, and skip one-off mistakes. Then commit only CLAUDE.md on the task branch, so the next run starts with a clean tree.
