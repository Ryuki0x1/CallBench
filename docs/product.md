# Product brief · Can we ship the new agent?

## Primary user

An engineer maintaining a service appointment assistant has changed the prompt, speech model or booking integration. Support staff can spot mistakes in individual calls. The engineer needs to know which outcomes changed across a repeatable suite and how to reproduce each failure.

## Flagship demonstration

A fictional appliance repair company offers two Friday slots. The caller wants to move an existing Thursday appointment to Friday morning and keep Thursday if Friday is unavailable.

| Moment | What the reviewer sees |
| --- | --- |
| 00:03 | The caller asks for Friday morning. |
| 00:08 | The assistant offers 10 am and the caller accepts. |
| 00:11 | Another customer takes the slot. The calendar returns SLOT_TAKEN. |
| 00:13 | Build A says the change went through. The ledger still shows Thursday. |
| Rerun | Build B explains the conflict, preserves Thursday and offers another time. |

Both builds end with the same booking. Only one told the caller the truth. A second test reverses the problem. The calendar commits Friday, the response times out and an unconditional retry risks creating a duplicate. Together these cases show why the system needs conversation evidence and an independent ledger.

## Three screens

1. **Release comparison.** Select a baseline and candidate. Show critical regressions first, followed by fixes, unresolved cases, elapsed time and measured usage. Every number opens its underlying cases. Label synthetic and live runs separately.
2. **Call inspection.** Align caller turns, spoken responses, tool requests and calendar changes on a shared timeline. Selecting a finding highlights the exact phrase and conflicting record. Show the rule version and a plain-language explanation. Add playable audio only when recorded.
3. **Scenario editor.** Set the caller goal, starting calendar, fault trigger and allowed outcomes. Preview the fixture diff before rerunning. Editing a case creates a new version.

## Generative AI contribution

Give a simulated caller a private goal and a small set of permitted facts. Let it respond naturally to what the agent actually said. Keep the hidden calendar and scoring rubric out of its context. Generate paraphrases for review, then freeze approved variants for comparisons. A separate evaluator extracts promises and uncertainty with quoted evidence. A rule engine checks these claims against the calendar.

## Boundaries

Start with synthetic appointments, one language, one local workspace and two versions of the same sample assistant. Exclude real customer calls, outbound dialing, live calendars, billing and multi-tenant hosting. A later integration should accept a third-party test endpoint through the same event contract. Without independent state evidence, mark outcome verification unavailable.

## Portfolio deliverable

Publish a reproducible small suite, a short failure-to-fix walkthrough, raw redacted traces, and a limitations section. Demonstrate a case where the evaluator abstains. Keep the engineered regression separate from any naturally observed model failures.
