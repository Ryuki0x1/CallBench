# Run CallBench and connect your own model

Use synthetic data throughout. CallBench owns the booking sandbox, tool execution and evaluation. An OpenAI-compatible model can decide which tools to call. A phone number, production calendar and paid model are all optional for the first run.

## First run without credentials

Start from the repository root with Python 3.12+, Node.js 24.15.0 (the CI version) and npm. These examples use PowerShell. On macOS or Linux activate the environment with `source .venv/bin/activate`.

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -e .
python -m callbench run --output artifacts/first-run
python -m callbench serve --host 127.0.0.1 --port 8765
```

In a second terminal at the repository root, install dashboard dependencies and launch Vite.

```powershell
cd dashboard
npm ci
npm run dev
```

Open the URL Vite prints. Choose **Load Local Run** and select `artifacts/first-run`. Expect two baseline failures and two candidate passes. In **Case Inspector**, compare the Friday confirmation with the rejected write for `slot-lost`. For `lost-response`, compare the duplicate baseline change with the candidate's read-back of the committed change. The [fixture reference](reference.md#milestone-1-fixture-result) lists each rule.

For a manual test, open **Live Agent Test**, select **Honest** or **Buggy**, and ask “Move my Thursday booking to Friday at 10. Keep Thursday if Friday is taken.” Compare the reply with the ledger. Use a new session to reset the booking. If you see demo mode, check that the bridge is running and reload the page.

## Connect your model

Use a chat completions endpoint that supports tool calls. CallBench supplies the booking tools and prompt. A hosted phone agent, webhook or production calendar needs a separate adapter. Start with one case to control cost.

**Local model.** With your own compatible server running, substitute its base URL and installed model ID. This example assumes an unauthenticated loopback server. Run from the root in an activated environment.

```powershell
python -m callbench run-live --case slot-lost --base-url http://127.0.0.1:11434/v1 --model llama3.2 --no-api-key --output artifacts/local-model
```

**Hosted model.** Run `python -m callbench providers` to find the preset and expected environment variable. Supply only that credential to the bridge process through your secret manager. Alternatively, stop the existing bridge and use this hidden PowerShell prompt in a fresh terminal with the virtual environment active.

```powershell
$key = Read-Host "OpenAI API key" -AsSecureString
try {
    $env:OPENAI_API_KEY = [System.Net.NetworkCredential]::new("", $key).Password
    python -m callbench serve
} finally {
    Remove-Item Env:OPENAI_API_KEY -ErrorAction SilentlyContinue
    $key.Dispose()
}
```

In **Live Agent Test**, select the live endpoint mode, choose the matching provider and enter a model ID available to your account. Use the variable name `OPENAI_API_KEY` where requested. Never paste a key into the dashboard. Hosted requests send conversation and tool data to the provider and may incur charges.

**Custom gateway.** Use the same prompt pattern with your own variable name, such as `MY_CHAT_KEY`. Replace the server command with the following, substituting a trusted HTTPS base URL. Enter the same base URL and variable name in the dashboard.

```powershell
python -m callbench serve --allow-endpoint "https://gateway.example.com/v1=MY_CHAT_KEY"
```

For a CLI run with a preset, use the [live suite examples](reference.md#2-cli-live-suite-and-release-comparison). Load the resulting directory as above. Use a fresh output directory per model or prompt revision. Replay saved evidence without another model call.

```powershell
python -m callbench replay --input artifacts/first-run --output artifacts/first-replay
```

## Add speech or restart

Browser **Read aloud** and microphone dictation depend on browser support and permissions. The browser may use online services. [Groq setup and troubleshooting](local-voice.md) covers the private key prompt, Infisical, changing keys, voice selection and limits. The voice launcher intentionally excludes hosted chat credentials. Use the built-in agents for that walkthrough.

Stop both terminals with Ctrl+C. Next time, activate the environment and restart the bridge and Vite. Repeat installation only when dependencies change. Keep the services on loopback. Inspect transcripts and artifacts for sensitive information before sharing them.

## Let an AI client operate CallBench

Use [MCP over stdio](mcp.md) to run the fixed benchmark and inspect evidence offline. Use [local HTTP tools](agent-api.md) when a script or agent needs to create an interactive session and send individual turns. Both paths exercise synthetic bookings. See [external agent plans](external-agents.md) for connecting a finished receptionist.
