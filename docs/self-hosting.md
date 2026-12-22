# Self-host CallBench on a workstation

The supported deployment is a local Python process bound to loopback. Build the React dashboard once and let the same process serve the static files and API. The offline suite can also run without a web server, Node.js or credentials.

## Install and run

From the repository root, install Python 3.12+ with SQLite and Node.js 24.15.0 (the CI version) with npm. These examples use PowerShell. On macOS or Linux use `python3 -m venv .venv` and `source .venv/bin/activate` for the first two lines.

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -e .
python -m callbench run --output artifacts/first-run
npm --prefix dashboard ci
npm --prefix dashboard run build
python -m callbench serve --host 127.0.0.1 --port 8765 --static-dir dashboard/dist
```

Installation may download packages. After setup the scripted run needs no model service. Open [CallBench](http://127.0.0.1:8765) and choose **Load Local Run**. Select the generated directory. Expect two failed baseline attempts and two passing candidates. [Health](http://127.0.0.1:8765/api/v1/health) should return JSON. The standalone report is at `artifacts/first-run/report.html`.

Stop with Ctrl+C. Activate the environment and repeat the last command to restart. Rebuild the dashboard after frontend changes. In-memory sessions end with the process. Save reports before restarting and keep artifact directories private.

## Choose a workflow

- **Development** — Run the plain bridge and Vite separately for hot reload. Follow [getting started](getting-started.md) for a hosted model or a local endpoint. A hosted model can receive the conversation and incur charges.
- **Voice** — Stop the plain bridge and follow the [voice launcher guide](local-voice.md). Use the Vite server for this path. The launcher accepts a hidden prompt or one named Infisical secret. Browser speech recognition may use external services.
- **Automation** — Use [offline MCP](mcp.md) for reproducible fixture evidence, or the [HTTP contract](agent-api.md) for local interactive sessions. Run a separate bridge without provider credentials for built-in tools. Never pass session IDs from untrusted sources.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Python cannot find callbench | Activate the environment used for installation and rerun the editable install from the repository root. |
| Blank page or 404 | Verify dashboard/dist/index.html exists. Start the server from the repository root with the static directory argument. |
| Address already in use | Stop the previous bridge. For a single-process setup, select another port and change the browser URL to match. The Vite proxy expects 8765. |
| A case shows Review | Inspect which evidence is missing. Preserve the trace and reproduce it before making a release decision. |
| Chat provider unavailable | Configure the named credential in the server process and restart. Approve a custom credential destination explicitly. Keep keys out of browser fields, source and logs. |

## Deployment limits

Do not expose this bridge through a public tunnel, ingress or port forwarding. Host and Origin checks do not authenticate users. For the offline CLI, static dashboard and reports, use the [local Docker Compose guide](containers.md). Compose excludes the bridge. Kubernetes and managed cloud deployments remain unsupported. A shared service still needs authenticated access, tenant separation, scoped secrets, durable jobs, retention policies and recovery testing. Those are [planned engineering milestones](roadmap.md).
