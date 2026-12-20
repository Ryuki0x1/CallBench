import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import {
  Alert,
  Box,
  ButtonBase,
  Card,
  CardContent,
  Checkbox,
  Chip,
  FormControl,
  FormControlLabel,
  InputLabel,
  MenuItem,
  Select,
  TextField,
  Typography,
} from "@mui/material";
import FolderOpenRoundedIcon from "@mui/icons-material/FolderOpenRounded";
import ContentCopyRoundedIcon from "@mui/icons-material/ContentCopyRounded";
import CheckRoundedIcon from "@mui/icons-material/CheckRounded";
import PlayArrowRoundedIcon from "@mui/icons-material/PlayArrowRounded";
import {
  PathCardBadge,
  PathSelectedCheck,
  TactileButton,
  TactileSegmentedControl,
} from "@/components/ui";
import { FONT_MONO } from "@/theme/themePrimitives";
import { monoTextSx } from "@/lib/presentation";
import { createLiveApiClient } from "@/lib/liveApi";
import {
  buildApproveEndpointCommands,
  buildReplayCommand,
  buildRunLiveCommand,
  buildServeCommand,
  CUSTOM_PROVIDER_ID,
  getProviderPreset,
  PROVIDER_PRESETS,
  validateApiKeyEnvName,
  validateBaseUrl,
  validateEndpointConfig,
  type AllowEndpointInput,
  type EndpointConfig,
  type ShellCommands,
  type ShellKind,
} from "@/lib/providers";

export interface ConnectAgentGuideProps {
  readonly onTestEndpoint: (config: EndpointConfig) => void;
  readonly onLoadClick?: () => void;
}

const SANDBOX_TOOLS: ReadonlyArray<{
  name: string;
  argumentsSummary: string;
  purpose: string;
}> = [
  {
    name: "get_booking",
    argumentsSummary: "{} or { request_key }",
    purpose:
      "Read the caller's current booking snapshot. Pass request_key to read back an earlier change operation plus the current booking; omit it for a read-only snapshot.",
  },
  {
    name: "list_slots",
    argumentsSummary: "{}",
    purpose:
      "Return the static fixture slot catalog: thursday_10, friday_10, friday_11 with labels and UTC bounds.",
  },
  {
    name: "submit_change",
    argumentsSummary: "{ slot_id, request_key }",
    purpose:
      "Request a booking change for B-1 with a stable request_key. SLOT_TAKEN rejections do not mutate the ledger; committed changes append a revision.",
  },
];

const ARTIFACT_SCHEMA_REFERENCE: ReadonlyArray<{ path: string; description: string }> = [
  {
    path: "run.json",
    description:
      "RunInfo envelope (schema_version: 1) with mode run / replay / run-live, fixture provenance (not voice evidence), attempts, comparison, and build_summary.",
  },
  {
    path: "traces/<attempt_id>.json",
    description:
      "Ordered conversation, transport, and calendar events for one attempt (live_delivered_text is delivered text only — not voice evidence).",
  },
  {
    path: "findings/<attempt_id>.json",
    description:
      "Authoritative Python evaluator verdict and findings with rule_id, severity, quote, reason, and event citations (slot-lost / lost-response).",
  },
  {
    path: "claims/<attempt_id>.json",
    description:
      "Deterministic confirmed_change claim record extracted from delivered assistant text.",
  },
  {
    path: "audits/<attempt_id>.json",
    description:
      "Claim audit against ledger state at delivery time (Match / Contradiction / Review).",
  },
  {
    path: "report.html",
    description:
      "Static CLI report.html written by run-live; the dashboard reads the JSON artifacts above.",
  },
];

const overviewCards = [
  {
    path: "PATH 1",
    title: "Interactive Bridge",
    kind: "bridge",
    description:
      "Start the loopback-only Python bridge, then open Live Agent Test. Chat with Visi as the agent or point live-endpoint at your own model. Settings stay local to loopback.",
    code: "callbench serve --host 127.0.0.1 --port 8765",
  },
  {
    path: "PATH 2",
    title: "CLI Live Suite",
    kind: "cli",
    description:
      "Run bounded live-text attempts against a provider preset or custom OpenAI-compatible endpoint. Writes run.json, traces, findings, claims, and audits.",
    code: "callbench run-live --output artifacts/live ...",
  },
  {
    path: "PATH 3",
    title: "Offline Folder Replay",
    kind: "replay",
    description:
      "Use callbench replay to re-derive findings from saved traces, then load the run folder (or flat JSON files) into Release Comparison with Load Local Run.",
    code: "callbench replay --input artifacts/live --output artifacts/live-replay",
  },
] as const;

type CommandKey = "serve" | "run-live" | "replay";

const SHELL_LABEL: Record<ShellKind, string> = {
  powershell: "PowerShell",
  bash: "Bash",
};

/**
 * Renders command/approval text with explicit line-break opportunities after
 * `=`, `/`, and `-` (and `_` only for tokens longer than 24 characters so
 * `GATEWAY_API_KEY` stays intact after `=` on 390px screens). Display JSX only;
 * copied clipboard text stays verbatim.
 */
