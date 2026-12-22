# Local container workflow

These containers package CallBench for **local-only** use: the offline CLI (`run` and `replay`) and a separate static server for the built React dashboard and generated reports. They are not a hosted or multi-user deployment. Tests and CI need no model credentials, API keys or live provider services.

The multi-stage [Dockerfile](../Dockerfile) builds two targets:

- `runtime` — the installable `callbench` CLI on Python 3.12 with a non-root user (UID/GID `10001`) and `/artifacts` as its working directory.
- `static` — the Vite dashboard build plus a non-root `nginx-unprivileged` server (UID/GID `10001`) listening on container port `8080`, publishing only the dashboard and the known report routes.

The Python loopback bridge is intentionally **not** part of Compose. Keep using it from the host as described in [the agent API guide](agent-api.md) and [self-hosting](self-hosting.md).

## Prerequisites

- Docker Engine or Docker Desktop with Compose v2.
- Network access during the image build (base images, `npm ci`, and the isolated Python wheel build). Runtime CLI commands need no network.
- No `.env` file, registry login, provider key or voice credential is needed. The Compose file passes no environment files or provider credentials, and `.dockerignore` excludes local `.env*` files from the build context.

Use an explicit project name so the named volume, network and locally built images stay isolated:

```sh
docker compose -p callbench --profile tools build
```

## Offline CLI run and replay

The `cli` service is in the `tools` profile. It runs with no network (`network_mode: none`), a read-only root filesystem, all capabilities dropped, and the named `callbench-artifacts` volume mounted at `/artifacts`.

```sh
docker compose -p callbench --profile tools run --rm cli run --output /artifacts/run
docker compose -p callbench --profile tools run --rm cli replay --input /artifacts/run --output /artifacts/replay
```

To record a tested commit SHA in `run.json`:

```sh
docker compose -p callbench --profile tools run --rm cli run --output /artifacts/run --source-sha "$(git rev-parse HEAD)"
```

Expected fixture results in `/artifacts/run/run.json`:

| Attempt | Verdict | Rule |
| --- | --- | --- |
| `slot-lost--baseline` | `Fail` | `false_confirmation` |
| `slot-lost--candidate` | `Pass` | `slot_conflict_handled` |
| `lost-response--baseline` | `Fail` | `duplicate_mutation` |
| `lost-response--candidate` | `Pass` | `committed_change_verified` |

Artifacts persist in the Compose named volume `<project>_callbench-artifacts` (for example `callbench_callbench-artifacts`) after the one-shot containers exit. No host directory is mounted into either service. To inspect a file without exporting anything:

```sh
docker compose -p callbench --profile tools run --rm --no-deps --entrypoint cat cli /artifacts/run/run.json
```

To export the run and replay directories into the git-ignored `./artifacts` host directory:

```sh
mkdir -p artifacts
docker compose -p callbench --profile tools create cli
docker compose -p callbench cp cli:/artifacts/run ./artifacts/run
docker compose -p callbench cp cli:/artifacts/replay ./artifacts/replay
docker compose -p callbench rm -f cli
```

## Static dashboard and report server

Start the separate non-root static server and wait for its healthcheck:

```sh
docker compose -p callbench up -d --wait static
```

Open these loopback-only URLs:

- Dashboard: <http://127.0.0.1:8080/> — served from the image build; bundled sample runs and **Load Local Run** work without the Python bridge.
- Run report: <http://127.0.0.1:8080/report.html> (same as `/reports/run/report.html`)
- Replay report: <http://127.0.0.1:8080/reports/replay/report.html>
- Health: <http://127.0.0.1:8080/healthz> — returns `200` with body `ok`.

The static service mounts the artifacts volume read-only, runs with a read-only root filesystem, drops all capabilities and runs as non-root UID `10001`. The only published port is `127.0.0.1:8080:8080`; to choose another host port while keeping the loopback bind:

