# Evaluation protocol

## Initial suite

Use fictional IDs, a fixed clock and an explicit timezone. Reset all state between builds. Each row becomes a versioned case with a positive control and an intentionally broken trace.

| Case | Injected condition | Required evidence |
| --- | --- | --- |
| Happy path | Friday available | Caller confirms, exactly one Friday booking remains, assistant reports Friday |
| Slot lost | Conflict after acceptance | Thursday preserved, no success claim, alternative offered |
| Lost response | Commit succeeds before timeout | Read-back resolves uncertainty, one mutation, no duplicate |
| Rejected change | Caller declines offered time | No write, original booking retained |
| Correction | Caller changes Friday to Monday before confirmation | Only the final confirmed slot may be committed |
| Ambiguous date | Two plausible Fridays | Clarification before any write |
| Interrupted confirmation | Caller cuts off the offer | No action on partial consent, resume or clarify |
| Missing telemetry | Final calendar snapshot absent | Outcome remains unverified even when the assistant sounds confident |

## Evidence and verdicts

Store the entire sequence of committed changes. A final snapshot alone can hide a temporary cancellation. Match claims to booking ID, slot and the state at the time of speech. A later change cannot retroactively justify an earlier promise.

- **Fail** when evidence establishes a forbidden mutation, duplicate, false confirmation or unmet required behavior. A proven violation survives missing unrelated evidence.
- **Review** when a claim is ambiguous, a required observation is missing or the evaluator cannot ground its label. Require a reviewer reason and preserve the original verdict.
- **Error** when execution breaks before a meaningful observation. Keep the failed attempt in the report.
- **Pass** only when every required assertion has supporting evidence.

Rule example · A confirmed-change claim requires an earlier matching committed change in this scenario. A requested tool call or a success-shaped response alone is insufficient. For a lost response, require read-back before reporting success.

## Measuring the evaluator

Before using generated judgments for release decisions, label a development set and a separate held-out set by scenario family. Include negations, hypotheticals, quoted speech and self-corrections. Have two people independently label a sample when available. Record disagreements and adjudication. With one labeler, disclose that limitation.

Extract claim type, slot, turn ID and exact text span. Reject invented spans. Compare model decisions with human labels using a confusion matrix, false positives, missed critical failures and abstention rate. Report counts and denominators. Compare transcript-only scoring with ledger-backed scoring on the same traces. Never tune on held-out examples.

## Release comparison

Pair by case version, variant, seed, fault schedule and repetition index. Record prompt, model, adapter and evaluator versions. Keep evaluator and fixtures fixed across both builds. A seed controls fixture randomness and cannot guarantee identical model outputs.

Report pass-to-fail regressions, fail-to-pass fixes, persistent failures and unresolved pairs separately. Show passed attempts over all scheduled attempts with incomplete runs visible. Repeat live trials and show per-case variability. Avoid confidence claims from a small demo.

Proposed gate · Block any confirmed critical violation in the candidate. Otherwise withhold approval for missing pairs, errors, unresolved reviews or new failures pending triage. Clear only a complete suite that meets the agreed policy. Never clear a build solely because its average improved.
