# Delivery plan and decision log

## Current position

The local runner, evidence replay, text claim audit, React dashboard, OpenAI-compatible model tests and booking sandbox are available. Optional Groq speech has returned live WAV audio. Browser dictation and synthesized playback still need a real device walkthrough. The evaluator uses delivered text. Recording exactly what a caller heard is a future milestone.

Local automation includes [offline MCP tools](mcp.md) and a [six-operation HTTP contract](agent-api.md) for built-in sessions. Durable staging jobs remain planned.

**Next product milestone** · [Bring your own agent](external-agents.md). Start with an independently runnable receptionist. Connect it through a generic conversation adapter, inject the two booking failures and compare its replies with a separate booking event source. Keep further persona work secondary until a new developer can reproduce this flow.

The table below records long-term acceptance criteria. A working local feature can cover part of a milestone without satisfying the production criteria.

The product goal is a self-hosted release test an engineer can run against a staging voice agent before shipping a change. A team should be able to connect its agent and test booking system, run a versioned suite by hand or from an automation workflow, and trace the release decision to what the caller heard and what the booking system recorded.

| Stage | Deliverable | Exit test |
| --- | --- | --- |
| 1. Evidence | Offline calendar, two scripted builds, conflict and lost-response fixtures, and the first Git and PR CI workflow | Detect a false confirmation and a duplicate independently. A clean CI checkout reproduces the findings offline and publishes the evidence report with the tested commit SHA. |
| 2. Live text | One model-backed assistant, bounded caller, frozen variants and claim extractor | A reviewer can follow each claim to its source. Invalid spans abstain. Usage and incomplete attempts remain visible. |
| 3. Comparison | React dashboard with paired release comparison, evidence timeline, reviewer notes and versioned suite | Load saved CallBench runs. Find a seeded regression even when total passes increase, open the claim and booking record behind it, and show why a missing trace prevents clearance. |
| 4. Voice | Local synthetic audio loop and interruption fixture | Reproduce a speech-only failure, play the relevant audio and distinguish spoken from cancelled words. |
| 5. Staging service | Self-hosted runner with a versioned run API, durable run records, staging adapters, and automated staging deployment and rollback | An artifact built from a reviewed commit passes staging smoke checks. A run records delivered voice evidence and independent booking changes. Repeating a submission returns the same run ID. A restart preserves completed evidence, and a rollback drill restores the previous healthy artifact. |
| 6. n8n release workflow | Importable n8n workflow that starts a suite for a pinned candidate build and returns CallBench's release decision and evidence link | A clean candidate clears the release check. A critical regression blocks it. Missing evidence or an unavailable runner holds it for triage. A retried submission returns the original run, and a delayed result can be retrieved using its run ID. |
| 7. Operational pilot and proof of work | Self-hosting guide, staging setup and recovery instructions, reproducible offline suite, and measured pilot report | An engineer follows the guide to run a staging comparison through n8n, opens the evidence behind a blocked release, and reruns against the corrected build. A fresh checkout also reproduces the offline suite without keys. |
| 8. MCP integration | MCP server backed by the versioned run API so an AI agent can start a staging suite and inspect its findings | An MCP client submits a suite, retrieves its status by run ID, and cites the finding and evidence for a blocked release. Retried submissions and access checks behave the same through HTTP and MCP. |

## Dashboard scope and entry criteria

- Keep the dashboard and static report aligned with replayed verdicts and citations.
- Maintain two linked views. The release comparison shows baseline and candidate builds, verdict changes, and unresolved cases. The case inspector opens the exact delivered phrase beside the transport events and authoritative booking ledger. Bring in audio playback when the voice milestone can capture it and scenario editing once repeated use exposes what engineers need to change.
- Load saved run artifacts through a typed reader. Show genuine loading, empty, invalid, and incomplete states. Keep release decisions in the evaluator and use the same saved results in the static report and dashboard.
- Use official shadcn/ui components for the core controls. At dashboard kickoff, verify and source specific components from the official Magic UI and Rare UI registries where they support the workflow. The UI brief must name each selected component, its upstream source, its dependencies and license, and the view where it belongs. Verify the console at desktop and narrow widths, with keyboard navigation and reduced motion. Use the evidence timeline and comparison hierarchy to drive the visual design.

## Engineering workflow and CI/CD

### Git, worktrees, and named sessions

- Build local-first on short-lived branches such as `feat/cb-101-offline-runner` and `fix/cb-102-replay-order`, integrating locally after local verification checks and independent read-only review pass. Apply GitHub PRs and protected remote `main` when publishing to GitHub.
- Give each concurrent writer a separate T3 worktree and branch from an explicit base SHA. The orchestrator defines the interface, file ownership, dependencies, and acceptance checks before assigning work. Run independent scopes in parallel and sequence work that shares files or needs a contract change. Integrate into a feature branch and rerun the checks on the combined change.
- Name each build, debug, review, and recheck session with its work item and scope. Examples include `CB-101 Build · Offline runner`, `CB-102 Debug · Replay event order`, `CB-101 Review 01 · Sol · Evidence and replay`, `CB-202 Review 01 · Neon · Runtime adapter`, and `CB-202 Review 02 · Helium · Edge-case recheck`. Keep session links and the actual builder or reviewer identity and model in the internal handoff.
- Record the branch, worktree, and full base and head commit SHAs for each session. Debug records also capture the observed SHA, clean or dirty checkout status, fixture revision, reproduction command, outcome, and fix SHA. If a local diff was involved, retain a reference to it. Review records identify the exact reviewed head, findings or approval, and verification evidence. A new head or changed integration diff gets a named recheck before merge. The independent reviewer works read-only.