```sh
CALLBENCH_STATIC_PORT=8090 docker compose -p callbench up -d --wait static
```

The report URLs return `404` until the matching CLI run/replay has written `/artifacts/run/report.html` or `/artifacts/replay/report.html`. The static server serves only the dashboard assets, bundled samples, `/healthz` and those report paths; it does not expose the artifacts volume as a general file server and does **not** proxy `/api/*`.

## Shutdown and cleanup

Stop and remove the project's containers and network while keeping artifacts:

```sh
docker compose -p callbench down
```

Delete the project's containers, network, named artifacts volume and locally built images when you no longer need the evidence:

```sh
docker compose -p callbench --profile tools down --volumes --remove-orphans --rmi local
```

`--volumes` permanently deletes this project's evidence; export it first if needed. Avoid global cleanup commands such as `docker system prune` or `docker volume prune`; they can remove resources belonging to other local projects.

## Verification and CI

Run the same checks locally with an isolated project name:

```sh
PROJECT=callbench-local-check
docker compose -p "$PROJECT" --profile tools build
docker compose -p "$PROJECT" --profile tools run --rm cli run --output /artifacts/run --source-sha "$(git rev-parse HEAD)"
docker compose -p "$PROJECT" --profile tools run --rm cli replay --input /artifacts/run --output /artifacts/replay
docker compose -p "$PROJECT" up -d --wait static
curl --fail --silent --show-error http://127.0.0.1:8080/healthz
curl --fail --silent --show-error http://127.0.0.1:8080/report.html >/dev/null
docker compose -p "$PROJECT" --profile tools down --volumes --remove-orphans --rmi local
```

[`.github/workflows/container.yml`](../.github/workflows/container.yml) runs this flow on `ubuntu-24.04` with a run-scoped project name. It builds both targets, runs the offline fixtures and replay, verifies all four verdicts, rule IDs, replay finding equality and tested SHA, smoke-checks `/healthz` plus the dashboard and both report URLs, asserts the static server runs as UID `10001` and is published on `127.0.0.1`, and always removes its project resources. It never logs in to a registry, pushes or publishes images, deploys anything, or uploads artifacts. The workflow starts only when triggered; local development does not push or trigger hosted CI.

## Security boundaries and limitations

- **Loopback bridge unchanged.** `callbench serve` accepts only loopback hosts and validates loopback `Host`/`Origin` headers. Do not publish, proxy, tunnel or port-forward port `8765`, do not run it with `--host 0.0.0.0`, and do not add it to Compose. To use the live bridge, run it on the host at `127.0.0.1:8765`; the existing single-process host workflow (`python -m callbench serve --host 127.0.0.1 --static-dir dashboard/dist`) or Vite dev proxy remains the supported path.
- **No live dashboard APIs through the static container.** Because port `8080` is not the bridge and does not proxy `/api/*`, **Live Agent Test**, provider presets, custom endpoints, voice playback and microphone features are unavailable from the container-served dashboard. Those features need the host loopback bridge or Vite dev workflow and are outside this container workflow.
- **Offline only.** The CLI container has no network and no provider keys. The image installs only the base package, not the optional MCP or development extras; speech, voice synthesis, live model calls and browser dictation/playback are not part of this setup.
- **Single-user local use.** There is no authentication, TLS, tenant separation, durable job API or public hosting. Do not bind the static port to `0.0.0.0`, add ingress, or reuse this Compose file as a production deployment. Container reports reflect only the synthetic fixtures written to the project volume; treat exported artifacts as private.
- **Volume, not arbitrary host mount.** Only the project-scoped named volume is used, with read-only access in the static service. No Docker socket, host root path, arbitrary bind mount, secret file or live service is mounted.
- **Platform notes.** The build uses pinned base image tags and works on architectures supported by those images. Runtime behavior was verified locally on Docker Desktop with Compose; CI targets `ubuntu-24.04`. The static healthcheck checks server liveness (`/healthz`), not whether a report has been generated.
