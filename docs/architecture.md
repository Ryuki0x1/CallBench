# Architecture proposal

## Start with one local process

Use Python, typed scenario records, a command-line runner, SQLite and a local artifact directory. Render a static comparison report from saved results. Add FastAPI and a TypeScript viewer once the trace format survives the first experiments. Defer distributed queues and a server database until multiple concurrent runs require them.

The runner loads a scenario, clones its calendar for each attempt, and connects a caller to the assistant under test. Only the calendar simulator can commit writes. It independently emits ledger entries. The evaluator reads immutable evidence after execution. The viewer consumes results without invoking models.

## Proposed contracts

| Record | Required fields |
| --- | --- |
| Scenario | ID, revision, clock, timezone, caller facts, starting ledger, fault triggers, assertions |
| Attempt | Run ID, attempt ID, case revision, build digest, seed, repetition, adapter versions, execution status |
| Event | Attempt ID, sequence, monotonic offset, actor, kind, correlation ID, payload reference |
| Finding | Rule ID and version, severity, verdict, evidence event IDs, quoted span if relevant, reason |
| Artifact | Digest, media type, relative location, retention class |

Assign a stable operation ID to each intended change. Reuse it across retries. Simulate transport failure separately from calendar rejection. Trigger faults on semantic events such as the first confirmed write, since wall-clock triggers can give different builds different tests. Persist events before deriving findings. A crash leaves an incomplete attempt, never a passing one.

## Three execution modes

1. **Replay** reads captured events and recomputes findings without a network connection. It tests scoring logic.
2. **Interactive text** connects a bounded caller and assistant to the sandbox. Set maximum turns, elapsed time and spend before a run. Store provider-reported usage separately from estimates.
3. **Voice** streams synthetic audio through a speech adapter. Capture reference text, recognition output, emitted audio and playback cancellation events. Distinguish generated text from words actually played. Mark uncertain delivery for review.

For voice, measure the time from caller speech end to first audible response and from interruption onset to assistant playback stop. Preserve timestamps on one monotonic clock. Report sample sizes and missing measurements. Compare clean audio, noisy audio and the same text input to isolate speech errors.

## Data and model boundaries

Use synthetic fixtures only. Keep credentials outside reports and source control. Escape transcript content in the viewer. Treat generated text as data, validate structured output and expose only sandbox booking tools. Keep model access optional for replay. Make live execution opt-in with a per-run budget and explicit failure on exhausted quota. The development assistant account is separate from any runtime inference service.