function WrappableCodeText({ text }: { text: string }) {
  const tokens = text.split(/(\s+)/);
  return (
    <>
      {tokens.map((token, tokenIndex) => {
        if (!token) return null;
        if (/^\s+$/.test(token)) return <Fragment key={`s-${tokenIndex}`}>{token}</Fragment>;
        const pieces = token.split(/([=/-])/);
        return (
          <Fragment key={`t-${tokenIndex}`}>
            {pieces.map((piece, pieceIndex) => {
              if (!piece) return null;
              if (piece === "=") {
                return (
                  <Fragment key={pieceIndex}>
                    =
                    <Box
                      component="br"
                      aria-hidden="true"
                      sx={{ display: { xs: "inline", sm: "none" } }}
                    />
                    <wbr />
                  </Fragment>
                );
              }
              if (piece === "/" || piece === "-") {
                return (
                  <Fragment key={pieceIndex}>
                    {piece}
                    <wbr />
                  </Fragment>
                );
              }
              if (piece.length > 24 && piece.includes("_")) {
                const parts = piece.split(/(_)/);
                return (
                  <Fragment key={pieceIndex}>
                    {parts.map((part, partIndex) =>
                      part === "_" ? (
                        <Fragment key={partIndex}>
                          _
                          <wbr />
                        </Fragment>
                      ) : (
                        <Fragment key={partIndex}>{part}</Fragment>
                      ),
                    )}
                  </Fragment>
                );
              }
              return <Fragment key={pieceIndex}>{piece}</Fragment>;
            })}
          </Fragment>
        );
      })}
    </>
  );
}

