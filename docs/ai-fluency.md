# AI Fluency 4D in DevOS

This enhancement adds an advisory layer to the existing Personal-AI / DevOS app, using the four skills of the AI Fluency framework: Delegation, Description, Discernment and Diligence.

## Why integrate rather than build a new product?

DevOS already has a LangGraph experimentation path, an intent router, a pending-action confirmation mechanism, memory, and several connected services. AI Fluency should strengthen these existing paths, not duplicate them or remove safeguards.

## First slice (implemented on feature branch)

- `POST /api/fluency/assess` requires a DevOS access token.
- Returns deterministic guidance for delegation, a structured task description, an evaluation checklist, and diligence warnings.
- Accepts `task` (required), optional `type`, `intent`, `goal`, `constraints`, `externalWrite`, and `hasSensitiveData`.
- No LLM provider call, side effect, background run, approval bypass or new database table.
- Intent-based approval classification reuses `CONFIRM_REQUIRED_INTENTS` from `server/lib/actions.js`.

### Example

```http
POST /api/fluency/assess
Authorization: Bearer <access-token>
Content-Type: application/json

{
  "task": "Email a weekly project update",
  "intent": "send_email",
  "type": "draft",
  "goal": "Inform my teammate of completed work",
  "constraints": ["Keep it concise", "Use verified progress only"],
  "externalWrite": true
}
```

The output reports `approvalRequired: true` and `toolExecutionAllowed: false`. It does **not** send the email or create an approval request; existing DevOS routes remain responsible for that.

## Next steps

1. Add a Fluency panel to the existing React + Vite navigation to collect task details and render the four cards.
2. Add an optional *pre-execution* preview in Chat that calls the assessment before requests that write to external services. Keep the existing server-side approval gate mandatory regardless of previews.
3. Collect structured human feedback after approved actions and AI responses. Store it by authenticated user, omitting secrets and sensitive output.
4. Introduce evidence-grounded evaluation with explicit “not checked” states; do not present LLM self-scores as correctness guarantees.
5. Expand test coverage for user isolation, denial paths and regression against current action confirmation tests.

## Security boundaries

- The assessment is advisory, not an authorization mechanism.
- Existing confirmation gates must remain the source of truth.
- Never infer that a claimed fact is verified because an LLM said so.
- Avoid logging secrets, sensitive data, private message bodies or raw personal memory in evaluation telemetry.
- There are no automatic provider calls in the first slice.
