import { spawnSync } from "node:child_process";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectAgentGuide } from "@/components/ConnectAgentGuide";
import {
  buildApproveEndpointCommands,
  buildReplayCommand,
  buildRunLiveCommand,
  buildServeCommand,
  CUSTOM_PROVIDER_ID,
  getProviderPreset,
  PROVIDER_PRESETS,
  quoteBashArg,
  quotePowerShellArg,
  quoteShellArg,
  validateApiKeyEnv,
  validateApiKeyEnvName,
  validateBaseUrl,
  validateEndpointConfig,
} from "@/lib/providers";
import AppTheme from "@/theme/AppTheme";

afterEach(() => {
  // Remove any per-test clipboard stub so jsdom defaults are restored.
  Object.defineProperty(navigator, "clipboard", {
    value: undefined,
    configurable: true,
    writable: true,
  });
});

function renderGuide(onTestEndpoint = vi.fn(), onLoadClick?: () => void) {
  render(
    <AppTheme>
      <ConnectAgentGuide onTestEndpoint={onTestEndpoint} onLoadClick={onLoadClick} />
    </AppTheme>,
  );
  return { onTestEndpoint };
}

async function selectProvider(user: ReturnType<typeof userEvent.setup>, displayName: string) {
  const select = screen.getByTestId("connect-provider-select");
  await user.click(select);
  const option = await screen.findByRole("option", { name: displayName });
  await user.click(option);
}

describe("provider preset registry parity", () => {
  it("contains all 15 CB-202B presets verbatim in registry order plus custom", () => {
    expect(PROVIDER_PRESETS).toHaveLength(16);
    expect(PROVIDER_PRESETS.map((preset) => preset.id)).toEqual([
      "openai",
      "anthropic",
      "gemini",
      "deepseek",
      "openrouter",
      "xai",
      "groq",
      "mistral",
      "together",
      "fireworks",
      "azure",
      "ollama",
      "lmstudio",
      "vllm",
      "llamacpp",
      "custom",
    ]);
    expect(getProviderPreset("openai")).toMatchObject({
      display_name: "OpenAI",
      kind: "hosted",
      base_url: "https://api.openai.com/v1",
      default_api_key_env: "OPENAI_API_KEY",
      default_max_tokens_param: "max_tokens",
      default_auth_header: "bearer",
      notes:
        "Reasoning models (o1/o3/o4-mini): pass --max-tokens-param max_completion_tokens --no-temperature.",
    });
    expect(getProviderPreset("gemini")).toMatchObject({
      display_name: "Google Gemini (OpenAI compat)",
      base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
      default_api_key_env: "GEMINI_API_KEY",
      notes: 'Normalizes role: "model" and uses non-streaming tool_calls.',
    });
    expect(getProviderPreset("groq")).toMatchObject({
      default_max_tokens_param: "max_completion_tokens",
      base_url: "https://api.groq.com/openai/v1",
    });
    expect(getProviderPreset("azure")).toMatchObject({
      base_url: null,
      default_api_key_env: "AZURE_OPENAI_API_KEY",
      notes:
        "Requires --base-url https://<resource>.openai.azure.com/openai/v1; legacy ?api-version= URLs are rejected.",
    });
    expect(getProviderPreset("ollama")).toMatchObject({
      kind: "local",
      default_api_key_env: null,
      base_url: "http://127.0.0.1:11434/v1",
    });
    expect(getProviderPreset("llamacpp")).toMatchObject({
      kind: "local",
      display_name: "llama.cpp server (local)",
      base_url: "http://127.0.0.1:8080/v1",
    });
    expect(getProviderPreset(CUSTOM_PROVIDER_ID)).toMatchObject({
      id: "custom",
      kind: "custom",
      base_url: null,
      default_api_key_env: null,
    });
  });
});

