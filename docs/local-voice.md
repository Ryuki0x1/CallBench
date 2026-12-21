# Local voice loop with Groq

This guide runs CallBench and the dashboard **on your machine only**. The loopback bridge listens on `127.0.0.1:8765`, the dashboard dev server runs locally, and the examples select `GROQ_API_KEY_2` from Infisical. There is no hosted deployment or shared key.

The launcher maps the selected vault secret to `CALLBENCH_GROQ_VOICE_KEY`. The bridge removes it from the environment at startup and keeps it separate from chat credentials. If Groq requires model terms acceptance, use browser speech until the account owner accepts the terms.

## Prerequisites

- Accept the [English Orpheus model terms](https://console.groq.com/docs/model/canopylabs/orpheus-v1-english) in the Groq organization that owns the key.

- Python 3.12+ and the [repository checkout](getting-started.md). The launcher lives in the checkout. Stop any existing bridge on port 8765 first.
- Node.js/npm for the dashboard. Run `npm ci` in `dashboard/` once if dependencies are not installed.
- A Groq API key, entered interactively or fetched from the local Infisical CLI login.

## 1. Start the loopback bridge (Terminal 1)

Run from the repository root.

### Option A: hidden interactive prompt

```powershell
python scripts/start_voice.py
```

The launcher prompts for your Groq voice key with hidden input (the key is not echoed). It requires a real interactive terminal: if standard input is not a TTY, or if `getpass` cannot guarantee hidden input on the terminal, the launcher fails closed and exits without starting the server. It never falls back to reading `GROQ_API_KEY` from the environment.

### Option B: single-secret Infisical lookup

```powershell
python scripts/start_voice.py --infisical --secret-name GROQ_API_KEY_2 --project-id <your-project-id>
```

If `infisical` is not on `PATH`, pass the executable explicitly:

```powershell
python scripts/start_voice.py --infisical --secret-name GROQ_API_KEY_2 --project-id <your-project-id> --infisical-cli "C:\path\to\infisical.exe"
```

- `--project-id` is **required** with `--infisical`; no project ID is stored in this repository.
- Replace `<your-project-id>` with your own project ID. Sign in to the Infisical CLI and create either `GROQ_API_KEY_2` or `GROQ_API_KEY` in your project. Pass its exact name with `--secret-name`. The launcher requests that single secret and never falls back to the other one.
- `--env` (default `dev`) and `--path` (default `/`) are optional overrides. Always select the intended secret explicitly. Only the selected secret is requested; the launcher never runs `infisical run`, `infisical export`, or a broad root export.
- The Infisical CLI's standard output and standard error are captured privately. The launcher never prints the secret or raw CLI errors; failures show only a short generic message.

### What the launcher starts

After obtaining the key, the launcher verifies that `src/callbench/__main__.py` exists and starts:

```text
<current Python interpreter> -m callbench serve --voice-provider groq
```

The child runs from the repository root, listens on the server's loopback default (`127.0.0.1:8765`), and receives a minimal environment:

- non-credential OS variables needed by Python (`PATH`, Windows system/temp/profile variables, POSIX home/locale variables, certificate paths when set),
- `PYTHONPATH=<repo>/src` and `PYTHONUTF8=1`,
- Only the selected Groq credential.

The child does not inherit unrelated variables from your shell, including other API keys or tokens. The launcher does not modify the parent environment, does not put the key in process arguments, and does not write the key to any file. Stop the bridge with `Ctrl+C`.

## 2. Start the dashboard (Terminal 2)

```powershell
cd dashboard
npm run dev
```

Open the Vite URL shown in the terminal (default `http://localhost:5173`). The dev server proxies `/api` to `http://127.0.0.1:8765`. Keep both servers local: do not expose the bridge on a non-loopback interface or through a tunnel.

## 3. Try the local voice loop

- **Built-in Honest / Buggy**: in **Live Agent Test**, choose **Built-in Honest** or **Built-in Buggy**. These deterministic local booking agents need no external LLM key. Built-in Honest follows the booking policy; Built-in Buggy intentionally reproduces booking faults (such as a false confirmation or a duplicate change) so CallBench can catch them. Use `free-sandbox`, `slot-lost`, or `lost-response`.
- **Browser microphone**: use the dashboard's microphone control to speak instead of typing. Speech capture and transcription are handled by the browser (support and behavior depend on the browser, for example Chrome or Edge with Web Speech). If microphone input is unavailable, type the caller turn instead.
- **Groq voice**: choose Hannah, Daniel, or Autumn under **Read-aloud voice**, then enable **Read aloud**. Only new replies are synthesized. Replies longer than 200 characters remain text. **Groq receives text** — the agent's reply text — for speech synthesis; your key stays server-side and is never sent to the browser, placed in a URL, or stored in the dashboard. Without the Groq provider, browser speech synthesis remains the default playback path.
- Replies and transcripts in the live test remain live delivered text, not voice evidence or a release approval.

## Restarting and rotating the key

The launcher reads the selected key only at startup and passes it only to the child process environment; it is not cached, saved, or reused from your shell environment.

To rotate the key or restart the bridge:

1. Stop Terminal 1 with `Ctrl+C` and confirm the server has exited.
2. Rotate the key in the Groq console and update the selected secret in your Infisical `dev` environment (or have the new key ready for the hidden prompt).
3. Run `python scripts/start_voice.py` or `python scripts/start_voice.py --infisical --secret-name GROQ_API_KEY_2 --project-id <your-project-id>` again. The new process reads the current secret value.
4. Reload the dashboard tab if the connection was interrupted. The dashboard itself does not need rebuilding and never needs the key.

Never place the key in the dashboard, a URL, a `.env` file, source code, shell arguments, logs, or browser storage. If the bridge cannot authenticate, restart it after fixing the key or `--project-id`; error messages intentionally omit raw CLI output and secret values.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| No spoken reply | Select a voice, enable **Read aloud**, then send a new message. Starting dictation cancels speech. If autoplay is blocked, click **Play reply** to reuse the same audio. |
| Voice disabled (503) | Stop the plain bridge and start the voice launcher. Check that the dashboard is connected to port 8765. |
| Busy or rate limited (429) | Allow one request to finish. The bridge permits six attempts per rolling minute. At 60 attempts per process, check usage before restarting. |
| Upstream error (502) or timeout (504) | Check the key's Groq organization, model terms, available quota and connectivity. Errors are sanitized. Try browser speech while troubleshooting. |
| Chat provider appears unconfigured | The voice launcher deliberately excludes chat keys. Use the [model setup](getting-started.md) in a separate run. |

## Security notes

- Everything CallBench starts here is loopback-only; the dashboard and bridge are for local use.
- The launcher never shells out with `shell=True`; the Infisical executable and arguments are passed as an argument list.
- Tests for the launcher mock the terminal, Infisical CLI, subprocesses, and server; they require no vault access, key, or network and never call real endpoints.
