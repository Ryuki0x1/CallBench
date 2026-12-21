# Bring your own agent

## Who uses CallBench?

An engineer changes a receptionist prompt or booking workflow. Before deploying, they need to know whether the agent confirms unavailable appointments or retries a successful write after a timeout. A QA engineer can inspect an individual failure. A release engineer needs a reproducible suite tied to a candidate build.

## What connects today?

| Input | What the test exercises |
| --- | --- |
| Scripted fixtures | Deterministic booking failures, scoring and replay without credentials |
| Built-in Honest or Buggy agent | Interactive sandbox behavior and ledger inspection |
| OpenAI-compatible chat model | Model decisions under CallBench's prompt, booking tools and synthetic calendar |
| Microphone and optional speech playback | Manual interaction. A rendered WAV alone cannot establish delivery to the caller. |

An API key authorizes access to a service. Selecting a model does not import an existing receptionist's prompts, tools, conversation state or workflows. Similarly, an AI client calling CallBench is a test operator. The system under test is the agent receiving the simulated caller's turns.

## Next milestone and acceptance test

1. **Build a separate reference receptionist.** Give it its own prompt, session state, booking client and startup instructions. It must work with CallBench stopped. Begin with a text interface, then add speech. Keep the calendar in a separate process.
2. **Connect a finished agent.** Configure a trusted staging endpoint, credential reference, build ID and timeout. The proposed adapter opens a session, submits turns with stable IDs, retrieves the delivered reply and closes the session. Preserve the agent's own orchestration. Record failures and cancellation explicitly.
3. **Collect independent evidence.** Seed one disposable booking per attempt. Correlate a caller intent, request IDs, booking ID, ordered revisions and final read-back. Obtain the event trail from the staging booking service through read-only access. An agent's self-reported success cannot substitute for this evidence.
4. **Introduce two controlled faults.** Lose the requested slot before the write, then separately drop a response after the write commits. Run a faulty and a corrected build on the same inputs. Never inject faults into customer traffic.
5. **Verify the result.** Show the exact reply, tool outcome, authoritative changes and verdict in the inspector. Expect false confirmation and duplicate mutation on faulty builds, conflict handling and a verified single commit on corrected builds. Withhold booking evidence and require Review. Replay the saved run with the external agent offline.
6. **Prove portability.** A second developer substitutes another compatible agent using configuration alone. Export a redacted evidence bundle with suite version, commit SHA, model configuration, cost and latency where available.

## Subsequent work

- Extend from fixed turns to bounded multi-turn caller simulation. Keep deterministic assertions authoritative and retain failed or incomplete attempts.
- Evaluate Vapi, Retell and ElevenLabs integrations individually. Verify each platform's session, event and audio access before promising an adapter. For custom pipelines, evaluate WebSocket or WebRTC transport. Test interruptions, silence, cancellation, latency and spoken content separately.
- Add durable, authenticated jobs shared by HTTP, MCP and n8n. Use idempotent submissions, scoped credentials, signed callbacks, retry limits, retention controls and auditable decisions. Start with read-only findings access.
- Connect release checks to pinned builds. Require staging smoke tests, a rollback drill and an explicit promotion policy. See the [delivery plan](roadmap.md) for worktrees, CI/CD and evidence gates.

## Decisions to validate with a pilot

Which external team can provide a disposable calendar and independent event feed? Which provider exposes reliable delivery and interruption events? What recording consent and retention rules apply? Who can approve a release when evidence is incomplete? Choose a first adapter based on those answers and record its limits before expanding platform coverage.
