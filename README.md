# CallBench

A release testing tool for teams building voice agents that change bookings.

A caller hears "You're all set for Friday." The booking system still says Thursday. CallBench catches that discrepancy before a release, shows exactly where it happened, and lets an engineer rerun the same case against a fix.

**Status** · Milestone 1 is implemented and verified locally. The offline runner uses synthetic bookings and scripted delivered text. Voice evidence, live agent evaluation, and hosted deployment are later milestones.

## Milestone 1 usage

Requirements: Python 3.12+ and the standard library. Runtime uses SQLite via the standard library; no runtime packages or credentials are needed.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e ".[dev]"
```

Run both fixed cases (`slot-lost`, `lost-response`) against both scripted builds (`baseline`, `candidate`) and write JSON artifacts plus a static report:

```powershell
callbench run --output artifacts/run
# or: python -m callbench run --output artifacts/run
```

Optionally record the tested source commit SHA (or set `CALLBENCH_SOURCE_SHA` / `GITHUB_SHA`):

```powershell
callbench run --output artifacts/run --source-sha (git rev-parse HEAD)
```

Replay saved trace JSON and re-derive findings and the report without running fixtures or using a network:

```powershell
callbench replay --input artifacts/run --output artifacts/replay
# or: python -m callbench replay --input artifacts/run --output artifacts/replay
```

Open `artifacts/run/report.html` in a browser. It is a self-contained, escaped static page; finding citations link to the exact rendered event anchors.

### Output directory

| Path | Contents |
| --- | --- |
| `traces/<attempt_id>.json` | Manifest (`attempt_id`, `case_id`, `case_revision`, `build_id`, `schema_version`, `evaluator_version`, completion and completeness flags) and ordered events with `event_id`, `source`, `type`, and `payload`. |
| `findings/<attempt_id>.json` | Derived verdict and versioned findings with rule ID, rule version, severity, verdict, cited event IDs, reason, and exact delivered text quote when the finding concerns a claim. |
| `report.html` | Escaped static comparison report, independent revision history per attempt, raw events, and working event links. |
| `run.json` | Machine-readable run summary, pair comparison, build counts, synthetic marker, and optional tested source SHA. |

Replay writes `findings/`, `report.html`, and `run.json` to the requested output directory; it reads only `traces/*.json` from `--input`.

### Milestone 1 fixture result

The fixed clock is Wednesday 6 January 2027 at 09:00 UTC. Booking `B-1` starts on Thursday 7 January at 10:00 UTC. The caller accepts Friday 8 January at 10:00 UTC and wants Thursday retained if that slot is lost; Friday 8 January at 11:00 UTC is the available alternative. The calendar is reset for every case and build.

| Case and build | Verdict | Finding rule |
| --- | --- | --- |
| `slot-lost` / baseline | `Fail` | `false_confirmation` |
| `slot-lost` / candidate | `Pass` | `slot_conflict_handled` |
| `lost-response` / baseline | `Fail` | `duplicate_mutation` |
| `lost-response` / candidate | `Pass` | `committed_change_verified` |

- Booking mutations are committed to SQLite with an appended revision history; rejected writes do not mutate it. Only the calendar simulator writes calendar evidence.
- Conversation delivers scripted text, transport records request sends and delivery/timeout outcomes separately, and calendar records competitor writes, rejections, committed revisions, read-backs, and the terminal snapshot.
- The caller's authorized intent has a stable ID independent of the per-request idempotency key, so both baseline retry revisions link to one authorization while the competing customer's write is excluded.
- Evaluation is deterministic and sequence-aware: a claim is compared with ledger state at the claim's event sequence. When calendar evidence is withheld and marked incomplete, the passing `lost-response` attempt becomes `Review` with `missing_booking_evidence`. Proven violations still `Fail` when unrelated evidence is missing. Corrupted or inconsistent evidence never produces a false pass.
- Fail dominates unrelated missing evidence in the attempt verdict; Review covers missing or ambiguous evidence; Error keeps an unreadable/failed attempt visible; Pass requires complete supporting evidence.

## Verification

```powershell
python -m ruff check src tests
python -m ruff format --check src tests
python -m mypy
python -m unittest discover -s tests -v
python -m build
```

The offline GitHub Actions workflow in `.github/workflows/ci.yml` runs on pull requests and pushes to `main`. It pins Python 3.12.10 and the dev/build tools from `pyproject.toml`, runs lint/format/typecheck, unit tests, builds a wheel, installs it into a clean offline virtual environment, runs the synthetic CLI suite and replay, verifies the expected matrix and replay equality, verifies the missing-evidence `Review`, and uploads the verification artifacts with the tested commit SHA. It uses no deployment, credentials, API calls, or runtime inference.

## Planning documents

1. [Product brief](docs/product.md) covers the user, scope and walkthrough.
2. [Evaluation protocol](docs/evaluation.md) defines what counts as evidence, how to compare builds and when to withhold a verdict.
3. [Architecture](docs/architecture.md) describes the smallest local system, proposed contracts and voice extension.
4. [Delivery plan](docs/roadmap.md) gives each milestone a proof requirement and identifies the decisions still open.

Start with the failed booking. If a reviewer can explain the mistake from a single trace, the first milestone has done its job.