describe("shell-safe command builders and env-var validation", () => {
  it("quotes PowerShell (all single-quote forms) and Bash arguments safely", () => {
    expect(quotePowerShellArg("it's")).toBe("'it''s'");
    expect(quoteBashArg("it's")).toBe("'it'\\''s'");
    expect(quoteShellArg("it's", "powershell")).toBe("'it''s'");
    expect(quoteShellArg("it's", "bash")).toBe("'it'\\''s'");
    expect(quotePowerShellArg("a b; rm -rf /")).toBe("'a b; rm -rf /'");
    expect(quoteBashArg("$(whoami)")).toBe("'$(whoami)'");
    for (const quote of ["\u2018", "\u2019", "\u201a", "\u201b"]) {
      expect(quotePowerShellArg(`a${quote}b`)).toBe(`'a${quote}${quote}b'`);
    }
    expect(() => quotePowerShellArg("line1\nline2")).toThrow(/control characters|newlines/i);
    expect(() => quotePowerShellArg("bad\u0000arg")).toThrow(/control characters|newlines/i);
    expect(() => quoteBashArg("line1\nline2")).toThrow(/control characters|newlines/i);
  });

  it("builds shared validated approve-endpoint commands and round-trips exact arguments in PowerShell 5.1 and Bash", () => {
    const curlyApostrophe = "\u2019";
    const baseUrl = `https://example.test/a${curlyApostrophe}b/v1`;
    const envName = "GATEWAY_API_KEY";
    const commands = buildApproveEndpointCommands({ baseUrl, apiKeyEnv: envName });
    expect(commands.powershell).toContain(
      `'--allow-endpoint' '${baseUrl.replace(curlyApostrophe, curlyApostrophe + curlyApostrophe)}=${envName}'`,
    );
    expect(commands.bash).toContain(`'--allow-endpoint' '${baseUrl}=${envName}'`);
    expect(commands.powershell).toContain("'serve' '--host' '127.0.0.1' '--port' '8765'");
    expect(() =>
      buildApproveEndpointCommands({ baseUrl, apiKeyEnv: "sk_live_secret" }),
    ).toThrow(/environment variable name/i);
    expect(() =>
      buildApproveEndpointCommands({ baseUrl: "https://example.test:/v1", apiKeyEnv: envName }),
    ).toThrow(/empty port/i);

    const expectedArgs = [
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      "8765",
      "--allow-endpoint",
      `${baseUrl}=${envName}`,
    ];

    // Pure JS POSIX Bash single-quote decoder (round-trip without requiring a shell).
    const decodeBashArgs = (command: string): string[] => {
      const args: string[] = [];
      let index = 0;
      while (index < command.length) {
        while (command[index] === " ") index += 1;
        if (index >= command.length) break;
        let current = "";
        let inQuote = false;
        while (index < command.length) {
          const ch = command[index]!;
          if (inQuote) {
            if (ch === "'") {
              inQuote = false;
              index += 1;
            } else {
              current += ch;
              index += 1;
            }
          } else if (ch === "'") {
            inQuote = true;
            index += 1;
          } else if (ch === "\\" && command[index + 1] === "'") {
            current += "'";
            index += 2;
          } else if (ch === " ") {
            break;
          } else {
            current += ch;
            index += 1;
          }
        }
        args.push(current);
      }
      return args;
    };
    expect(decodeBashArgs(commands.bash)).toEqual(["callbench", ...expectedArgs]);

    if (process.platform === "win32") {
      const encodedCommand = Buffer.from(commands.powershell, "utf8").toString("base64");
      const script = [
        "$ErrorActionPreference = 'Stop'",
        `$cmd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedCommand}'))`,
        "$errors = $null; $tokens = $null",
        "[void][System.Management.Automation.Language.Parser]::ParseInput($cmd, [ref]$tokens, [ref]$errors)",
        "if ($errors.Count -ne 0) { throw ('Parse errors: ' + ($errors | Out-String)) }",
        "function global:callbench { $args | ForEach-Object { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$_)) } }",
        "$out = @(Invoke-Expression $cmd)",
        "[Console]::Out.Write(($out -join '|'))",
      ].join("; ");
      const encodedScript = Buffer.from(script, "utf16le").toString("base64");
      const result = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedScript],
        { encoding: "utf8", timeout: 15_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      const decodedArgs = result.stdout
        .split("|")
        .filter(Boolean)
        .map((part) => Buffer.from(part, "base64").toString("utf8"));
      expect(decodedArgs).toEqual(expectedArgs);
    }
  });

  it("validates api_key_env names only and rejects raw secret-like inputs", () => {
    expect(validateApiKeyEnv("OPENAI_API_KEY")).toEqual({
      ok: true,
      value: "OPENAI_API_KEY",
    });
    expect(validateApiKeyEnvName("SK_SERVICE_KEY")).toEqual({
      ok: true,
      value: "SK_SERVICE_KEY",
    });
    expect(validateApiKeyEnv("_custom_HTTP_2")).toEqual({
      ok: true,
      value: "_custom_HTTP_2",
    });
    for (const bad of [
      "",
      "sk-proj-abc123",
      "sk_live_abc123",
      "sk_test_abc123",
      "pk_live_123",
      "pk_test_123",
      "rk_live_123",
      "rk_test_123",
      "ghp_abcdef1234567890",
      "gho_abcdef1234567890",
      "ghu_abcdef1234567890",
      "ghs_abcdef1234567890",
      "ghr_abcdef1234567890",
      "github_pat_abc123",
      "xoxb-1234567890",
      "xoxp-1234567890",
      "Bearer abcdef",
      "AIzaSyFakeKeyValue",
      "a1b2c3d4e5f67890abcdef12",
      "abcdef123456",
      "a1b2c3d4e5f6g7h8i9j0k1l2",
      "has space",
      "with=equals",
      "has:colon",
      "1STARTS_WITH_DIGIT",
      "dash-name",
      `A`.repeat(129),
    ]) {
      expect(validateApiKeyEnv(bad).ok, bad).toBe(false);
    }
  });

  it("strictly validates base URLs to match Python and reject --allow-endpoint '=' ambiguity", () => {
    expect(validateBaseUrl("https://gateway.example.test/v1")).toEqual({
      ok: true,
      value: "https://gateway.example.test/v1",
    });
    expect(validateBaseUrl("http://127.0.0.1:8765/v1").ok).toBe(true);
    for (const bad of [
      "https:/example.test/v1",
      "https://example.test:/v1",
      "https://example.test/v1/a=b",
      "https://user:pass@example.test/v1",
      "http://example.test/v1",
      "https://example.test/v1?x=1",
      "https://example.test/v1#frag",
      "https://example.test\\evil/v1",
      "https://example.test/v1 with space",
    ]) {
      expect(validateBaseUrl(bad).ok, bad).toBe(false);
    }
  });

  it("builds serve, run-live, and replay commands for PowerShell and Bash without raw secrets", () => {
    const serve = buildServeCommand({
      host: "localhost",
      port: 9000,
      allowEndpoints: [
        {
          baseUrl: "https://gateway.example.test/v1",
          apiKeyEnv: "GATEWAY_API_KEY",
        },
      ],
    });
    for (const command of [serve.powershell, serve.bash]) {
      expect(command).toContain("callbench");
      expect(command).toContain("'serve'");
      expect(command).toContain("'--host' 'localhost'");
      expect(command).toContain("'--port' '9000'");
      expect(command).toContain(
        "'--allow-endpoint' 'https://gateway.example.test/v1=GATEWAY_API_KEY'",
      );
    }
    expect(() => buildServeCommand({ host: "0.0.0.0" })).toThrow(/loopback/i);
    expect(() => buildServeCommand({ port: 70000 })).toThrow(/port/i);
    expect(() =>
      buildServeCommand({
        allowEndpoints: [{ baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "sk-live-123" }],
      }),
    ).toThrow(/environment variable name/i);

    const runLive = buildRunLiveCommand({
      provider: "openai",
      model: "gpt-4o-mini",
      apiKeyEnv: "OPENAI_API_KEY",
      output: "artifacts/live",
    });
    expect(runLive.powershell).toContain("'run-live' '--output' 'artifacts/live'");
    expect(runLive.powershell).toContain("'--provider' 'openai'");
    expect(runLive.powershell).toContain("'--model' 'gpt-4o-mini'");
    expect(runLive.powershell).toContain("'--api-key-env' 'OPENAI_API_KEY'");
    expect(runLive.bash).toContain("'--api-key-env' 'OPENAI_API_KEY'");

    const custom = buildRunLiveCommand({
      provider: "custom",
      baseUrl: "https://gateway.example.test/v1",
      model: "my'model",
      apiKeyEnv: "GATEWAY_API_KEY",
    });
    expect(custom.powershell).not.toContain("'--provider'");
    expect(custom.powershell).toContain("'--base-url' 'https://gateway.example.test/v1'");
    expect(custom.powershell).toContain("'--model' 'my''model'");
    expect(custom.bash).toContain("'--model' 'my'\\''model'");
    expect(custom.powershell).not.toContain("sk-");

    const local = buildRunLiveCommand({
      provider: "ollama",
      model: "llama3.2",
      noApiKey: true,
    });
    expect(local.powershell).toContain("'--no-api-key'");
    expect(local.powershell).not.toContain("'--api-key-env'");

    const replay = buildReplayCommand({ input: "artifacts/live", output: "artifacts/live-replay" });
    expect(replay.powershell).toContain(
      "'replay' '--input' 'artifacts/live' '--output' 'artifacts/live-replay'",
    );
    expect(replay.bash).toContain("'replay'");

    expect(() =>
      buildRunLiveCommand({
        provider: "openai",
        model: "gpt-4o-mini",
        apiKeyEnv: "sk_live_secret",
      }),
    ).toThrow(/environment variable name/i);
    expect(() =>
      buildRunLiveCommand({
        provider: "openai",
        model: "gpt-4o-mini",
        apiKeyEnv: "OPENAI_API_KEY",
        apiKey: "raw-secret",
      } as unknown as Parameters<typeof buildRunLiveCommand>[0]),
    ).toThrow(/never raw secret fields/i);

    expect(
      validateEndpointConfig({
        providerId: "custom",
        baseUrl: "http://example.test/v1",
        model: "m",
        apiKeyEnv: "",
        noApiKey: true,
      }).ok,
    ).toBe(false);
    expect(
      validateEndpointConfig({
        providerId: "custom",
        baseUrl: "https://gateway.example.test/v1",
        model: "m",
        apiKeyEnv: "GATEWAY_API_KEY",
        noApiKey: false,
      }).ok,
    ).toBe(true);
    expect(
      validateEndpointConfig({
        providerId: "openai",
        baseUrl: "",
        model: "gpt-4o-mini",
        apiKeyEnv: "OPENAI_API_KEY",
        noApiKey: false,
      }).ok,
    ).toBe(true);
  });
});