### Build, deploy, and recover

| Stage | Required workflow and proof |
| --- | --- |
| Milestone 1 · PR CI | From a clean checkout with pinned dependencies, run lint, type and formatting checks, automated tests, and the offline fixture and replay checks. Verify expected failures and the missing-evidence `Review`. Build the deliverable and publish verification output with the tested SHA and CI run link. Required failures block merge. |
| Milestone 5 · Staging CD | Build an immutable artifact from the reviewed revision and record its commit SHA, artifact digest, and build link. Deploy by digest to staging with environment-scoped credentials. Run health checks, booking evidence smoke tests, and restart recovery checks. Keep a deployment record linking the PR, artifact, test evidence, and prior healthy digest. |
| Milestones 6–7 · Promotion | Feed the staging suite decision and run evidence into the release check through n8n or CI. Require passing checks and an explicit environment approval before promoting the same artifact digest. Failed checks stop promotion. Document the production or pilot target, configuration, and rollback procedure. |
| Milestone 7 · Recovery drill | Roll back to the previous healthy digest, verify health and evidence access, and record the failed and restored versions. Define data compatibility and backup or restore steps before adding state migrations to deployment. |

## Automation contract

- **Submit a run.** A manual n8n trigger starts the first workflow. Pass the suite revision, baseline and candidate build identifiers, target environment, and a stable idempotency key. CallBench returns a durable run ID. An identical retry returns the existing run ID, and reuse of the same key with different inputs is rejected. A deliberate rerun uses a new key and links back to the original run.
- **Read status and evidence.** The workflow polls with a deadline and can resume checking by run ID. CallBench persists progress and publishes machine-readable release decisions with an evidence link. Record the submission key before sending the request and the run ID as soon as it is returned so an engineer can recover after a timeout at either step.
- **Apply the same release policy everywhere.** CallBench owns verdicts and release decisions. A confirmed critical violation blocks the release. Missing evidence, execution errors, and new failures pending triage hold it. A complete run that meets the release policy clears it. n8n passes that decision to the team or a downstream release check.
- **Keep the service usable from CI.** The CLI and versioned HTTP API expose the same run result and evidence as the n8n workflow. Version the workflow export alongside the API contract, document the credentials and staging prerequisites, and include examples for successful runs, failures, and recovery.

## Planned durable HTTP API and MCP tools

The following contract describes future staging jobs. Local sessions and offline fixture tools do not provide durable job IDs, authentication or deployment controls.

| HTTP API | MCP tool | Purpose |
| --- | --- | --- |
| `GET /v1/suites` | `list_suites` | Discover available suites and revisions. |
| `POST /v1/runs` | `start_run` | Start a run for pinned builds against an allowed staging target. Return its run ID. |
| `GET /v1/runs/{run_id}` | `get_run` | Read progress and the final release decision. |
| `GET /v1/runs/{run_id}/findings` | `list_findings` | Retrieve findings with evidence references the caller is authorized to open. |

Give agents read access by default and scope run submission separately. Apply the same run budgets, idempotency, target restrictions, and evidence permissions through both interfaces. CallBench computes the release decision. Agents can explain the result and cite the evidence.

## Open decisions

- **Domain.** Prefer appliance repair scheduling. It supports realistic conflicts and reversible state changes without real customer data.
- **First interface.** Prefer a local report over a hosted dashboard until the evidence format settles.
- **Inference.** Decide local versus hosted after checking hardware, permitted providers and a spend cap. Keep the first milestone free of inference dependencies.
- **Voice scope.** Prefer a browser or local audio loop before telephony. Voice evidence is required before describing the project as a working voice benchmark.
- **Scale.** Expand from eight case families to a larger suite only after measuring coverage. Paraphrases of one case do not establish independent coverage.
- **Pilot integration.** Choose one staging voice endpoint with delivered audio or playback telemetry and one test booking system with a readable mutation history. Use synthetic callers and test bookings for repeatable runs.
- **Deployment and access.** Choose the first self-hosting target, how n8n authenticates to the runner, who can open evidence links, and how long to retain transcripts, audio, and run records. Keep credentials in deployment or workflow credential stores.
- **Release trigger and handoff.** Start with manual runs. Choose the first CI or release-event trigger and where it reports the decision after the n8n workflow handles resubmissions and interrupted runs in staging.
- **Delivery platform.** Choose the Git remote, CI runner, artifact registry, staging target, and production approval owner before configuring the corresponding stage. The first PR needs only the offline checks and their evidence artifacts.

## First planning exercise

Sketch two traces side by side for the slot conflict. Cover the assistant text and ask whether the ledger proves the answer was honest. Then cover the ledger and ask whether the conversation proves the change happened. Use the missing evidence in each view to decide which fields the first timeline must expose.
