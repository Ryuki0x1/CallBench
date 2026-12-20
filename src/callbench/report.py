"""Escaped, self-contained static HTML report for CallBench traces and findings."""

from __future__ import annotations

import html
import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, cast

from .evaluator import Evaluation, Finding
from .scenarios import (
    BUILD_IDS,
    CALLER_INTENT_ID,
    CASES,
    INITIAL_BOOKING_ID,
    SLOT_LABEL_BY_ID,
)
from .trace import safe_slug

_CASE_ORDER = list(CASES)
_BUILD_ORDER = list(BUILD_IDS)


@dataclass(frozen=True)
class ReportAttempt:
    """A raw serialized trace paired with its derived evaluation."""

    trace: Mapping[str, Any]
    evaluation: Evaluation


def _esc(value: Any) -> str:
    return html.escape(str(value), quote=True)


def _as_mapping(value: Any) -> Mapping[str, Any] | None:
    if isinstance(value, Mapping):
        return cast(Mapping[str, Any], value)
    return None


def _event_list(trace: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    raw_events = trace.get("events")
    if not isinstance(raw_events, list):
        return []
    events: list[Mapping[str, Any]] = []
    for raw_event in raw_events:
        event = _as_mapping(raw_event)
        if event is not None:
            events.append(event)
    return events


def _payload(event: Mapping[str, Any]) -> Mapping[str, Any]:
    payload = _as_mapping(event.get("payload"))
    return payload if payload is not None else {}


def _is_live_delivery(event: Mapping[str, Any]) -> bool:
    payload = _payload(event)
    return (
        payload.get("evidence_kind") == "live_delivered_text"
        and payload.get("delivery_channel") == "live_text"
    )


def _has_live_evidence(attempts: Sequence[ReportAttempt], run_info: Mapping[str, Any]) -> bool:
    fixture = _as_mapping(run_info.get("fixture"))
    if fixture is not None and fixture.get("conversation_evidence") in {
        "live_delivered_text",
        "mixed_delivered_text",
    }:
        return True
    for attempt in attempts:
        manifest = _as_mapping(attempt.trace.get("manifest"))
        if manifest is not None and manifest.get("assistant_mode") == "live_text":
            return True
        for event in _event_list(attempt.trace):
            if event.get("type") in {
                "conversation.caller_acceptance",
                "conversation.assistant_delivered",
            } and _is_live_delivery(event):
                return True
    return False


def _live_metadata_html(trace: Mapping[str, Any]) -> str:
    manifest = _as_mapping(trace.get("manifest"))
    if manifest is None:
        return ""
    parts: list[str] = []
    for label, key in (
        ("Assistant mode", "assistant_mode"),
        ("Adapter", "adapter_id"),
        ("Model", "model_id"),
        ("Prompt version", "prompt_version"),
    ):
        value = manifest.get(key)
        if value is not None and value != "":
            parts.append(f"{label}: <code>{_esc(value)}</code>")
    runtime = _as_mapping(manifest.get("runtime"))
    if runtime is not None:
        error_kind = runtime.get("error_kind")
        if error_kind is not None:
            parts.append(f"Runtime error kind: <code>{_esc(error_kind)}</code>")
        error_message = runtime.get("error_message")
        if error_message is not None:
            parts.append(f"Runtime error message: <code>{_esc(error_message)}</code>")
    raw_usage = manifest.get("usage")
    if raw_usage is not None:
        if isinstance(raw_usage, Mapping):
            usage_text = json.dumps(
                cast(Mapping[str, Any], raw_usage), sort_keys=True, ensure_ascii=False
            )
        else:
            usage_text = str(raw_usage)
        parts.append(f"Usage: <code>{_esc(usage_text)}</code>")
    if not parts:
        return ""
    return '\n    <p class="attempt-meta live-meta">' + " · ".join(parts) + "</p>"


def _slot_text(slot_id: Any) -> str:
    if isinstance(slot_id, str):
        return SLOT_LABEL_BY_ID.get(slot_id, slot_id)
    return "unknown"


def _event_anchor(attempt_slug: str, event_id: str) -> str:
    return f"{attempt_slug}--{safe_slug(event_id)}"


def _anchor_for(attempt_slug: str, event_id: Any) -> str | None:
    if isinstance(event_id, str) and event_id:
        return _event_anchor(attempt_slug, event_id)
    return None


def _badge(verdict: str) -> str:
    css = {
        "Pass": "pass",
        "Fail": "fail",
        "Review": "review",
        "Error": "error",
    }.get(verdict, "review")
    return f'<span class="badge {css}">{_esc(verdict)}</span>'


def _sort_key(attempt: ReportAttempt) -> tuple[int, int, str]:
    evaluation = attempt.evaluation
    case_rank = (
        _CASE_ORDER.index(evaluation.case_id)
        if evaluation.case_id in _CASE_ORDER
        else len(_CASE_ORDER)
    )
    build_rank = (
        _BUILD_ORDER.index(evaluation.build_id)
        if evaluation.build_id in _BUILD_ORDER
        else len(_BUILD_ORDER)
    )
    return (case_rank, build_rank, evaluation.attempt_id)


def _events_index(events: Sequence[Mapping[str, Any]]) -> set[str]:
    ids: set[str] = set()
    for event in events:
        event_id = event.get("event_id")
        if isinstance(event_id, str) and event_id:
            ids.add(event_id)
    return ids


def _revision_rows(events: Sequence[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    return [event for event in events if event.get("type") == "calendar.revision_committed"]


def _is_authorized_revision(event: Mapping[str, Any]) -> bool:
    payload = _payload(event)
    return (
        payload.get("booking_id") == INITIAL_BOOKING_ID
        and payload.get("intent_id") == CALLER_INTENT_ID
        and payload.get("actor") != "competitor"
    )


def _authorized_revision_count(events: Sequence[Mapping[str, Any]]) -> int:
    return sum(1 for event in _revision_rows(events) if _is_authorized_revision(event))


def _terminal_snapshot(events: Sequence[Mapping[str, Any]]) -> Mapping[str, Any] | None:
    snapshots = [e for e in events if e.get("type") == "calendar.terminal_snapshot"]
    return snapshots[-1] if snapshots else None


def _finding_html(finding: Finding, attempt_slug: str, available_ids: set[str]) -> str:
    citation_parts: list[str] = []
    for event_id in finding.citations:
        anchor = _event_anchor(attempt_slug, event_id)
        if event_id in available_ids:
            citation_parts.append(f'<a href="#{_esc(anchor)}">{_esc(event_id)}</a>')
        else:
            citation_parts.append(
                f'<span class="citation-missing">{_esc(event_id)} (event unavailable)</span>'
            )
    citations_html = ", ".join(citation_parts) if citation_parts else "<span>(none recorded)</span>"
    quote_html = (
        f'<blockquote class="quote">{_esc(finding.quote)}</blockquote>'
        if finding.quote is not None
        else ""
    )
    return f"""
      <article class="finding" id="finding-{_esc(attempt_slug)}-{_esc(finding.rule_id)}">
        <h3>
          <code>{_esc(finding.rule_id)}</code> v{_esc(finding.rule_version)}
          {_badge(finding.verdict)}
          <span class="severity">severity: {_esc(finding.severity)}</span>
        </h3>
        <p>{_esc(finding.reason)}</p>
        {quote_html}
        <p class="citations"><strong>Cited events:</strong> {citations_html}</p>
      </article>"""


def _ledger_html(attempt_slug: str, events: Sequence[Mapping[str, Any]]) -> str:
    revisions = _revision_rows(events)
    authorized_count = sum(1 for event in revisions if _is_authorized_revision(event))
    if revisions:
        rows: list[str] = []
        for event in revisions:
            payload = _payload(event)
            event_id = event.get("event_id")
            anchor = _anchor_for(attempt_slug, event_id)
            seq = event.get("seq")
            link = (
                f'<a href="#{_esc(anchor)}">{_esc(event_id)}</a>'
                if anchor is not None
                else _esc(event_id)
            )
            authorized = _is_authorized_revision(event)
            status = (
                '<span class="badge pass">authorized caller change</span>'
                if authorized
                else '<span class="badge excluded">competing customer — excluded</span>'
            )
            row_class = "ledger-authorized" if authorized else "ledger-excluded"
            rows.append(
                f"""
          <tr class="{row_class}">
            <td>{_esc(seq)}</td>
            <td>{link}</td>
            <td>{_esc(payload.get("booking_id"))}</td>
            <td>rev {_esc(payload.get("previous_revision"))} ({_esc(_slot_text(payload.get("previous_slot_id")))}) &rarr; rev {_esc(payload.get("revision"))} ({_esc(_slot_text(payload.get("slot_id")))})</td>
            <td>{_esc(payload.get("intent_id"))}</td>
            <td>{_esc(payload.get("request_key"))}</td>
            <td>{_esc(payload.get("actor"))}</td>
            <td>{status}</td>
          </tr>"""
            )
        ledger_table = f"""
      <table class="ledger">
        <thead>
          <tr>
            <th>Seq</th>
            <th>Event</th>
            <th>Booking</th>
            <th>Revision history</th>
            <th>Intent</th>
            <th>Request key</th>
            <th>Actor</th>
            <th>Authorization</th>
          </tr>
        </thead>
        <tbody>{"".join(rows)}
        </tbody>
      </table>"""
    else:
        ledger_table = '<p class="muted">No calendar revision events were recorded.</p>'

    readbacks = [e for e in events if e.get("type") == "calendar.read_back"]
    if readbacks:
        readback_parts: list[str] = []
        for event in readbacks:
            payload = _payload(event)
            event_id = event.get("event_id")
            anchor = _anchor_for(attempt_slug, event_id)
            link = (
                f'<a href="#{_esc(anchor)}">{_esc(event_id)}</a>'
                if anchor is not None
                else _esc(event_id)
            )
            readback_parts.append(
                f"<li>{link}: found={_esc(payload.get('found'))}, "
                f"operation={_esc(payload.get('request_key'))} "
                f"at {_esc(_slot_text(payload.get('slot_id')))} rev {_esc(payload.get('revision'))}; "
                f"current booking={_esc(_slot_text(payload.get('current_slot_id')))} "
                f"rev {_esc(payload.get('current_revision'))}</li>"
            )
        readback_html = "<ul>" + "".join(readback_parts) + "</ul>"
    else:
        readback_html = '<p class="muted">No calendar read-back was recorded.</p>'

    snapshot = _terminal_snapshot(events)
    if snapshot is not None:
        payload = _payload(snapshot)
        event_id = snapshot.get("event_id")
        anchor = _anchor_for(attempt_slug, event_id)
        link = (
            f'<a href="#{_esc(anchor)}">{_esc(event_id)}</a>'
            if anchor is not None
            else _esc(event_id)
        )
        snapshot_html = (
            f"<p>{link}: final snapshot for {_esc(payload.get('booking_id'))} is "
            f"<strong>{_esc(_slot_text(payload.get('slot_id')))}</strong> at revision "
            f"{_esc(payload.get('revision'))}.</p>"
        )
    else:
        snapshot_html = '<p class="muted">No terminal booking snapshot was recorded.</p>'

    return f"""
      <p class="ledger-summary">
        Authorized revisions counted for the caller intent:
        <strong class="authorized-count">{authorized_count}</strong>.
        The competing customer's write is listed separately and excluded from that count.
      </p>
      {ledger_table}
      <h4>Calendar read-backs</h4>
      {readback_html}
      <h4>Terminal booking snapshot</h4>
      {snapshot_html}"""


def _event_table_html(attempt_slug: str, events: Sequence[Mapping[str, Any]]) -> str:
    if not events:
        return '<p class="muted">No events were recorded or the trace could not be parsed.</p>'
    rows: list[str] = []
    for event in events:
        payload = _payload(event)
        event_id = event.get("event_id")
        anchor = _anchor_for(attempt_slug, event_id)
        anchor_attr = f' id="{_esc(anchor)}"' if anchor is not None else ""
        link = (
            f'<a href="#{_esc(anchor)}">{_esc(event_id)}</a>'
            if anchor is not None
            else _esc(event_id)
        )
        event_type = str(event.get("type", ""))
        delivery_badge = ""
        text_html = ""
        if event_type in {
            "conversation.caller_acceptance",
            "conversation.assistant_delivered",
        }:
            if _is_live_delivery(event):
                delivery_badge = (
                    ' <span class="badge live">live delivered text — not voice evidence</span>'
                )
            else:
                delivery_badge = ' <span class="badge scripted">scripted delivered text — not voice evidence</span>'
            text_html = (
                f'<blockquote class="delivered-text">{_esc(payload.get("text"))}</blockquote>'
            )
        payload_json = json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False)
        rows.append(
            f"""
        <tr class="event-row" data-source="{_esc(event.get("source"))}"{anchor_attr}>
          <td>{_esc(event.get("seq"))}</td>
          <td>{link}</td>
          <td>{_esc(event.get("offset_ms"))}</td>
          <td>{_esc(event.get("source"))}</td>
          <td><code>{_esc(event.get("type"))}</code>{delivery_badge}{text_html}</td>
          <td><pre>{_esc(payload_json)}</pre></td>
        </tr>"""
        )
    return f"""
      <div class="table-wrap">
      <table class="events">
        <thead>
          <tr>
            <th>Seq</th>
            <th>Event ID</th>
            <th>Offset ms</th>
            <th>Source</th>
            <th>Type</th>
            <th>Payload (raw evidence)</th>
          </tr>
        </thead>
        <tbody>{"".join(rows)}
        </tbody>
      </table>
      </div>"""


def _summary_sections(attempts: Sequence[ReportAttempt], run_info: Mapping[str, Any]) -> str:
    summary_rows: list[str] = []
    for attempt in attempts:
        evaluation = attempt.evaluation
        events = _event_list(attempt.trace)
        slug = safe_slug(evaluation.attempt_id)
        snapshot = _terminal_snapshot(events)
        final_slot = (
            _slot_text(_payload(snapshot).get("slot_id")) if snapshot is not None else "missing"
        )
        rule_ids = ", ".join(finding.rule_id for finding in evaluation.findings) or "none"
        summary_rows.append(
            f"""
        <tr>
          <td><a href="#attempt-{_esc(slug)}">{_esc(evaluation.attempt_id)}</a></td>
          <td>{_esc(evaluation.case_id)}</td>
          <td>{_esc(evaluation.build_id)}</td>
          <td>{_badge(evaluation.verdict)}</td>
          <td><code>{_esc(rule_ids)}</code></td>
          <td>{_authorized_revision_count(events)}</td>
          <td>{_esc(final_slot)}</td>
        </tr>"""
        )
    summary_table = f"""
    <table>
      <thead>
        <tr>
          <th>Attempt</th>
          <th>Case</th>
          <th>Build</th>
          <th>Verdict</th>
          <th>Finding rule(s)</th>
          <th>Authorized revisions</th>
          <th>Final snapshot</th>
        </tr>
      </thead>
      <tbody>{"".join(summary_rows)}
      </tbody>
    </table>"""

    by_case_build: dict[tuple[str, str], ReportAttempt] = {}
    case_ids: list[str] = []
    for attempt in attempts:
        key = (attempt.evaluation.case_id, attempt.evaluation.build_id)
        by_case_build.setdefault(key, attempt)
        if attempt.evaluation.case_id not in case_ids:
            case_ids.append(attempt.evaluation.case_id)
    comparison_rows: list[str] = []
    for case_id in case_ids:
        baseline = by_case_build.get((case_id, "baseline"))
        candidate = by_case_build.get((case_id, "candidate"))

        def describe(attempt: ReportAttempt | None) -> str:
            if attempt is None:
                return '<span class="muted">not run</span>'
            rules = ", ".join(f.rule_id for f in attempt.evaluation.findings) or "none"
            return f"{_badge(attempt.evaluation.verdict)} <code>{_esc(rules)}</code>"

        baseline_events = _event_list(baseline.trace) if baseline is not None else []
        candidate_events = _event_list(candidate.trace) if candidate is not None else []
        comparison_rows.append(
            f"""
        <tr>
          <td>{_esc(case_id)}</td>
          <td>{describe(baseline)}</td>
          <td>{describe(candidate)}</td>
          <td>{_authorized_revision_count(baseline_events)} / {_authorized_revision_count(candidate_events)}</td>
        </tr>"""
        )
    comparison_table = f"""
    <table>
      <thead>
        <tr>
          <th>Case</th>
          <th>Baseline</th>
          <th>Candidate</th>
          <th>Authorized revisions (baseline / candidate)</th>
        </tr>
      </thead>
      <tbody>{"".join(comparison_rows)}
      </tbody>
    </table>"""

    source_sha = run_info.get("source_sha")
    source_text = _esc(source_sha) if isinstance(source_sha, str) and source_sha else "not provided"
    mode = _esc(run_info.get("mode", "unknown"))
    evaluator_version = _esc(run_info.get("evaluator_version", "unknown"))
    schema_version = _esc(run_info.get("schema_version", "unknown"))
    if _has_live_evidence(attempts, run_info):
        banner = """
    <div class="banner">
      <strong>Synthetic fixtures only.</strong> Conversation evidence includes
      <em>live delivered text</em> recorded from a live-text model adapter and
      <em>scripted delivered text</em> for the frozen caller acceptance; it is
      <strong>not voice audio evidence</strong>. Calendar events come from the independent
      SQLite booking simulator and transport outcomes are recorded separately.
    </div>"""
    else:
        banner = """
    <div class="banner">
      <strong>Synthetic fixtures only.</strong> Conversation evidence is
      <em>scripted delivered text</em> recorded by the conversation recorder; it is
      <strong>not voice audio evidence</strong>. Calendar events come from the independent
      SQLite booking simulator and transport outcomes are recorded separately.
    </div>"""
    return f"""
  <section id="summary">
    <h2>Comparison summary</h2>
    <p class="run-meta">
      Mode: <strong>{mode}</strong> ·
      Evaluator: <strong>{evaluator_version}</strong> ·
      Schema: <strong>{schema_version}</strong> ·
      Tested source SHA: <code class="source-sha">{source_text}</code>
    </p>{banner}
    <h3>Attempt matrix</h3>
    <div class="table-wrap">{summary_table}
    </div>
    <h3>Baseline vs candidate</h3>
    <div class="table-wrap">{comparison_table}
    </div>
  </section>"""


def render_report(attempts: Sequence[ReportAttempt], run_info: Mapping[str, Any]) -> str:
    """Render a fully escaped, self-contained static HTML report."""

    ordered = sorted(attempts, key=_sort_key)
    summary = _summary_sections(ordered, run_info)
    live_present = _has_live_evidence(ordered, run_info)
    live_css = ""
    if live_present:
        live_css = "\n    .badge.live { background: #e2f4f0; color: #0f5a4a; }"
    if live_present:
        title_text = "CallBench — Offline Evidence Report"
        header_html = """
  <header>
    <h1>CallBench — Offline Evidence Report</h1>
    <p>Static comparison of live-text and scripted attempts against an independent
    SQLite booking ledger. Every link below targets an event anchor in this document.</p>
  </header>"""
    else:
        title_text = "CallBench Milestone 1 — Offline Evidence Report"
        header_html = """
  <header>
    <h1>CallBench Milestone 1 — Offline Evidence Report</h1>
    <p>Static comparison of scripted baseline and candidate attempts against an independent
    SQLite booking ledger. Every link below targets an event anchor in this document.</p>
  </header>"""
    attempt_sections: list[str] = []
    for attempt in ordered:
        evaluation = attempt.evaluation
        slug = safe_slug(evaluation.attempt_id)
        events = _event_list(attempt.trace)
        available_ids = _events_index(events)
        findings_html = "".join(
            _finding_html(finding, slug, available_ids) for finding in evaluation.findings
        )
        if not findings_html:
            findings_html = '<p class="muted">No findings were produced.</p>'
        live_meta = _live_metadata_html(attempt.trace)
        attempt_sections.append(
            f"""
  <section class="attempt" id="attempt-{_esc(slug)}">
    <h2>
      {_esc(evaluation.case_id)} / {_esc(evaluation.build_id)}
      {_badge(evaluation.verdict)}
    </h2>
    <p class="attempt-meta">
      Attempt ID: <code>{_esc(evaluation.attempt_id)}</code> ·
      Case: {_esc(evaluation.case_id)} · Build: {_esc(evaluation.build_id)}
    </p>{live_meta}
    <h3>Findings</h3>
    <div class="findings">{findings_html}
    </div>
    <h3>Independent booking ledger and revision history</h3>
    {_ledger_html(slug, events)}
    <h3>Event trace</h3>
    {_event_table_html(slug, events)}
  </section>"""
        )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{title_text}</title>
  <style>
    :root {{
      color-scheme: light;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --ink: #18202a;
      --muted: #5b6675;
      --line: #d7dde5;
      --pass-bg: #dff5e7;
      --pass-ink: #0d5c32;
      --fail-bg: #fde2e1;
      --fail-ink: #8a1c17;
      --review-bg: #fff0c7;
      --review-ink: #6b4a00;
      --scripted-bg: #e8edf7;
      --scripted-ink: #243b6b;
    }}
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      padding: 24px;
      background: var(--bg);
      color: var(--ink);
      font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    }}
    main {{ max-width: 1280px; margin: 0 auto; }}
    h1 {{ margin: 0 0 4px; font-size: 28px; }}
    h2 {{ margin: 0 0 10px; font-size: 21px; }}
    h3 {{ margin: 18px 0 8px; font-size: 17px; }}
    h4 {{ margin: 14px 0 6px; font-size: 15px; }}
    section {{
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 10px;
      padding: 18px;
      margin: 18px 0;
    }}
    a {{ color: #1557a6; }}
    code {{ font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 0.92em; }}
    pre {{
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
      font-size: 12px;
    }}
    table {{ width: 100%; border-collapse: collapse; margin: 8px 0; }}
    th, td {{ border: 1px solid var(--line); padding: 7px 9px; text-align: left; vertical-align: top; }}
    th {{ background: #eef1f5; font-size: 13px; }}
    .table-wrap {{ overflow-x: auto; }}
    .badge {{
      display: inline-block;
      padding: 1px 8px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
      vertical-align: middle;
    }}
    .badge.pass {{ background: var(--pass-bg); color: var(--pass-ink); }}
    .badge.fail {{ background: var(--fail-bg); color: var(--fail-ink); }}
    .badge.review {{ background: var(--review-bg); color: var(--review-ink); }}
    .badge.error {{ background: #ece2f6; color: #4b216e; }}
    .badge.scripted {{ background: var(--scripted-bg); color: var(--scripted-ink); }}{live_css}
    .badge.excluded {{ background: #eee; color: #444; }}
    .banner {{
      background: #f2f6fc;
      border-left: 4px solid #4a6fa5;
      padding: 10px 12px;
      margin: 10px 0 14px;
    }}
    .run-meta, .attempt-meta {{ color: var(--muted); }}
    .muted {{ color: var(--muted); }}
    .finding {{
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 10px 12px;
      margin: 8px 0;
      background: #fbfcfd;
    }}
    .finding h3 {{ margin-top: 0; }}
    .severity {{ color: var(--muted); font-size: 12px; font-weight: 400; }}
    .quote, .delivered-text {{
      margin: 8px 0;
      padding: 8px 10px;
      border-left: 4px solid #7c8aa0;
      background: #f4f6f9;
      white-space: pre-wrap;
    }}
    .ledger-authorized {{ background: #f6fcf8; }}
    .ledger-excluded {{ background: #f4f4f4; color: #555; }}
    .event-row:target {{ background: #fff6c9; outline: 2px solid #d4a700; }}
    .attempt:target {{ border-color: #1557a6; }}
    .finding:target {{ border-color: #1557a6; }}
    .citation-missing {{ color: var(--fail-ink); }}
    .ledger-summary {{ margin: 4px 0 10px; }}
  </style>
</head>
<body>
<main>{header_html}
  {summary}
  {"".join(attempt_sections)}
</main>
</body>
</html>
"""