describe("ConnectAgentGuide UI", () => {
  it("renders the 3 path overview cards, all 16 provider options, default OpenAI commands, and switches to custom with --allow-endpoint preview", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    const onLoadClick = vi.fn();
    renderGuide(vi.fn(), onLoadClick);

    expect(screen.getByRole("heading", { name: "Connect Your Agent" })).toBeInTheDocument();
    expect(screen.getByTestId("connect-path-PATH-1")).toHaveTextContent("Interactive Bridge");
    expect(screen.getByTestId("connect-path-PATH-2")).toHaveTextContent("CLI Live Suite");
    expect(screen.getByTestId("connect-path-PATH-3")).toHaveTextContent("Offline Folder Replay");
    await user.click(screen.getByTestId("connect-load-local-run"));
    expect(onLoadClick).toHaveBeenCalledTimes(1);

    const providerSelect = screen.getByTestId("connect-provider-select");
    await user.click(providerSelect);
    expect(screen.getAllByRole("option")).toHaveLength(16);
    expect(screen.getByRole("option", { name: "OpenAI" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Custom OpenAI-compatible endpoint" })).toBeInTheDocument();
    await user.keyboard("{Escape}");

    expect(screen.getByTestId("command-powershell-serve")).toHaveTextContent(
      "'serve' '--host' '127.0.0.1' '--port' '8765'",
    );
    expect(screen.getByTestId("command-powershell-run-live")).toHaveTextContent(
      "'--provider' 'openai'",
    );
    expect(screen.getByTestId("command-powershell-run-live")).toHaveTextContent(
      "'--api-key-env' 'OPENAI_API_KEY'",
    );
    expect(screen.getByTestId("command-bash-run-live")).toHaveTextContent("'--provider' 'openai'");
    expect(screen.getByTestId("command-powershell-replay")).toHaveTextContent(
      "'--input' 'artifacts/live' '--output' 'artifacts/live-replay'",
    );
    expect(screen.queryByTestId("serve-approval-note")).toBeNull();
    // There is deliberately no raw secret-value field in the UI.
    expect(screen.queryByLabelText(/^API key$/i)).toBeNull();
    expect(screen.queryByLabelText(/API key value|raw API key|secret/i)).toBeNull();

    await selectProvider(user, "Custom OpenAI-compatible endpoint");
    expect(screen.getByTestId("connect-base-url-input")).toHaveValue("");
    expect(screen.getByTestId("run-live-command-placeholder")).toBeInTheDocument();
    expect(screen.queryByTestId("command-powershell-run-live")).toBeNull();

    await user.type(screen.getByTestId("connect-base-url-input"), "https://gateway.example.test/v1");
    await user.clear(screen.getByTestId("connect-model-input"));
    await user.type(screen.getByTestId("connect-model-input"), "gateway-model");
    await user.type(screen.getByTestId("connect-api-key-env-input"), "GATEWAY_API_KEY");

    expect(screen.getByTestId("serve-approval-note")).toHaveTextContent(
      "--allow-endpoint https://gateway.example.test/v1=GATEWAY_API_KEY",
    );
    expect(screen.getByTestId("command-powershell-serve")).toHaveTextContent(
      "'--allow-endpoint' 'https://gateway.example.test/v1=GATEWAY_API_KEY'",
    );
    expect(screen.getByTestId("command-bash-serve")).toHaveTextContent(
      "'--allow-endpoint' 'https://gateway.example.test/v1=GATEWAY_API_KEY'",
    );
    const runLiveText = screen.getByTestId("command-powershell-run-live").textContent ?? "";
    expect(runLiveText).toContain("'--base-url' 'https://gateway.example.test/v1'");
    expect(runLiveText).toContain("'--model' 'gateway-model'");
    expect(runLiveText).toContain("'--api-key-env' 'GATEWAY_API_KEY'");
    expect(runLiveText).not.toContain("'--provider'");
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();

    await selectProvider(user, "Ollama (local)");
    expect(screen.getByTestId("connect-api-key-env-input")).toBeDisabled();
    expect(screen.queryByTestId("serve-approval-note")).toBeNull();
    expect(screen.getByTestId("command-powershell-run-live")).toHaveTextContent(
      "'--provider' 'ollama'",
    );
    expect(screen.getByTestId("command-powershell-run-live")).toHaveTextContent("'--no-api-key'");
  });

  it("validates api_key_env names, shows raw-secret rejection, and never renders secret input in command previews", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    const { onTestEndpoint } = renderGuide();

    const envInput = screen.getByTestId("connect-api-key-env-input");
    await user.clear(envInput);
    await user.type(envInput, "sk_live_supersecret");
    expect(screen.getAllByText(/never a raw API key/i).length).toBeGreaterThan(0);
    expect(screen.queryByTestId("command-powershell-run-live")).toBeNull();
    expect(screen.getByTestId("run-live-command-placeholder")).toBeInTheDocument();
    expect(screen.getByTestId("connect-agent-guide").textContent ?? "").not.toContain(
      "sk_live_supersecret'",
    );

    expect(screen.getByTestId("test-endpoint-live")).toBeDisabled();
    expect(screen.getByTestId("connect-builder-hint")).toHaveTextContent(
      /never a raw API key/i,
    );
    expect(onTestEndpoint).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("copies commands with Clipboard API success and a safe fallback when clipboard access fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
      writable: true,
    });
    renderGuide();

    const servePowerShell = screen.getByTestId("command-powershell-serve").textContent ?? "";
    await user.click(screen.getByTestId("copy-powershell-serve"));
    await waitFor(() => {
      expect(screen.getByTestId("copy-success-alert")).toHaveTextContent(
        "Copied PowerShell callbench serve command to clipboard.",
      );
    });
    expect(writeText).toHaveBeenCalledWith(servePowerShell);
    expect(screen.getByTestId("copy-powershell-serve")).toHaveTextContent("Copied");

    writeText.mockRejectedValueOnce(new Error("Clipboard permission denied"));
    await user.click(screen.getByTestId("copy-bash-run-live"));
    await waitFor(() => {
      expect(screen.getByTestId("copy-error-alert")).toHaveTextContent(
        "Copy failed — select the command text and copy it manually.",
      );
    });
    expect(screen.getByTestId("copy-error-alert")).toHaveTextContent(
      "Clipboard permission denied",
    );
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("forwards Test This Endpoint Live with the validated endpoint config", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    const { onTestEndpoint } = renderGuide();

    await user.click(screen.getByTestId("test-endpoint-live"));
    expect(onTestEndpoint).toHaveBeenCalledWith({
      providerId: "openai",
      baseUrl: "",
      model: "gpt-4o-mini",
      apiKeyEnv: "OPENAI_API_KEY",
      noApiKey: false,
    });
    expect(screen.queryByTestId("connect-validation-alert")).toBeNull();

    onTestEndpoint.mockClear();
    await selectProvider(user, "Custom OpenAI-compatible endpoint");
    await user.type(screen.getByTestId("connect-base-url-input"), "http://127.0.0.1:9999/v1");
    await user.clear(screen.getByTestId("connect-model-input"));
    await user.type(screen.getByTestId("connect-model-input"), "local-model");
    await user.click(screen.getByTestId("connect-api-key-env-input"));
    await user.type(screen.getByTestId("connect-api-key-env-input"), "GATEWAY_API_KEY");
    await user.click(screen.getByTestId("test-endpoint-live"));
    await waitFor(() => {
      expect(onTestEndpoint).toHaveBeenCalledWith({
        providerId: "custom",
        baseUrl: "http://127.0.0.1:9999/v1",
        model: "local-model",
        apiKeyEnv: "GATEWAY_API_KEY",
        noApiKey: false,
      });
    });
    expect(screen.getByTestId("serve-approval-note")).toBeInTheDocument();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("keeps invalid api_key_env drafts out of command previews and handoff while accepting SK_SERVICE_KEY", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    const { onTestEndpoint } = renderGuide();
    const envInput = screen.getByTestId("connect-api-key-env-input");

    await user.clear(envInput);
    await user.type(envInput, "a1b2c3d4e5f67890abcdef12");
    expect(screen.getAllByText(/never a raw API key/i).length).toBeGreaterThan(0);
    expect(screen.queryByTestId("command-powershell-run-live")).toBeNull();
    expect(screen.getByTestId("run-live-command-placeholder")).toBeInTheDocument();
    const draftText = screen.getByTestId("connect-agent-guide").textContent ?? "";
    expect(draftText).not.toContain("'--api-key-env' 'a1b2c3d4e5f67890abcdef12'");
    expect(screen.getByTestId("test-endpoint-live")).toBeDisabled();
    expect(screen.getByTestId("connect-builder-hint")).toHaveTextContent(/never a raw API key/i);
    expect(onTestEndpoint).not.toHaveBeenCalled();

    await user.clear(envInput);
    await user.type(envInput, "SK_SERVICE_KEY");
    expect(screen.getByTestId("command-powershell-run-live")).toHaveTextContent(
      "'--api-key-env' 'SK_SERVICE_KEY'",
    );
    expect(screen.getByTestId("command-bash-run-live")).toHaveTextContent(
      "'--api-key-env' 'SK_SERVICE_KEY'",
    );
    await user.click(screen.getByTestId("test-endpoint-live"));
    expect(onTestEndpoint).toHaveBeenCalledWith({
      providerId: "openai",
      baseUrl: "",
      model: "gpt-4o-mini",
      apiKeyEnv: "SK_SERVICE_KEY",
      noApiKey: false,
    });
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("offers quick selection for the preset default env name and server-advertised approved endpoints", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/api/v1/health")) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                ok: true,
                tool: "callbench",
                version: "0.1.0",
                loopback_only: true,
                active_sessions: 0,
                approved_custom_endpoints: [
                  {
                    base_url: "https://gateway.example.test/v1",
                    api_key_env: "GATEWAY_API_KEY",
                    env_configured: true,
                  },
                ],
                capabilities: { interactive: true, live_suite: true, providers_count: 15 },
              }),
          } as Response;
        }
        return { ok: false, status: 404, text: async () => "{}" } as Response;
      }),
    );
    const user = userEvent.setup();
    const { onTestEndpoint } = renderGuide();
    expect(screen.getByTestId("connect-env-suggestion-OPENAI_API_KEY")).toBeInTheDocument();
    const serverSuggestion = await screen.findByTestId("connect-env-suggestion-GATEWAY_API_KEY");
    await user.click(serverSuggestion);
    expect(screen.getByTestId("connect-api-key-env-input")).toHaveValue("GATEWAY_API_KEY");
    expect(screen.getByTestId("command-powershell-run-live")).toHaveTextContent(
      "'--api-key-env' 'GATEWAY_API_KEY'",
    );
    await user.click(screen.getByTestId("connect-env-suggestion-OPENAI_API_KEY"));
    expect(screen.getByTestId("connect-api-key-env-input")).toHaveValue("OPENAI_API_KEY");
    await user.click(screen.getByTestId("test-endpoint-live"));
    expect(onTestEndpoint).toHaveBeenCalledWith(
      expect.objectContaining({ apiKeyEnv: "OPENAI_API_KEY" }),
    );
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("surfaces strict base URL validation errors before commands or live handoff", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    const { onTestEndpoint } = renderGuide();
    await selectProvider(user, "Custom OpenAI-compatible endpoint");
    const baseInput = screen.getByTestId("connect-base-url-input");
    for (const bad of [
      "https:/example.test/v1",
      "https://example.test:/v1",
      "https://example.test/v1/a=b",
      "http://127.1/v1",
      "http://127.0.1/v1",
    ]) {
      await user.clear(baseInput);
      await user.type(baseInput, bad);
      expect(baseInput).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByTestId("run-live-command-placeholder")).toBeInTheDocument();
      expect(screen.queryByTestId("command-powershell-run-live")).toBeNull();
      expect(screen.getByTestId("test-endpoint-live")).toBeDisabled();
      expect(onTestEndpoint).not.toHaveBeenCalled();
    }
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("exposes keyboard-operable path selection buttons with aria-pressed and keeps Load Local Run separate", async () => {
    const user = userEvent.setup();
    const onLoadClick = vi.fn();
    renderGuide(vi.fn(), onLoadClick);
    const path1 = screen.getByTestId("connect-path-select-PATH-1");
    const path2 = screen.getByTestId("connect-path-select-PATH-2");
    const path3 = screen.getByTestId("connect-path-select-PATH-3");
    const loadBtn = screen.getByTestId("connect-load-local-run");
    expect(path1.tagName).toBe("BUTTON");
    expect(path2.tagName).toBe("BUTTON");
    expect(path3.tagName).toBe("BUTTON");
    expect(path1).toHaveAttribute("aria-pressed", "true");
    expect(path2).toHaveAttribute("aria-pressed", "false");
    expect(path3).toHaveAttribute("aria-pressed", "false");
    expect(loadBtn.parentElement?.closest("button")).toBeNull();

    path2.focus();
    await user.keyboard("{Enter}");
    expect(path1).toHaveAttribute("aria-pressed", "false");
    expect(path2).toHaveAttribute("aria-pressed", "true");
    await user.click(path3);
    expect(path3).toHaveAttribute("aria-pressed", "true");
    await user.click(loadBtn);
    expect(onLoadClick).toHaveBeenCalledTimes(1);
  });
});