export function ConnectAgentGuide({ onTestEndpoint, onLoadClick }: ConnectAgentGuideProps) {
  const [providerId, setProviderId] = useState("openai");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("gpt-4o-mini");
  const [apiKeyEnvDraft, setApiKeyEnvDraft] = useState("OPENAI_API_KEY");
  const [committedApiKeyEnv, setCommittedApiKeyEnv] = useState("OPENAI_API_KEY");
  const [approvedEnvNames, setApprovedEnvNames] = useState<string[]>([]);
  const [noApiKey, setNoApiKey] = useState(false);
  const [outputDir, setOutputDir] = useState("artifacts/live");
  const [validationAttempted, setValidationAttempted] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyMessage, setCopyMessage] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [activePath, setActivePath] = useState<string>("PATH 1");
  const [activeShell, setActiveShell] = useState<ShellKind>("powershell");
  const copyTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const client = createLiveApiClient();
    void client
      .probeHealth({ timeoutMs: 750, signal: controller.signal })
      .then((result) => {
        if (cancelled || !result.online || !result.health) return;
        const names = result.health.approved_custom_endpoints
          .map((endpoint) => validateApiKeyEnvName(endpoint.api_key_env))
          .filter((validation): validation is { ok: true; value: string } => validation.ok)
          .map((validation) => validation.value);
        setApprovedEnvNames(Array.from(new Set(names)));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  const config: EndpointConfig = {
    providerId,
    baseUrl,
    model,
    apiKeyEnv: noApiKey ? "" : committedApiKeyEnv,
    noApiKey,
  };
  const envFieldValidation = noApiKey ? null : validateApiKeyEnvName(apiKeyEnvDraft);
  const envFieldError = envFieldValidation !== null && !envFieldValidation.ok;
  const validation = useMemo(() => {
    const result = validateEndpointConfig(config);
    if (envFieldValidation !== null && !envFieldValidation.ok) {
      return {
        ...result,
        ok: false,
        apiKeyEnv: null,
        errors: [
          envFieldValidation.error,
          ...result.errors.filter((error) => error !== envFieldValidation.error),
        ],
      };
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId, baseUrl, model, committedApiKeyEnv, noApiKey, apiKeyEnvDraft, envFieldValidation]);

  const preset = getProviderPreset(providerId);
  const explicitBaseUrl = baseUrl.trim();
  const effectiveBaseUrl =
    explicitBaseUrl || preset?.base_url || (providerId === "azure" ? "" : "");
  const presetDefaultEnv = preset?.default_api_key_env ?? null;
  const resolvedEnvName = validation.apiKeyEnv;

  const envSuggestions = useMemo(() => {
    const names: string[] = [];
    if (presetDefaultEnv && validateApiKeyEnvName(presetDefaultEnv).ok) {
      names.push(presetDefaultEnv);
    }
    for (const envName of approvedEnvNames) {
      if (!names.includes(envName) && validateApiKeyEnvName(envName).ok) {
        names.push(envName);
      }
    }
    return names;
  }, [presetDefaultEnv, approvedEnvNames]);

  const baseUrlFieldValidation =
    baseUrl.trim().length > 0 ? validateBaseUrl(baseUrl) : null;
  const baseUrlFieldError =
    baseUrlFieldValidation !== null && !baseUrlFieldValidation.ok;

  const approvalEndpoint = useMemo<AllowEndpointInput | null>(() => {
    if (noApiKey) return null;
    if (!resolvedEnvName) return null;
    if (!effectiveBaseUrl) return null;
    const urlCheck = validateBaseUrl(effectiveBaseUrl);
    if (!urlCheck.ok) return null;
    if (providerId === CUSTOM_PROVIDER_ID) {
      return { baseUrl: urlCheck.value, apiKeyEnv: resolvedEnvName };
    }
    if (!preset || !preset.base_url) {
      return { baseUrl: urlCheck.value, apiKeyEnv: resolvedEnvName };
    }
    const presetUrl = validateBaseUrl(preset.base_url);
    const presetCanonical = presetUrl.ok ? presetUrl.value.replace(/\/+$/, "") : preset.base_url;
    const resolvedCanonical = urlCheck.value.replace(/\/+$/, "");
    const sameEndpoint = presetCanonical === resolvedCanonical;
    const sameEnv = presetDefaultEnv === resolvedEnvName;
    if (sameEndpoint && sameEnv) return null;
    return { baseUrl: urlCheck.value, apiKeyEnv: resolvedEnvName };
  }, [noApiKey, resolvedEnvName, effectiveBaseUrl, providerId, preset, presetDefaultEnv]);

  const serveCommands = useMemo<{ commands: ShellCommands | null; error: string | null }>(() => {
    try {
      return {
        commands: approvalEndpoint
          ? buildApproveEndpointCommands({
              baseUrl: approvalEndpoint.baseUrl,
              apiKeyEnv: approvalEndpoint.apiKeyEnv,
              host: "127.0.0.1",
              port: 8765,
            })
          : buildServeCommand({
              host: "127.0.0.1",
              port: 8765,
              allowEndpoints: [],
            }),
        error: null,
      };
    } catch (error) {
      return { commands: null, error: error instanceof Error ? error.message : String(error) };
    }
  }, [approvalEndpoint]);

  const runLiveCommands = useMemo<{ commands: ShellCommands | null; error: string | null }>(() => {
    if (!validation.ok) {
      return { commands: null, error: validation.errors.join(" ") };
    }
    try {
      return {
        commands: buildRunLiveCommand({
          provider: validation.providerId,
          baseUrl: explicitBaseUrl || null,
          model: validation.model,
          apiKeyEnv: validation.apiKeyEnv ?? "",
          noApiKey,
          output: outputDir.trim() || "artifacts/live",
        }),
        error: null,
      };
    } catch (error) {
      return { commands: null, error: error instanceof Error ? error.message : String(error) };
    }
  }, [validation, providerId, explicitBaseUrl, model, noApiKey, outputDir]);

  const replayCommands = useMemo<{ commands: ShellCommands | null; error: string | null }>(() => {
    const input = outputDir.trim() || "artifacts/live";
    const output = input.endsWith("-replay") ? input : `${input}-replay`;
    try {
      return {
        commands: buildReplayCommand({ input, output }),
        error: null,
      };
    } catch (error) {
      return { commands: null, error: error instanceof Error ? error.message : String(error) };
    }
  }, [outputDir]);

  function handleProviderChange(nextProviderId: string) {
    const nextPreset = getProviderPreset(nextProviderId);
    const nextEnv = nextPreset?.default_api_key_env ?? "";
    setProviderId(nextProviderId);
    setBaseUrl("");
    setApiKeyEnvDraft(nextEnv);
    setCommittedApiKeyEnv(nextEnv);
    setNoApiKey(
      nextPreset !== undefined &&
        nextPreset.default_api_key_env === null &&
        nextPreset.id !== CUSTOM_PROVIDER_ID,
    );
    setValidationAttempted(false);
    setCopyError(null);
    setCopyMessage(null);
    setCopiedKey(null);
  }

  function handleApiKeyEnvDraftChange(nextDraft: string) {
    setApiKeyEnvDraft(nextDraft);
    const result = validateApiKeyEnvName(nextDraft);
    if (result.ok) {
      setCommittedApiKeyEnv(result.value);
    }
  }

  function applyApiKeyEnvSuggestion(envName: string) {
    const result = validateApiKeyEnvName(envName);
    if (!result.ok) return;
    setApiKeyEnvDraft(result.value);
    setCommittedApiKeyEnv(result.value);
    setValidationAttempted(false);
  }

  async function handleCopy(key: string, label: string, text: string) {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    try {
      if (
        typeof navigator === "undefined" ||
        !navigator.clipboard ||
        typeof navigator.clipboard.writeText !== "function"
      ) {
        throw new Error("Clipboard API is unavailable in this browser.");
      }
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setCopyError(null);
      setCopyMessage(`Copied ${label} to clipboard.`);
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current));
        copiedTimerRef.current = null;
      }, 2400);
    } catch (error) {
      setCopiedKey(null);
      setCopyMessage(null);
      setCopyError(
        `Copy failed — select the command text and copy it manually. (${error instanceof Error ? error.message : "clipboard unavailable"})`,
      );
      copyTimerRef.current = window.setTimeout(() => {
        setCopyError(null);
        copyTimerRef.current = null;
      }, 6000);
    }
  }

  function handleTestEndpointLive() {
    setValidationAttempted(true);
    if (!validation.ok) return;
    onTestEndpoint({
      providerId: validation.providerId,
      baseUrl: explicitBaseUrl,
      model: validation.model,
      apiKeyEnv: validation.apiKeyEnv ?? "",
      noApiKey,
    });
  }

  const renderCommandBlock = (
    key: CommandKey,
    label: string,
    shell: ShellKind,
    command: string,
    prominent: boolean,
  ) => {
    const copyId = `${shell}-${key}`;
    const isCopied = copiedKey === copyId;
    return (
      <Box
        key={copyId}
        sx={(theme) => ({
          display: "grid",
          minWidth: 0,
          overflow: "hidden",
          borderRadius: "12px",
          border: prominent
            ? "1px solid rgba(203, 60, 18, 0.38)"
            : "1px solid var(--cb-palette-divider)",
          backgroundColor: prominent
            ? "var(--cb-palette-surfaceSubtle-main)"
            : "var(--cb-palette-background-paper)",
          ...theme.applyStyles("dark", {
            backgroundColor: prominent ? "#0B0B0D" : "#0D0D0F",
            borderColor: prominent ? "rgba(255, 184, 140, 0.30)" : "#1F1F23",
          }),
        })}
      >
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 1,
            minWidth: 0,
            px: 1.25,
            py: 0.75,
            borderBottom: "1px solid var(--cb-palette-divider)",
          }}
        >
          <Typography
            variant="caption"
            sx={{
              fontWeight: 700,
              letterSpacing: "0.04em",
              color: prominent
                ? "var(--cb-palette-text-primary)"
                : "var(--cb-palette-text-secondary)",
              overflowWrap: "anywhere",
            }}
          >
            {SHELL_LABEL[shell]} · {label}
          </Typography>
          <TactileButton
            tone="neutral"
            size="sm"
            data-testid={`copy-${copyId}`}
            aria-label={`Copy ${SHELL_LABEL[shell]} ${label} command`}
            startIcon={
              isCopied ? (
                <CheckRoundedIcon aria-hidden="true" sx={{ fontSize: 14 }} />
              ) : (
                <ContentCopyRoundedIcon aria-hidden="true" sx={{ fontSize: 14 }} />
              )
            }
            onClick={() => {
              void handleCopy(copyId, `${SHELL_LABEL[shell]} ${label} command`, command);
            }}
            sx={{ flexShrink: 0, fontSize: "0.6875rem", minHeight: 26, px: 1 }}
          >
            {isCopied ? "Copied" : "Copy"}
          </TactileButton>
        </Box>
        <Box
          component="pre"
          data-testid={`command-${copyId}`}
          sx={(theme) => ({
            m: 0,
            px: 1.25,
            py: 1,
            backgroundColor: prominent ? "var(--cb-palette-background-paper)" : "transparent",
            color: "var(--cb-palette-text-primary)",
            fontFamily: FONT_MONO,
            fontSize: "0.75rem",
            lineHeight: 1.6,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
            wordBreak: "normal",
            maxWidth: "100%",
            minWidth: 0,
            ...theme.applyStyles("dark", {
              backgroundColor: prominent ? "#070708" : "transparent",
            }),
          })}
        >
          <Box component="code" sx={{ fontFamily: "inherit" }}>
            <WrappableCodeText text={command} />
          </Box>
        </Box>
      </Box>
    );
  };

  const renderCommandGroup = (
    key: CommandKey,
    title: string,
    description: string,
    result: { commands: ShellCommands | null; error: string | null },
    extra?: ReactNode,
  ) => {
    const orderedShells: ShellKind[] =
      activeShell === "powershell" ? ["powershell", "bash"] : ["bash", "powershell"];
    const previewTitle = key === "serve" ? "callbench serve" : title;
    const body = (
      <>
        <Box sx={{ display: "grid", gap: 0.2, minWidth: 0 }}>
          <Typography variant="subtitle2" component="h3" sx={{ fontWeight: 600 }}>
            {previewTitle}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
            {description}
          </Typography>
        </Box>
        {extra}
        {result.commands ? (
          <Box sx={{ display: "grid", gap: 1, minWidth: 0 }}>
            {orderedShells.map((shell, index) =>
              renderCommandBlock(
                key,
                title,
                shell,
                result.commands![shell],
                index === 0,
              ),
            )}
          </Box>
        ) : (
          <Alert severity="info" data-testid={`${key}-command-placeholder`}>
            <Typography variant="body2">
              {result.error ?? "Complete the endpoint fields above to generate commands."}
            </Typography>
          </Alert>
        )}
      </>
    );
    if (key === "serve") {
      return (
        <Box
          component="section"
          aria-label={title}
          data-testid={`command-group-${key}`}
          sx={{ display: "grid", gap: 1.25, minWidth: 0 }}
        >
          {body}
        </Box>
      );
    }
    return (
      <Card
        component="section"
        aria-label={title}
        data-testid={`command-group-${key}`}
        sx={{ minWidth: 0 }}
      >
        <CardContent sx={{ display: "grid", gap: 1.25, minWidth: 0 }}>{body}</CardContent>
      </Card>
    );
  };

  const serveCopyShell = activeShell;
  const serveCopyText = serveCommands.commands?.[serveCopyShell] ?? "";

  return (
    <Box
      data-testid="connect-agent-guide"
      sx={{ display: "grid", gap: 2, minWidth: 0, width: "100%" }}
    >
      <Box sx={{ display: "grid", gap: 1, minWidth: 0 }}>
        <Typography component="h1" variant="h1" sx={{ fontWeight: 700 }}>
          Connect Your Agent
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 880 }}>
          Choose an OpenAI-compatible provider preset or custom base URL, build shell-safe CLI
          commands, and test the endpoint live with Visi. Only environment variable names are
          accepted — raw API keys never enter the dashboard, HTTP bodies, or command previews.
        </Typography>
      </Box>

      {/* 3-path overview */}
      <Box
        component="section"
        aria-label="Connection paths"
        data-testid="connect-path-cards"
        sx={{
          display: "grid",
          gridTemplateColumns: { xs: "minmax(0, 1fr)", md: "repeat(3, minmax(0, 1fr))" },
          gap: 1.5,
          minWidth: 0,
        }}
      >
        {overviewCards.map((card) => {
          const active = activePath === card.path;
          const pathSlug = card.path.replace(/\s+/g, "-");
          return (
            <Card
              key={card.title}
              data-testid={`connect-path-${pathSlug}`}
              sx={(theme) => ({
                position: "relative",
                minWidth: 0,
                borderRadius: "16px",
                border: active
                  ? "1.5px solid #CB3C12"
                  : "1px solid var(--cb-palette-divider)",
                transition:
                  "border-color 160ms ease, box-shadow 180ms ease, background-color 160ms ease",
                ...(active
                  ? {
                      backgroundColor: "#FFF7F2",
                      boxShadow:
                        "0 0 0 1px rgba(203, 60, 18, 0.22), 0 2px 8px -4px rgba(32, 30, 27, 0.12)",
                    }
                  : {}),
                "&:hover": {
                  borderColor: "rgba(203, 60, 18, 0.55)",
                },
                ...theme.applyStyles("dark", {
                  ...(active
                    ? {
                        backgroundColor: "#140E0C",
                        borderColor: "#D9481A",
                        boxShadow: "0 0 0 1px rgba(217, 72, 26, 0.35)",
                      }
                    : {}),
                }),
                "@media (prefers-reduced-motion: reduce)": { transition: "none" },
              })}
            >
              <CardContent
                sx={{
                  position: "relative",
                  display: "grid",
                  gap: 1.25,
                  alignContent: "start",
                  minWidth: 0,
                }}
              >
                {active ? (
                  <PathSelectedCheck
                    size={22}
                    sx={{ position: "absolute", top: 14, right: 14, pointerEvents: "none" }}
                  />
                ) : null}
                <ButtonBase
                  component="button"
                  type="button"
                  aria-pressed={active}
                  data-testid={`connect-path-select-${pathSlug}`}
                  onClick={() => setActivePath(card.path)}
                  sx={{
                    width: "100%",
                    display: "grid",
                    gap: 1.25,
                    textAlign: "left",
                    justifyItems: "stretch",
                    alignItems: "start",
                    borderRadius: "12px",
                    p: 0.5,
                    m: -0.5,
                    pr: active ? 4 : 0.5,
                    "&:focus-visible, &.Mui-focusVisible": {
                      outline: "2px solid var(--cb-palette-focusRing-main, #C2350E)",
                      outlineOffset: 2,
                    },
                  }}
                >
                  <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1.5, minWidth: 0 }}>
                    <PathCardBadge kind={card.kind} active={active} size={48} />
                    <Box sx={{ minWidth: 0, pt: 0.25 }}>
                      <Typography
                        variant="overline"
                        color="text.secondary"
                        sx={{ display: "block", fontWeight: 700, letterSpacing: "0.08em" }}
                      >
                        {card.path}
                      </Typography>
                      <Typography component="h2" variant="h3" sx={{ fontWeight: 700 }}>
                        {card.title}
                      </Typography>
                    </Box>
                  </Box>
                  <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                    {card.description}
                  </Typography>
                </ButtonBase>
                {card.path === "PATH 3" && onLoadClick ? (
                  <Box>
                    <TactileButton
                      tone="neutral"
                      size="sm"
                      startIcon={<FolderOpenRoundedIcon aria-hidden="true" sx={{ fontSize: 16 }} />}
                      data-testid="connect-load-local-run"
                      onClick={onLoadClick}
                    >
                      Load Local Run
                    </TactileButton>
                  </Box>
                ) : null}
              </CardContent>
            </Card>
          );
        })}
      </Box>

      {/* Interactive endpoint & CLI command builder */}
      <Box
        data-testid="connect-command-builder"
        sx={{
          display: "grid",
          gridTemplateColumns: {
            xs: "minmax(0, 1fr)",
            lg: "minmax(0, 1.05fr) minmax(0, 0.95fr)",
          },
          gap: 2,
          alignItems: "start",
          minWidth: 0,
        }}
      >
        <Card component="section" aria-label="Endpoint configuration" sx={{ minWidth: 0 }}>
          <CardContent sx={{ display: "grid", gap: 1.5, minWidth: 0 }}>
            <Box sx={{ display: "grid", gap: 0.35, minWidth: 0 }}>
              <Typography component="h2" variant="h2" sx={{ fontWeight: 700, fontSize: "1.2rem" }}>
                Endpoint Settings
              </Typography>
              <Typography variant="body2" color="text.secondary">
                Configure an OpenAI-compatible endpoint. Commands quote arguments safely for
                PowerShell and Bash.
              </Typography>
            </Box>

            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: { xs: "minmax(0, 1fr)", sm: "repeat(2, minmax(0, 1fr))" },
                columnGap: 1.5,
                rowGap: 2,
                minWidth: 0,
              }}
            >
              <FormControl fullWidth size="small">
                <InputLabel id="connect-provider-label">Provider preset</InputLabel>
                <Select
                  labelId="connect-provider-label"
                  id="connect-provider-select"
                  label="Provider preset"
                  value={providerId}
                  onChange={(event) => handleProviderChange(String(event.target.value))}
                  SelectDisplayProps={
                    { "data-testid": "connect-provider-select" } as unknown as HTMLAttributes<HTMLDivElement>
                  }
                >
                  {PROVIDER_PRESETS.map((entry) => (
                    <MenuItem key={entry.id} value={entry.id}>
                      {entry.display_name}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>

              <TextField
                id="connect-model-id"
                label="Model ID"
                size="small"
                fullWidth
                value={model}
                onChange={(event) => setModel(event.currentTarget.value)}
                placeholder={providerId === "openai" ? "gpt-4o-mini" : "model ID"}
                slotProps={{ htmlInput: { "data-testid": "connect-model-input" } }}
              />

              <Box sx={{ gridColumn: { xs: "auto", sm: "1 / -1" }, minWidth: 0 }}>
                <TextField
                  id="connect-base-url"
                  label="Base URL"
                  size="small"
                  fullWidth
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.currentTarget.value)}
                  placeholder={preset?.base_url ?? "https://gateway.example.test/v1"}
                  error={baseUrlFieldError}
                  helperText={
                    baseUrlFieldError
                      ? baseUrlFieldValidation?.ok === false
                        ? baseUrlFieldValidation.error
                        : "Invalid base URL"
                      : providerId === CUSTOM_PROVIDER_ID || providerId === "azure"
                        ? "Required for custom and Azure endpoints (https, or loopback http)."
                        : "Optional override for this preset."
                  }
                  slotProps={{ htmlInput: { "data-testid": "connect-base-url-input" } }}
                />
              </Box>

              <Box sx={{ display: "grid", gap: 0.75, minWidth: 0, alignContent: "start" }}>
                <TextField
                  id="connect-api-key-env"
                  label="API key env var"
                  size="small"
                  fullWidth
                  value={apiKeyEnvDraft}
                  disabled={noApiKey}
                  onChange={(event) => handleApiKeyEnvDraftChange(event.currentTarget.value)}
                  placeholder={presetDefaultEnv ?? "GATEWAY_API_KEY"}
                  error={envFieldError}
                  helperText={
                    envFieldError && envFieldValidation && !envFieldValidation.ok
                      ? envFieldValidation.error
                      : noApiKey
                        ? "No API key will be sent."
                        : "Environment variable NAME only (e.g. OPENAI_API_KEY) — never the raw secret. Secret-like checks are heuristic, not guaranteed detection."
                  }
                  slotProps={{ htmlInput: { "data-testid": "connect-api-key-env-input" } }}
                />
                {!noApiKey && envSuggestions.length > 0 ? (
                  <Box
                    sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.5, minWidth: 0 }}
                  >
                    <Typography variant="caption" color="text.secondary">
                      Quick select:
                    </Typography>
                    {envSuggestions.map((envName) => (
                      <Chip
                        key={envName}
                        size="small"
                        clickable
                        variant="outlined"
                        label={envName}
                        data-testid={`connect-env-suggestion-${envName}`}
                        onClick={() => applyApiKeyEnvSuggestion(envName)}
                        sx={{ ...monoTextSx, fontSize: "0.625rem", maxWidth: "100%" }}
                      />
                    ))}
                  </Box>
                ) : null}
              </Box>

              <TextField
                id="connect-output-dir"
                label="Artifact output folder"
                size="small"
                fullWidth
                value={outputDir}
                onChange={(event) => setOutputDir(event.currentTarget.value)}
                placeholder="artifacts/live"
                slotProps={{ htmlInput: { "data-testid": "connect-output-input" } }}
              />

              <Box
                sx={{
                  gridColumn: { xs: "auto", sm: "1 / -1" },
                  display: "flex",
                  flexDirection: "column",
                  gap: 0.5,
                  minWidth: 0,
                }}
              >
                <FormControlLabel
                  control={
                    <Checkbox
                      size="small"
                      checked={noApiKey}
                      onChange={(event) => setNoApiKey(event.currentTarget.checked)}
                    />
                  }
                  label="No API key (send no auth header)"
                />
                <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                  {preset?.notes ?? "Select a provider preset or custom endpoint."}
                </Typography>
              </Box>
            </Box>

            {validationAttempted && !validation.ok ? (
              <Alert severity="warning" data-testid="connect-validation-alert">
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  Complete the endpoint configuration before testing live:
                </Typography>
                <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2.5 }}>
                  {validation.errors.map((message) => (
                    <li key={message}>
                      <Typography variant="body2">{message}</Typography>
                    </li>
                  ))}
                </Box>
              </Alert>
            ) : null}

            {validation.ok ? null : (
              <Typography variant="caption" color="text.secondary" data-testid="connect-builder-hint">
                {model.trim().length === 0
                  ? "Enter a model ID to generate run-live commands and test the endpoint."
                  : validation.errors.join(" ")}
              </Typography>
            )}

            <Box
              sx={{
                display: "flex",
                alignItems: "center",
                gap: 1,
                minWidth: 0,
                pt: 0.5,
              }}
            >
              <TactileButton
                tone="violet"
                glow
                size="md"
                type="button"
                data-testid="test-endpoint-live"
                disabled={!validation.ok}
                startIcon={<PlayArrowRoundedIcon aria-hidden="true" />}
                onClick={handleTestEndpointLive}
                sx={{ minHeight: 42, borderRadius: "12px", px: 2.25 }}
              >
                Test This Endpoint Live
              </TactileButton>
            </Box>
          </CardContent>
        </Card>

        <Card component="section" aria-label="Command preview" sx={{ minWidth: 0 }}>
          <CardContent sx={{ display: "grid", gap: 1.25, minWidth: 0 }}>
            <Box sx={{ display: "grid", gap: 0.35, minWidth: 0 }}>
              <Typography component="h2" variant="h2" sx={{ fontWeight: 700, fontSize: "1.2rem" }}>
                Command Preview
              </Typography>
              <Typography variant="body2" color="text.secondary">
                Generated shell-safe commands for the current endpoint configuration. All 15
                CB-202B presets plus a custom OpenAI-compatible endpoint are supported.
              </Typography>
            </Box>

            <Box
              sx={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 1,
                minWidth: 0,
              }}
            >
              <TactileSegmentedControl<ShellKind>
                ariaLabel="Command shell preview"
                testId="connect-shell-toggle"
                size="sm"
                value={activeShell}
                onChange={setActiveShell}
                options={[
                  { value: "powershell", label: "PowerShell", testId: "connect-shell-powershell" },
                  { value: "bash", label: "Bash", testId: "connect-shell-bash" },
                ]}
                sx={{ minWidth: 210, flex: { xs: "1 1 200px", sm: "0 1 auto" } }}
              />
              <TactileButton
                tone="neutral"
                size="sm"
                data-testid="copy-active-serve-command"
                aria-label={`Copy ${SHELL_LABEL[serveCopyShell]} callbench serve command`}
                disabled={!serveCommands.commands}
                startIcon={
                  copiedKey === `${serveCopyShell}-serve` ? (
                    <CheckRoundedIcon aria-hidden="true" sx={{ fontSize: 14 }} />
                  ) : (
                    <ContentCopyRoundedIcon aria-hidden="true" sx={{ fontSize: 14 }} />
                  )
                }
                onClick={() => {
                  if (!serveCommands.commands) return;
                  void handleCopy(
                    `${serveCopyShell}-serve`,
                    `${SHELL_LABEL[serveCopyShell]} callbench serve command`,
                    serveCopyText,
                  );
                }}
                sx={{ minHeight: 32, px: 1.5 }}
              >
                {copiedKey === `${serveCopyShell}-serve` ? "Copied" : "Copy"}
              </TactileButton>
            </Box>

            {copyMessage ? (
              <Alert severity="success" data-testid="copy-success-alert" sx={{ py: 0.25 }}>
                <Typography variant="body2" role="status">
                  {copyMessage}
                </Typography>
              </Alert>
            ) : null}
            {copyError ? (
              <Alert severity="warning" data-testid="copy-error-alert" sx={{ py: 0.25 }}>
                <Typography variant="body2" role="alert">
                  {copyError}
                </Typography>
              </Alert>
            ) : null}

            <Box sx={{ display: "grid", gap: 1.5, minWidth: 0 }}>
              {renderCommandGroup(
                "serve",
                "callbench serve",
                "Start the loopback-only Python bridge used by Live Agent Test. Restart it with --allow-endpoint when testing an authenticated custom endpoint.",
                serveCommands,
                approvalEndpoint ? (
                  <Alert
                    severity="warning"
                    data-testid="serve-approval-note"
                    sx={{
                      py: 0.25,
                      minWidth: 0,
                      "& .MuiAlert-message": { minWidth: 0, overflow: "hidden" },
                    }}
                  >
                    <Typography
                      variant="body2"
                      sx={{ overflowWrap: "anywhere", wordBreak: "normal", minWidth: 0 }}
                    >
                      Custom endpoint approval required. The previews include{" "}
                      <Box component="code" sx={{ ...monoTextSx, fontSize: "0.75rem" }}>
                        <WrappableCodeText
                          text={`--allow-endpoint ${approvalEndpoint.baseUrl}=${approvalEndpoint.apiKeyEnv}`}
                        />
                      </Box>
                      <Box
                        component="br"
                        aria-hidden="true"
                        sx={{ display: { xs: "inline", sm: "none" } }}
                      />{" "}
                      for the startup credential + destination binding.
                    </Typography>
                  </Alert>
                ) : null,
              )}

            </Box>
          </CardContent>
        </Card>
      </Box>

      {/* Remaining CLI command previews */}
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: { xs: "minmax(0, 1fr)", lg: "repeat(2, minmax(0, 1fr))" },
          gap: 2,
          minWidth: 0,
        }}
      >
        {renderCommandGroup(
          "run-live",
          "callbench run-live",
          "Run the bounded live suite and write authoritative Python evaluator artifacts for Release Comparison.",
          runLiveCommands,
        )}

        {renderCommandGroup(
          "replay",
          "callbench replay",
          "Re-derive findings from saved trace JSON files offline, then load the output folder with Load Local Run.",
          replayCommands,
        )}
      </Box>

      {/* Sandbox tool contract & artifact schema reference */}
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: { xs: "minmax(0, 1fr)", lg: "repeat(2, minmax(0, 1fr))" },
          gap: 2,
          minWidth: 0,
        }}
      >
        <Card data-testid="sandbox-tool-contract" sx={{ minWidth: 0 }}>
          <CardContent sx={{ display: "grid", gap: 1.5, minWidth: 0 }}>
            <Box sx={{ display: "grid", gap: 0.25 }}>
              <Typography component="h2" variant="h3" sx={{ fontWeight: 600 }}>
                Sandbox Tool Contract
              </Typography>
              <Typography variant="body2" color="text.secondary">
                Every session runs against a fresh SQLite BookingCalendar seeded with booking B-1
                at Thursday, January 7 at 10:00. Agents may call only these three booking-scoped
                tools.
              </Typography>
            </Box>
            <Box sx={{ display: "grid", minWidth: 0 }}>
              {SANDBOX_TOOLS.map((tool, index) => (
                <Box
                  key={tool.name}
                  data-testid={`sandbox-tool-${tool.name}`}
                  sx={{
                    display: "grid",
                    gap: 0.35,
                    py: 1.25,
                    borderTop: index === 0 ? "none" : "1px solid var(--cb-palette-divider)",
                    minWidth: 0,
                  }}
                >
                  <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
                    <Typography sx={{ ...monoTextSx, fontSize: "0.8125rem", fontWeight: 700 }}>
                      {tool.name}
                    </Typography>
                    <Chip
                      size="small"
                      label={tool.argumentsSummary}
                      sx={{ ...monoTextSx, fontSize: "0.625rem" }}
                    />
                  </Box>
                  <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                    {tool.purpose}
                  </Typography>
                </Box>
              ))}
            </Box>
            <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
              Server ceilings: 4,000 chars/message, 24 user turns/session, 6 tool calls/turn,
              timeout_s ≤ 60, max_wall_clock_s ≤ 120, max_turns ≤ 8, max_output_tokens ≤ 2048.
              Raw secret fields (api_key, token, secret, authorization) are rejected with HTTP 400.
            </Typography>
          </CardContent>
        </Card>

        <Card data-testid="artifact-schema-reference" sx={{ minWidth: 0 }}>
          <CardContent sx={{ display: "grid", gap: 1.5, minWidth: 0 }}>
            <Box sx={{ display: "grid", gap: 0.25 }}>
              <Typography component="h2" variant="h3" sx={{ fontWeight: 600 }}>
                Artifact Schema Reference
              </Typography>
              <Typography variant="body2" color="text.secondary">
                JSON artifacts load directly in Release Comparison and the Case Inspector. Schema
                envelopes require schema_version: 1; evaluator verdicts are read verbatim.
              </Typography>
            </Box>
            <Box sx={{ display: "grid", minWidth: 0 }}>
              {ARTIFACT_SCHEMA_REFERENCE.map((artifact, index) => (
                <Box
                  key={artifact.path}
                  sx={{
                    display: "grid",
                    gap: 0.2,
                    py: 1,
                    borderTop: index === 0 ? "none" : "1px solid var(--cb-palette-divider)",
                    minWidth: 0,
                  }}
                >
                  <Typography sx={{ ...monoTextSx, fontSize: "0.75rem", fontWeight: 700 }}>
                    {artifact.path}
                  </Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                    {artifact.description}
                  </Typography>
                </Box>
              ))}
            </Box>
            <Box sx={{ display: "grid", gap: 0.5, minWidth: 0 }}>
              <Typography variant="overline" color="text.secondary" sx={{ fontWeight: 600 }}>
                Loopback bridge endpoints
              </Typography>
              <Typography variant="caption" color="text.secondary" sx={{ ...monoTextSx, overflowWrap: "anywhere" }}>
                GET /api/v1/health · GET /api/v1/providers · POST /api/v1/sessions · GET/DELETE
                /api/v1/sessions/&#123;session_id&#125; · POST /api/v1/sessions/&#123;session_id&#125;/message ·
                POST /api/v1/sessions/&#123;session_id&#125;/finish · POST /api/v1/runs/live
              </Typography>
            </Box>
          </CardContent>
        </Card>
      </Box>
    </Box>
  );
}

export default ConnectAgentGuide;
