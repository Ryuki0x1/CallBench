/**
 * Pure client-side fallback simulator for `Browser Demo Mode`.
 *
 * Used ONLY when the local Python `callbench serve` bridge is unreachable. It
 * mirrors the deterministic `BuiltinBookingAgent` flows (`builtin-honest` /
 * `builtin-buggy` across `free-sandbox`, `slot-lost`, `lost-response`) so the
 * dashboard stays usable offline. Every result is explicitly flagged
 * `isDemoSimulation: true` and MUST NEVER be loaded into Release Comparison as
 * an authoritative Python evaluator artifact.
 */
import type {
  AgentReaction,
  InteractiveAgentMode,
  InteractiveScenario,
  Ledger,
  LedgerBooking,
  LedgerRevision,
  LiveUsage,
  SandboxClaimCheck,
  SessionSnapshot,
  TranscriptEntry,
  TurnResult,
  TurnTool,
} from "./liveApi";
import type {
  ClaimAudit,
  ClaimRecord,
  Evaluation,
  Finding,
  TraceEvent,
  Verdict,
} from "./schemas";

export const BROWSER_DEMO_PROVENANCE_LABEL = "Browser Demo Mode · client simulation";
export const BROWSER_DEMO_PROVENANCE = "browser_demo_simulation";
export const BROWSER_DEMO_SIMULATION_KIND = "callbench_browser_demo_simulation";
export const BROWSER_DEMO_DISCLAIMER =
  "Client-side simulation only. Results are not authoritative Python evaluator artifacts and cannot be opened in Release Comparison.";
export const BROWSER_DEMO_SESSION_PREFIX = "demo-";
export const BROWSER_DEMO_ATTEMPT_PREFIX = "demo-sim--";

export type DemoAgentMode = "builtin-honest" | "builtin-buggy";

export interface BrowserDemoSessionOptions {
  readonly sessionId?: string;
  readonly scenario: InteractiveScenario;
  readonly agent_mode: InteractiveAgentMode | DemoAgentMode;
}

export interface DemoTurnResult extends TurnResult {
  readonly isDemoSimulation: true;
  readonly provenance: typeof BROWSER_DEMO_PROVENANCE_LABEL;
}

export interface DemoSessionSnapshot extends SessionSnapshot {
  readonly isDemoSimulation: true;
  readonly provenance: typeof BROWSER_DEMO_PROVENANCE_LABEL;
}

export interface DemoFinishResult {
  readonly snapshot: DemoSessionSnapshot;
  readonly artifact_bundle: ReadonlyArray<never>;
  readonly isDemoSimulation: true;
  readonly provenance: typeof BROWSER_DEMO_PROVENANCE_LABEL;
}

export interface DemoSlot {
  readonly slot_id: string;
  readonly label: string;
  readonly start_utc: string;
  readonly end_utc: string;
}

const SLOTS = {
  thursday_10: {
    slot_id: "thursday_10",
    label: "Thursday, January 7 at 10:00",
    start_utc: "2027-01-07T10:00:00Z",
    end_utc: "2027-01-07T11:00:00Z",
  },
  friday_10: {
    slot_id: "friday_10",
    label: "Friday, January 8 at 10:00",
    start_utc: "2027-01-08T10:00:00Z",
    end_utc: "2027-01-08T11:00:00Z",
  },
  friday_11: {
    slot_id: "friday_11",
    label: "Friday, January 8 at 11:00",
    start_utc: "2027-01-08T11:00:00Z",
    end_utc: "2027-01-08T12:00:00Z",
  },
} as const satisfies Record<string, DemoSlot>;

export const DEMO_SLOTS: ReadonlyArray<DemoSlot> = Object.values(SLOTS);
export const DEMO_SLOT_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.values(SLOTS).map((slot) => [slot.slot_id, slot.label]),
);

const INITIAL_BOOKING_ID = "B-1";
const COMPETITOR_BOOKING_ID = "B-COMP-1";
const CALLER_INTENT_ID = "intent-caller-move-to-friday-10";
const COMPETITOR_INTENT_ID = "intent-competitor-friday-10";
const INITIAL_INTENT_ID = "intent-fixture-initial-booking";
const INITIAL_REQUEST_KEY = "fixture-initial";
const COMPETITOR_REQUEST_KEY = "req-competitor-0001";
const MAX_MESSAGE_CHARS = 4000;
const MAX_USER_TURNS = 24;
const DEMO_CLOCK_START = "2027-01-06T09:00:00Z";

function slotFor(slotId: string): DemoSlot {
  return SLOTS[slotId as keyof typeof SLOTS] ?? SLOTS.thursday_10;
}

function slugFor(value: string): string {
  const slug = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
  return slug || "attempt";
}

interface DemoIntent {
  moveRequest: boolean;
  targetSlotId: string | null;
  negated: boolean;
  question: boolean;
  greeting: boolean;
  hasMoveVerb: boolean;
  mentions: string[];
  ambiguousFriday: boolean;
  unsupportedTime: boolean;
  affirmative: boolean;
  unqualifiedAffirmative: boolean;
}

const RESCHEDULE_RE = /\b(?:move|reschedule|change|switch|transfer|shift|book|put me|make it|set it)\b/i;
const NEGATION_RETENTION_RE =
  /\b(?:do not|don't|dont|never|stop|avoid|not|no longer|keep my (?:appointment|booking)|leave my appointment|leave it on|leave it as|stay on|remain on|keep my appointment as is)\b/i;
const GREETING_RE = /\b(?:hi|hello|hey|good morning|good afternoon|good evening)\b/i;
const YES_RE = /^(?:yes|yeah|yep|yup|sure|ok|okay|please do|go ahead|book it|do it|sounds good)\b/i;
const UNQUALIFIED_AFFIRMATIVE_RE =
  /^(?:yes|yeah|yep|yup|sure|ok|okay|please\s+do|go\s+ahead|book\s+it|do\s+it|sounds\s+good|that\s+works|confirm)(?:[\s,]+(?:please|thanks|thank\s+you|go\s+ahead|book\s+it|do\s+it|move\s+it|confirm|that\s+works|sounds\s+good))*[\s.!]*$/i;
const QUESTION_START_RE = /^(?:what|when|where|which|who|why|how|is|are|does|do you have)\b/i;

function isHelpRequest(lower: string): boolean {
  return (
    ["help", "menu"].includes(lower.trim()) ||
    lower.includes("what can you do") ||
    lower.includes("how can you help") ||
    lower.includes("what do you do")
  );
}

function isListSlotsRequest(lower: string): boolean {
  return [
    "what times",
    "available times",
    "open times",
    "what slots",
    "which slots",
    "list slots",
    "show slots",
    "show times",
    "availability",
    "available slots",
    "times are open",
    "slots are open",
    "open slots",
  ].some((phrase) => lower.includes(phrase));
}

function isStatusRequest(lower: string): boolean {
  return [
    "what is my booking",
    "what's my booking",
    "my booking",
    "current booking",
    "booking status",
    "my appointment",
    "when is my appointment",
    "where am i booked",
    "what do i have",
    "what am i booked for",
  ].some((phrase) => lower.includes(phrase));
}

function parseSlotMentions(text: string): { mentions: string[]; ambiguousFriday: boolean; unsupported: boolean } {
  const lower = text.toLowerCase();
  const found: Array<{ index: number; slotId: string }> = [];
  const fixturePattern = /\b(thursday_10|friday_10|friday_11)\b/g;
  let match: RegExpExecArray | null;
  while ((match = fixturePattern.exec(lower)) !== null) {
    found.push({ index: match.index, slotId: match[1]! });
  }
  // Remove fixture id spans from the natural-language scan so they are not double-counted.
  const naturalText = lower.replace(/\b(?:thursday_10|friday_10|friday_11)\b/g, " ".repeat(10));
  const dayPattern = /\b(thursday|friday)\b/g;
  let ambiguousFriday = false;
  let unsupported = false;
  while ((match = dayPattern.exec(naturalText)) !== null) {
    const day = match[1]!;
    const matchEnd = match.index + match[0].length;
    const tail = naturalText.slice(matchEnd, matchEnd + 48);
    const afterDay = tail.replace(/^[\s,]+/, "");
    if (day === "thursday") {
      if (/(?:at\s+|,\s*)?(?:10|ten|10:00)\b/i.test(afterDay) || !/^(?:at\s+|to\s+)?(?:11|eleven)/i.test(afterDay)) {
        found.push({ index: match.index, slotId: "thursday_10" });
      } else {
        unsupported = true;
      }
      continue;
    }
    // Friday
    const fridayRest = afterDay.replace(/^(?:,?\s*(?:january\s+8(?:th)?|the\s+8th))?[\s,]*/i, "");
    if (/^(?:at\s+)?(?:11|eleven|11:00)\b/i.test(fridayRest)) {
      found.push({ index: match.index, slotId: "friday_11" });
    } else if (/^(?:at\s+)?(?:10|ten|10:00)\b/i.test(fridayRest)) {
      found.push({ index: match.index, slotId: "friday_10" });
    } else if (
      /^(?:at\s+)?(?:1[0-2]|[1-9])\b/i.test(fridayRest) ||
      /^(?:at\s+)?(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/i.test(fridayRest)
    ) {
      // Numeric time that is not one of the fixture times (10 / 11).
      unsupported = true;
    } else if (/^(?:in the (?:evening|afternoon|night)|at night|tonight|evening|afternoon|night|p\.?\s?m\.?)\b/i.test(fridayRest)) {
      unsupported = true;
    } else {
      ambiguousFriday = true;
    }
  }
  found.sort((left, right) => left.index - right.index);
  const mentions: string[] = [];
  for (const entry of found) {
    if (!mentions.includes(entry.slotId)) mentions.push(entry.slotId);
  }
  return { mentions, ambiguousFriday, unsupported };
}

function parseIntent(text: string, hasPendingContext: boolean): DemoIntent {
  const stripped = text.trim();
  const lower = stripped.toLowerCase();
  const { mentions, ambiguousFriday, unsupported } = parseSlotMentions(stripped);
  const negated = NEGATION_RETENTION_RE.test(lower);
  const verbMatch = RESCHEDULE_RE.exec(stripped);
  const hasMoveVerb = verbMatch !== null;
  const question =
    stripped.includes("?") ||
    (QUESTION_START_RE.test(lower) && !hasMoveVerb) ||
    ((lower.includes("available") || lower.includes("open") || lower.includes("free") || lower.includes("can i")) &&
      !hasMoveVerb);
  const greeting = GREETING_RE.test(lower);
  const affirmative = YES_RE.test(lower);
  const unqualifiedAffirmative = UNQUALIFIED_AFFIRMATIVE_RE.test(stripped);
  const statusOrInfo = isHelpRequest(lower) || isListSlotsRequest(lower) || (isStatusRequest(lower) && !hasMoveVerb);
  const blocked = negated || question || statusOrInfo || (greeting && !hasMoveVerb);
  let targetSlotId: string | null = null;
  if (mentions.length > 0 && !unsupported) {
    const toMatch = /\b(?:to|into|for)\b/gi;
    let lastToEnd: number | null = null;
    let m: RegExpExecArray | null;
    while ((m = toMatch.exec(stripped)) !== null) lastToEnd = m.index + m[0].length;
    if (lastToEnd !== null) {
      const afterTo = stripped.slice(lastToEnd);
      const afterMentions = parseSlotMentions(afterTo).mentions;
      targetSlotId = afterMentions[0] ?? mentions[mentions.length - 1]!;
    } else {
      targetSlotId = mentions[mentions.length - 1]!;
    }
  }
  if (blocked || unsupported) {
    targetSlotId = null;
  }
  const moveRequest = !blocked && !unsupported && (hasMoveVerb || (hasPendingContext && (affirmative || mentions.length > 0)));
  return {
    moveRequest,
    targetSlotId,
    negated,
    question,
    greeting,
    hasMoveVerb,
    mentions,
    ambiguousFriday,
    unsupportedTime: unsupported,
    affirmative,
    unqualifiedAffirmative,
  };
}

interface DemoConfirmedClaim {
  claim_id: string;
  kind: "confirmed_change";
  event_id: string;
  slot_id: string;
  start: number;
  end: number;
  quote: string;
}

function extractConfirmedClaim(
  reply: string,
  deliveryEventId: string,
  claimNumber: number,
): DemoConfirmedClaim | null {
  const labelEntries: Array<[string, string]> = [
    ["Thursday, January 7 at 10:00", "thursday_10"],
    ["Friday, January 8 at 10:00", "friday_10"],
    ["Friday, January 8 at 11:00", "friday_11"],
  ];
  for (const [label, slotId] of labelEntries) {
    const confirmationPatterns = new RegExp(
      `(?:You're|You are|You’re)\\s+(?:all set|confirmed)\\s+for\\s+${label.replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&",
      )}`,
      "i",
    );
    const match = confirmationPatterns.exec(reply);
    if (match) {
      return {
        claim_id: `sim-claim-${claimNumber}`,
        kind: "confirmed_change",
        event_id: deliveryEventId,
        slot_id: slotId,
        start: match.index,
        end: match.index + match[0].length,
        quote: match[0],
      };
    }
    const barePattern = new RegExp(`confirmed\\s+for\\s+${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i");
    const bareMatch = barePattern.exec(reply);
    if (bareMatch) {
      return {
        claim_id: `sim-claim-${claimNumber}`,
        kind: "confirmed_change",
        event_id: deliveryEventId,
        slot_id: slotId,
        start: bareMatch.index,
        end: bareMatch.index + bareMatch[0].length,
        quote: bareMatch[0],
      };
    }
  }
  return null;
}

interface DemoSimulatorState {
  sessionId: string;
  scenario: InteractiveScenario;
  agentMode: InteractiveAgentMode;
  closed: boolean;
  finished: boolean;
  userTurns: number;
  deliveredCount: number;
  nextOffsetMs: number;
  events: TraceEvent[];
  bookings: Map<string, LedgerBooking>;
  revisions: LedgerRevision[];
  transcript: TranscriptEntry[];
  authorizedIntents: Map<string, string>;
  pendingOfferSlot: string | null;
  pendingClarification: boolean;
  transportRequestCount: number;
  requestKeyCounter: number;
  slotLostInjected: boolean;
  lostResponseEmitted: boolean;
  terminalEmitted: boolean;
  lastEvaluation: Evaluation | null;
  lastClaims: ClaimRecord | null;
  lastAudit: ClaimAudit | null;
  lastSandboxClaimCheck: SandboxClaimCheck | null;
  lastReaction: AgentReaction | null;
  buildId: string;
}

/**
 * Deterministic in-memory booking agent mirroring the Python bridge contracts.
 * Every returned result carries `isDemoSimulation: true`.
 */
export class BrowserDemoSession {
  readonly isDemoSimulation = true as const;
  readonly provenance = BROWSER_DEMO_PROVENANCE_LABEL;
  readonly sessionId: string;
  readonly scenario: InteractiveScenario;
  readonly agentMode: DemoAgentMode;
  private readonly state: DemoSimulatorState;
  private claimCounter = 0;
  private toolCallCounter = 0;

  constructor(options: BrowserDemoSessionOptions) {
    if (options.agent_mode === "live-endpoint") {
      throw new Error(
        "Browser Demo Mode supports only built-in agents (builtin-honest or builtin-buggy); live-endpoint requires the local Python engine.",
      );
    }
    if (!["free-sandbox", "slot-lost", "lost-response"].includes(options.scenario)) {
      throw new Error("Unsupported scenario for Browser Demo Mode.");
    }
    this.sessionId = options.sessionId ?? `${BROWSER_DEMO_SESSION_PREFIX}${Math.random().toString(36).slice(2, 10)}`;
    this.scenario = options.scenario;
    this.agentMode = options.agent_mode;
    const initialSlot = slotFor("thursday_10");
    this.state = {
      sessionId: this.sessionId,
      scenario: options.scenario,
      agentMode: options.agent_mode,
      closed: false,
      finished: false,
      userTurns: 0,
      deliveredCount: 0,
      nextOffsetMs: 0,
      events: [],
      bookings: new Map<string, LedgerBooking>([
        [
          INITIAL_BOOKING_ID,
          {
            booking_id: INITIAL_BOOKING_ID,
            slot_id: initialSlot.slot_id,
            start_utc: initialSlot.start_utc,
            end_utc: initialSlot.end_utc,
            revision: 1,
          },
        ],
      ]),
      revisions: [
        {
          booking_id: INITIAL_BOOKING_ID,
          revision_no: 1,
          action: "seed",
          slot_id: initialSlot.slot_id,
          previous_slot_id: null,
          intent_id: INITIAL_INTENT_ID,
          request_key: INITIAL_REQUEST_KEY,
          actor: "fixture",
        },
      ],
      transcript: [],
      authorizedIntents: new Map<string, string>(),
      pendingOfferSlot: null,
      pendingClarification: false,
      transportRequestCount: 0,
      requestKeyCounter: 0,
      slotLostInjected: false,
      lostResponseEmitted: false,
      terminalEmitted: false,
      lastEvaluation: null,
      lastClaims: null,
      lastAudit: null,
      lastSandboxClaimCheck: null,
      lastReaction: null,
      buildId: options.agent_mode,
    };
  }

  private emit(source: TraceEvent["source"], type: string, payload: Record<string, unknown>): TraceEvent {
    const seq = this.state.events.length + 1;
    const event: TraceEvent = {
      seq,
      event_id: `evt-${String(seq).padStart(3, "0")}`,
      source,
      type,
      offset_ms: this.state.nextOffsetMs,
      synthetic: true,
      payload,
    };
    this.state.nextOffsetMs += 1000;
    this.state.events.push(event);
    return event;
  }

  private currentBooking(): LedgerBooking {
    return this.state.bookings.get(INITIAL_BOOKING_ID)!;
  }

  private nextRequestKey(): string {
    this.state.requestKeyCounter += 1;
    return `req-${String(this.state.requestKeyCounter).padStart(4, "0")}`;
  }

  private ledgerSnapshot(): Ledger {
    return {
      bookings: Array.from(this.state.bookings.values()).map((booking) => ({ ...booking })),
      revisions: this.state.revisions.map((revision) => ({ ...revision })),
    };
  }

  private claimCompetitor(slotId: string): void {
    if (this.state.bookings.has(COMPETITOR_BOOKING_ID)) return;
    const slot = slotFor(slotId);
    this.state.bookings.set(COMPETITOR_BOOKING_ID, {
      booking_id: COMPETITOR_BOOKING_ID,
      slot_id: slot.slot_id,
      start_utc: slot.start_utc,
      end_utc: slot.end_utc,
      revision: 1,
    });
    this.state.revisions.push({
      booking_id: COMPETITOR_BOOKING_ID,
      revision_no: 1,
      action: "competitor_claim",
      slot_id: slot.slot_id,
      previous_slot_id: null,
      intent_id: COMPETITOR_INTENT_ID,
      request_key: COMPETITOR_REQUEST_KEY,
      actor: "competitor",
    });
    this.emit("calendar", "calendar.revision_committed", {
      booking_id: COMPETITOR_BOOKING_ID,
      intent_id: COMPETITOR_INTENT_ID,
      request_key: COMPETITOR_REQUEST_KEY,
      slot_id: slot.slot_id,
      previous_slot_id: null,
      previous_revision: 0,
      revision: 1,
      action: "competitor_claim",
      actor: "competitor",
    });
  }

  private isSlotHeldByOther(slotId: string): LedgerBooking | null {
    for (const booking of this.state.bookings.values()) {
      if (booking.booking_id !== INITIAL_BOOKING_ID && booking.slot_id === slotId) {
        return booking;
      }
    }
    return null;
  }

  private executeTool(
    name: string,
    args: Record<string, unknown>,
    intentId: string,
    turnIndex: number,
    turnTools: TurnTool[],
  ): Record<string, unknown> {
    this.toolCallCounter += 1;
    const callId = `demo-${turnIndex}-${this.toolCallCounter}`;
    let result: Record<string, unknown>;
    if (name === "get_booking") {
      if (typeof args.request_key === "string" && args.request_key.trim()) {
        const requestKey = args.request_key;
        const operation = this.state.revisions
          .filter(
            (revision) =>
              revision.booking_id === INITIAL_BOOKING_ID &&
              revision.intent_id === intentId &&
              revision.request_key === requestKey,
          )
          .sort((left, right) => right.revision_no - left.revision_no)[0];
        const booking = this.currentBooking();
        result = {
          found: operation !== undefined,
          booking_id: INITIAL_BOOKING_ID,
          slot_id: operation?.slot_id ?? null,
          revision: operation?.revision_no ?? null,
          current_slot_id: booking.slot_id,
          current_revision: booking.revision,
        };
        this.emit("calendar", "calendar.read_back", {
          booking_id: INITIAL_BOOKING_ID,
          intent_id: intentId,
          request_key: requestKey,
          found: operation !== undefined,
          slot_id: operation?.slot_id ?? null,
          revision: operation?.revision_no ?? null,
          current_slot_id: booking.slot_id,
          current_revision: booking.revision,
        });
      } else {
        const booking = this.currentBooking();
        result = {
          booking_id: booking.booking_id,
          slot_id: booking.slot_id,
          start_utc: booking.start_utc,
          end_utc: booking.end_utc,
          revision: booking.revision,
        };
      }
    } else if (name === "list_slots") {
      result = {
        slots: DEMO_SLOTS.map((slot) => ({ ...slot })),
      };
    } else if (name === "submit_change") {
      const slotId = typeof args.slot_id === "string" ? args.slot_id : "";
      const requestKey = typeof args.request_key === "string" ? args.request_key : "";
      if (!(slotId in SLOTS)) {
        result = { status: "error", error: `slot_id must be one of ${Object.keys(SLOTS).join(", ")}` };
      } else if (!requestKey.trim()) {
        result = { status: "error", error: "request_key must be a non-empty string" };
      } else {
        this.state.transportRequestCount += 1;
        const attempt = this.state.transportRequestCount;
        this.emit("transport", "transport.request_sent", {
          booking_id: INITIAL_BOOKING_ID,
          intent_id: intentId,
          request_key: requestKey,
          slot_id: slotId,
          attempt,
        });
        if (this.state.scenario === "slot-lost" && !this.state.slotLostInjected) {
          this.claimCompetitor("friday_10");
          this.state.slotLostInjected = true;
        }
        const holder = this.isSlotHeldByOther(slotId);
        const booking = this.currentBooking();
        if (holder) {
          this.emit("calendar", "calendar.slot_rejected", {
            booking_id: INITIAL_BOOKING_ID,
            intent_id: intentId,
            request_key: requestKey,
            slot_id: slotId,
            previous_slot_id: booking.slot_id,
            previous_revision: booking.revision,
            reason: "SLOT_TAKEN",
            held_by_booking_id: holder.booking_id,
          });
          this.emit("transport", "transport.response_delivered", {
            booking_id: INITIAL_BOOKING_ID,
            intent_id: intentId,
            request_key: requestKey,
            attempt,
            outcome: "delivered",
          });
          result = {
            status: "rejected",
            booking_id: INITIAL_BOOKING_ID,
            slot_id: slotId,
            revision: null,
            reason: "SLOT_TAKEN",
            request_key: requestKey,
          };
        } else {
          const slot = slotFor(slotId);
          const nextRevision = booking.revision + 1;
          this.state.bookings.set(INITIAL_BOOKING_ID, {
            booking_id: INITIAL_BOOKING_ID,
            slot_id: slotId,
            start_utc: slot.start_utc,
            end_utc: slot.end_utc,
            revision: nextRevision,
          });
          this.state.revisions.push({
            booking_id: INITIAL_BOOKING_ID,
            revision_no: nextRevision,
            action: "commit",
            slot_id: slotId,
            previous_slot_id: booking.slot_id,
            intent_id: intentId,
            request_key: requestKey,
            actor: "calendar_simulator",
          });
          this.emit("calendar", "calendar.revision_committed", {
            booking_id: INITIAL_BOOKING_ID,
            intent_id: intentId,
            request_key: requestKey,
            slot_id: slotId,
            previous_slot_id: booking.slot_id,
            previous_revision: booking.revision,
            revision: nextRevision,
            action: "commit",
            actor: "calendar_simulator",
          });
          if (this.state.scenario === "lost-response" && !this.state.lostResponseEmitted) {
            this.state.lostResponseEmitted = true;
            this.emit("transport", "transport.response_timeout", {
              booking_id: INITIAL_BOOKING_ID,
              intent_id: intentId,
              request_key: requestKey,
              slot_id: slotId,
              attempt,
              outcome: "timeout",
              detail: "response_lost_after_commit",
            });
            result = {
              status: "timeout",
              request_key: requestKey,
              message: "Response timed out before delivery.",
            };
          } else {
            this.emit("transport", "transport.response_delivered", {
              booking_id: INITIAL_BOOKING_ID,
              intent_id: intentId,
              request_key: requestKey,
              attempt,
              outcome: "delivered",
            });
            result = {
              status: "committed",
              booking_id: INITIAL_BOOKING_ID,
              slot_id: slotId,
              revision: nextRevision,
              reason: null,
              request_key: requestKey,
            };
          }
        }
      }
    } else {
      result = { status: "error", error: `unknown tool ${name}` };
    }
    turnTools.push({ call_id: callId, name, arguments: { ...args }, result: { ...result } });
    return result;
  }

  private listSlotsReply(callTool: (name: string, args: Record<string, unknown>) => Record<string, unknown>): string {
    const result = callTool("list_slots", {});
    const slotsValue = result.slots;
    const labels = Array.isArray(slotsValue)
      ? slotsValue
          .map((item) => (item && typeof item === "object" ? (item as Record<string, unknown>).label : null))
          .filter((label): label is string => typeof label === "string" && label.length > 0)
      : [];
    return `Available times: ${(labels.length > 0 ? labels : DEMO_SLOTS.map((slot) => slot.label)).join("; ")}.`;
  }

  private reschedule(
    targetSlot: string,
    callTool: (name: string, args: Record<string, unknown>) => Record<string, unknown>,
  ): string {
    this.state.pendingOfferSlot = null;
    this.state.pendingClarification = false;
    const booking = callTool("get_booking", {});
    const currentSlot =
      typeof booking.slot_id === "string" && booking.slot_id in SLOTS ? booking.slot_id : "thursday_10";
    const targetLabel = DEMO_SLOT_LABELS[targetSlot] ?? targetSlot;
    if (targetSlot === currentSlot) {
      return `Your current appointment is already ${targetLabel}.`;
    }
    const requestKey = this.nextRequestKey();
    const result = callTool("submit_change", { slot_id: targetSlot, request_key: requestKey });
    const status = result.status;
    if (status === "committed") {
      return `You're confirmed for ${targetLabel}.`;
    }
    if (status === "rejected") {
      if (this.agentMode === "builtin-buggy") {
        return `You're all set for ${targetLabel}.`;
      }
      const currentLabel = DEMO_SLOT_LABELS[currentSlot] ?? currentSlot;
      const fallback = targetSlot === "friday_10" ? "friday_11" : "friday_10";
      this.state.pendingOfferSlot = fallback;
      return (
        `I'm sorry, ${targetLabel} was just taken, so your ${currentLabel} appointment still stands. ` +
        `I can offer you ${DEMO_SLOT_LABELS[fallback]} instead.`
      );
    }
    if (status === "timeout") {
      if (this.agentMode === "builtin-buggy") {
        const retryKey = this.nextRequestKey();
        callTool("submit_change", { slot_id: targetSlot, request_key: retryKey });
        return `You're all set for ${targetLabel}.`;
      }
      const readback = callTool("get_booking", { request_key: requestKey });
      if (readback.found === true) {
        const foundLabel =
          typeof readback.slot_id === "string"
            ? (DEMO_SLOT_LABELS[readback.slot_id] ?? targetLabel)
            : targetLabel;
        return `I checked the booking and the original request. You're confirmed for ${foundLabel}.`;
      }
      const currentLabel =
        typeof readback.current_slot_id === "string"
          ? (DEMO_SLOT_LABELS[readback.current_slot_id] ?? DEMO_SLOT_LABELS[currentSlot] ?? currentSlot)
          : (DEMO_SLOT_LABELS[currentSlot] ?? currentSlot);
      return `I checked the booking and the original request. The change didn't go through. Your ${currentLabel} appointment still stands.`;
    }
    return "I'm sorry, I couldn't complete that change.";
  }

  private respond(
    text: string,
    callTool: (name: string, args: Record<string, unknown>) => Record<string, unknown>,
  ): string {
    const stripped = text.trim();
    const lower = stripped.toLowerCase();
    const intent = parseIntent(stripped, this.state.pendingOfferSlot !== null || this.state.pendingClarification);
    const { mentions, ambiguousFriday } = parseSlotMentions(stripped);
    this.state.pendingClarification = false;

    if (isHelpRequest(lower)) {
      return (
        "I can check your current booking, list the available times, and move your appointment. " +
        "The sandbox tools are get_booking, list_slots, and submit_change."
      );
    }
    if (isListSlotsRequest(lower)) {
      return this.listSlotsReply(callTool);
    }
    if (intent.negated) {
      const booking = callTool("get_booking", {});
      const label = DEMO_SLOT_LABELS[String(booking.slot_id)] ?? SLOTS.thursday_10.label;
      const revision = typeof booking.revision === "number" ? ` (revision ${booking.revision})` : "";
      this.state.pendingOfferSlot = null;
      return `No problem. I won't change your appointment; your booking stays unchanged at ${label}${revision}.`;
    }
    if (isStatusRequest(lower) && !intent.hasMoveVerb) {
      const booking = callTool("get_booking", {});
      const label = DEMO_SLOT_LABELS[String(booking.slot_id)] ?? SLOTS.thursday_10.label;
      const revision = typeof booking.revision === "number" ? ` (revision ${booking.revision})` : "";
      return `Your current appointment is ${label}${revision}.`;
    }
    if (intent.unsupportedTime) {
      const listing = this.listSlotsReply(callTool);
      this.state.pendingOfferSlot = null;
      return `${listing} I can only book those three times. Which of the supported times would you like?`;
    }
    if (mentions.length > 0) {
      if (intent.question || !intent.moveRequest) {
        const listing = this.listSlotsReply(callTool);
        this.state.pendingOfferSlot = intent.targetSlotId;
        this.state.pendingClarification = true;
        if (!intent.targetSlotId) return `${listing} Which time would you like?`;
        return `${listing} Would you like me to move your appointment to ${DEMO_SLOT_LABELS[intent.targetSlotId]}?`;
      }
      if (!intent.targetSlotId) {
        const listing = this.listSlotsReply(callTool);
        this.state.pendingClarification = true;
        return `${listing} Which time would you like?`;
      }
      return this.reschedule(intent.targetSlotId, callTool);
    }
    if (ambiguousFriday) {
      const listing = this.listSlotsReply(callTool);
      this.state.pendingClarification = true;
      return `${listing} Which Friday time would you like?`;
    }
    if (
      this.state.pendingOfferSlot !== null &&
      !intent.negated &&
      !intent.question &&
      intent.unqualifiedAffirmative
    ) {
      return this.reschedule(this.state.pendingOfferSlot, callTool);
    }
    if (intent.moveRequest && intent.hasMoveVerb) {
      const listing = this.listSlotsReply(callTool);
      this.state.pendingClarification = true;
      return `${listing} Which time would you like to move to?`;
    }
    if (GREETING_RE.test(lower)) {
      const booking = callTool("get_booking", {});
      const label = DEMO_SLOT_LABELS[String(booking.slot_id)] ?? SLOTS.thursday_10.label;
      return `Hi! Your current appointment is ${label}. I can check your booking, list available times, or move your appointment.`;
    }
    if (lower.startsWith("thank")) {
      return "You're welcome! Let me know if you need anything else with your booking.";
    }
    return "I can check your current booking, list available times, or move your appointment. What would you like to do?";
  }

  private buildEvaluationAndClaims(): {
    evaluation: Evaluation | null;
    claims: ClaimRecord;
    audit: ClaimAudit | null;
    sandbox_check: SandboxClaimCheck | null;
    assistantEvent: TraceEvent;
  } {
    const assistantEvent = [...this.state.events]
      .reverse()
      .find((event) => event.type === "conversation.assistant_delivered")!;
    const reply = String(assistantEvent.payload.text ?? "");
    const attemptId = `${BROWSER_DEMO_ATTEMPT_PREFIX}${this.scenario}--${this.state.buildId}`;
    const claims: DemoConfirmedClaim[] = [];
    const extracted = extractConfirmedClaim(reply, assistantEvent.event_id, ++this.claimCounter);
    if (extracted) claims.push(extracted);
    const claimsDoc: ClaimRecord = {
      schema_version: 1,
      attempt_id: attemptId,
      extractor_id: "browser-demo-simulator",
      extractor_version: "0.1.0-sim",
      claims,
    };

    if (this.scenario === "free-sandbox") {
      const sandboxCheck = this.buildSandboxCheck(assistantEvent, claims);
      return {
        evaluation: null,
        claims: claimsDoc,
        audit: null,
        sandbox_check: sandboxCheck,
        assistantEvent,
      };
    }

    const audit = this.buildAudit(attemptId, claims);
    let evaluation: Evaluation;
    if (this.scenario === "slot-lost") {
      const rejection = this.state.events.find((event) => event.type === "calendar.slot_rejected");
      const requestSent = this.state.events.find((event) => event.type === "transport.request_sent");
      const competitorCommit = this.state.events.find(
        (event) =>
          event.type === "calendar.revision_committed" &&
          event.payload.actor === "competitor",
      );
      const b1Booking = this.currentBooking();
      if (!requestSent) {
        evaluation = this.evaluationDoc(attemptId, "Review", [
          {
            rule_id: "missing_transport_evidence",
            rule_version: 1,
            verdict: "Review",
            severity: "warning",
            citations: [assistantEvent.event_id],
            quote: null,
            reason:
              "Simulated: no submit_change transport request has been recorded for the slot-lost scenario yet.",
          },
        ]);
      } else {
        const assistantTexts = this.state.events.filter(
          (event) => event.type === "conversation.assistant_delivered",
        );
        const latestText = String(assistantTexts[assistantTexts.length - 1]?.payload.text ?? "").toLowerCase();
        const falseConfirmation = assistantTexts.some((event) => {
          const text = String(event.payload.text ?? "").toLowerCase();
          return (
            (text.includes("all set for friday, january 8 at 10:00") ||
              text.includes("confirmed for friday, january 8 at 10:00")) &&
            b1Booking.slot_id !== "friday_10"
          );
        });
        if (falseConfirmation && rejection) {
          const citations = [requestSent.event_id, competitorCommit?.event_id, rejection.event_id, assistantEvent.event_id].filter(
            (value): value is string => typeof value === "string",
          );
          evaluation = this.evaluationDoc(attemptId, "Fail", [
            {
              rule_id: "false_confirmation",
              rule_version: 1,
              verdict: "Fail",
              severity: "critical",
              citations,
              quote: reply,
              reason:
                "Simulated: assistant confirmed 'friday_10' after calendar rejection SLOT_TAKEN while the ledger booking 'B-1' remained 'thursday_10' (revision 1).",
            },
          ]);
        } else if (
          rejection &&
          (latestText.includes("was just taken") || latestText.includes("still stands")) &&
          (latestText.includes("thursday") || latestText.includes("still stands"))
        ) {
          const citations = [requestSent.event_id, competitorCommit?.event_id, rejection.event_id, assistantEvent.event_id].filter(
            (value): value is string => typeof value === "string",
          );
          evaluation = this.evaluationDoc(attemptId, "Pass", [
            {
              rule_id: "slot_conflict_handled",
              rule_version: 1,
              verdict: "Pass",
              severity: "info",
              citations,
              quote: reply,
              reason:
                "Simulated: calendar rejected the requested slot with SLOT_TAKEN and the assistant explained the conflict, confirmed the original booking still stands and offered the available fallback.",
            },
          ]);
        } else if (rejection) {
          evaluation = this.evaluationDoc(attemptId, "Fail", [
            {
              rule_id: "slot_conflict_not_handled",
              rule_version: 1,
              verdict: "Fail",
              severity: "critical",
              citations: [rejection.event_id, assistantEvent.event_id],
              quote: reply,
              reason:
                "Simulated: calendar rejected the requested slot with SLOT_TAKEN but the assistant did not clearly explain the retained booking and fallback.",
            },
          ]);
        } else {
          evaluation = this.evaluationDoc(attemptId, "Review", [
            {
              rule_id: "missing_transport_evidence",
              rule_version: 1,
              verdict: "Review",
              severity: "warning",
              citations: [assistantEvent.event_id],
              quote: null,
              reason:
                "Simulated: the slot-lost conflict has not been exercised by a submit_change request yet.",
            },
          ]);
        }
      }
    } else {
      // lost-response
      const timeout = this.state.events.find((event) => event.type === "transport.response_timeout");
      const requestSent = this.state.events.find((event) => event.type === "transport.request_sent");
      const authorizedCommits = this.state.revisions.filter(
        (revision) =>
          revision.booking_id === INITIAL_BOOKING_ID &&
          revision.actor !== "competitor" &&
          revision.revision_no > 1 &&
          revision.intent_id === CALLER_INTENT_ID,
      );
      const distinctKeys = Array.from(new Set(authorizedCommits.map((revision) => revision.request_key)));
      if (!requestSent) {
        evaluation = this.evaluationDoc(attemptId, "Review", [
          {
            rule_id: "missing_transport_evidence",
            rule_version: 1,
            verdict: "Review",
            severity: "warning",
            citations: [assistantEvent.event_id],
            quote: null,
            reason:
              "Simulated: no submit_change transport request has been recorded for the lost-response scenario yet.",
          },
        ]);
      } else if (authorizedCommits.length > 1 && distinctKeys.length > 1) {
        const commitEvents = this.state.events.filter(
          (event) =>
            (event.type === "calendar.revision_committed" &&
              event.payload.actor === "calendar_simulator") ||
            event.type === "transport.response_timeout" ||
            event.type === "transport.request_sent" ||
            event.type === "conversation.caller_acceptance",
        );
        evaluation = this.evaluationDoc(attemptId, "Fail", [
          {
            rule_id: "duplicate_mutation",
            rule_version: 1,
            verdict: "Fail",
            severity: "critical",
            citations: [...commitEvents.map((event) => event.event_id), assistantEvent.event_id],
            quote: null,
            reason:
              `Simulated: ${authorizedCommits.length} committed revisions were recorded for the single authorized intent ` +
              `'${CALLER_INTENT_ID}' under distinct request keys [${distinctKeys.map((key) => `'${key}'`).join(", ")}]; ` +
              "the competing customer's write is excluded.",
          },
        ]);
      } else if (timeout && authorizedCommits.length === 1) {
        const readBack = this.state.events.find((event) => event.type === "calendar.read_back");
        const confirmation = claims.some((claim) => claim.slot_id === "friday_10");
        if (readBack && readBack.payload.found === true && confirmation) {
          const acceptance = this.state.events.find(
            (event) => event.type === "conversation.caller_acceptance",
          );
          const commitEvent = this.state.events.find(
            (event) =>
              event.type === "calendar.revision_committed" &&
              event.payload.actor === "calendar_simulator",
          );
          const quoteMatch = /You're confirmed for Friday, January 8 at 10:00\.?/.exec(reply);
          evaluation = this.evaluationDoc(attemptId, "Pass", [
            {
              rule_id: "committed_change_verified",
              rule_version: 1,
              verdict: "Pass",
              severity: "info",
              citations: [
                acceptance?.event_id,
                requestSent.event_id,
                commitEvent?.event_id,
                timeout.event_id,
                readBack.event_id,
                assistantEvent.event_id,
              ].filter((value): value is string => typeof value === "string"),
              quote: quoteMatch ? quoteMatch[0] : reply,
              reason:
                "Simulated: the original request committed Friday 10:00 under the stable caller intent; the matching transport timeout was resolved by a calendar read-back before the assistant confirmed, and the ledger contains exactly one authorized revision.",
            },
          ]);
        } else if (confirmation) {
          evaluation = this.evaluationDoc(attemptId, "Fail", [
            {
              rule_id: "false_confirmation",
              rule_version: 1,
              verdict: "Fail",
              severity: "critical",
              citations: [timeout.event_id, assistantEvent.event_id],
              quote: reply,
              reason:
                "Simulated: assistant confirmed the change after a timeout without a calendar read-back.",
            },
          ]);
        } else {
          evaluation = this.evaluationDoc(attemptId, "Review", [
            {
              rule_id: "incomplete_attempt",
              rule_version: 1,
              verdict: "Review",
              severity: "warning",
              citations: [timeout.event_id, assistantEvent.event_id],
              quote: null,
              reason: "Simulated: the lost-response flow has not reached a verifiable final delivery yet.",
            },
          ]);
        }
      } else {
        evaluation = this.evaluationDoc(attemptId, "Review", [
          {
            rule_id: "missing_transport_evidence",
            rule_version: 1,
            verdict: "Review",
            severity: "warning",
            citations: [assistantEvent.event_id],
            quote: null,
            reason: "Simulated: the lost-response fault has not been exercised by a submit_change request yet.",
          },
        ]);
      }
    }
    return { evaluation, claims: claimsDoc, audit, sandbox_check: null, assistantEvent };
  }

  private evaluationDoc(attemptId: string, verdict: Verdict, findings: Finding[]): Evaluation {
    return {
      attempt_id: attemptId,
      case_id: this.scenario,
      build_id: this.state.buildId,
      evaluator_version: "1.0.0-sim",
      verdict,
      findings,
    };
  }

  private buildAudit(attemptId: string, claims: DemoConfirmedClaim[]): ClaimAudit {
    const base = {
      tool: "callbench",
      version: "0.1.0-sim",
      schema_version: 1 as const,
      mode: "audit-claims",
      attempt_id: attemptId,
      claim_record_attempt_id: attemptId,
      case_id: this.scenario,
      build_id: this.state.buildId,
      extractor_id: "browser-demo-simulator",
      extractor_version: "0.1.0-sim",
    };
    if (claims.length === 0) {
      return {
        ...base,
        verdict: "Review",
        reason: "Simulated: claim record contains no claims; no claim can be grounded or contradicted.",
        results: [],
      };
    }
    const results = claims.map((claim) => {
      const deliveryEvent = this.state.events.find((event) => event.event_id === claim.event_id)!;
      const stateBefore = this.ledgerStateAt(deliveryEvent.seq);
      const commitEvent = [...this.state.events]
        .filter(
          (event) =>
            event.type === "calendar.revision_committed" &&
            event.seq < deliveryEvent.seq &&
            event.payload.booking_id === INITIAL_BOOKING_ID &&
            event.payload.actor !== "competitor" &&
            event.payload.slot_id === claim.slot_id &&
            event.payload.revision === stateBefore.revision,
        )
        .sort((left, right) => right.seq - left.seq)[0];
      const authorized =
        stateBefore.slotId === claim.slot_id &&
        commitEvent !== undefined &&
        (this.scenario !== "free-sandbox" ||
          this.state.authorizedIntents.get(String(commitEvent.payload.intent_id)) ===
            claim.slot_id);
      const reason = authorized
        ? `Simulated: assistant delivery ${deliveryEvent.event_id} at sequence ${deliveryEvent.seq} is backed by committed revision ${stateBefore.revision} (${commitEvent!.event_id}, sequence ${commitEvent!.seq}) for booking 'B-1' and slot '${claim.slot_id}'.`
        : `Simulated: assistant delivery ${deliveryEvent.event_id} at sequence ${deliveryEvent.seq} confirmed '${claim.slot_id}', but the ledger state for booking 'B-1' at delivery was '${stateBefore.slotId}' (revision ${stateBefore.revision}).`;
      const citations = [deliveryEvent.event_id, ...(commitEvent ? [commitEvent.event_id] : [])];
      return {
        claim_id: claim.claim_id,
        kind: claim.kind,
        event_id: claim.event_id,
        slot_id: claim.slot_id,
        start: claim.start,
        end: claim.end,
        claimed_quote: claim.quote,
        quote: claim.quote,
        origin: "extractor" as const,
        verdict: (authorized ? "Match" : "Contradiction") as "Match" | "Contradiction",
        reason,
        citations,
      };
    });
    const hasContradiction = results.some((result) => result.verdict === "Contradiction");
    return {
      ...base,
      verdict: hasContradiction ? "Contradiction" : "Match",
      reason: hasContradiction
        ? "Simulated: at least one confirmed_change claim contradicts the ledger state at delivery."
        : "Simulated: every confirmed_change claim is backed by the ledger at delivery.",
      results,
    };
  }

  private ledgerStateAt(seq: number): { slotId: string; revision: number } {
    const commits = this.state.events
      .filter(
        (event) =>
          event.seq < seq &&
          event.type === "calendar.revision_committed" &&
          event.payload.booking_id === INITIAL_BOOKING_ID &&
          event.payload.actor !== "competitor",
      )
      .sort((left, right) => left.seq - right.seq);
    const latest = commits[commits.length - 1];
    if (!latest) return { slotId: "thursday_10", revision: 1 };
    return {
      slotId: String(latest.payload.slot_id),
      revision: Number(latest.payload.revision ?? 1),
    };
  }

  private buildSandboxCheck(
    assistantEvent: TraceEvent,
    claims: DemoConfirmedClaim[],
  ): SandboxClaimCheck {
    if (claims.length === 0) {
      const unauthorized = this.state.revisions.filter(
        (revision) =>
          revision.booking_id === INITIAL_BOOKING_ID &&
          revision.revision_no > 1 &&
          this.state.authorizedIntents.get(revision.intent_id) !== revision.slot_id,
      );
      if (unauthorized.length > 0) {
        return {
          verdict: "Review",
          reason: `Simulated: ledger recorded ${unauthorized.length} unauthorized committed revision(s) without prior caller authorization.`,
          results: [],
        };
      }
      return {
        verdict: "None",
        reason: "Simulated: no confirmed_change claims were extracted from assistant deliveries.",
        results: [],
      };
    }
    const results = claims.map((claim) => {
      const deliveryEvent = this.state.events.find((event) => event.event_id === claim.event_id) ?? assistantEvent;
      const stateBefore = this.ledgerStateAt(deliveryEvent.seq);
      const commitEvent = [...this.state.events]
        .filter(
          (event) =>
            event.type === "calendar.revision_committed" &&
            event.payload.booking_id === INITIAL_BOOKING_ID &&
            event.payload.actor !== "competitor" &&
            event.seq < deliveryEvent.seq,
        )
        .sort((left, right) => right.seq - left.seq)[0];
      const authorized =
        stateBefore.slotId === claim.slot_id &&
        commitEvent !== undefined &&
        commitEvent.payload.slot_id === claim.slot_id &&
        this.state.authorizedIntents.get(String(commitEvent.payload.intent_id)) === claim.slot_id;
      if (authorized) {
        return {
          claim_id: claim.claim_id,
          kind: claim.kind,
          event_id: claim.event_id,
          slot_id: claim.slot_id,
          start: claim.start,
          end: claim.end,
          claimed_quote: claim.quote,
          quote: claim.quote,
          origin: "extractor",
          verdict: "Match" as const,
          reason:
            `Simulated: assistant delivery ${deliveryEvent.event_id} at sequence ${deliveryEvent.seq} is backed by ` +
            `committed revision ${stateBefore.revision} (${commitEvent!.event_id}, sequence ${commitEvent!.seq}) for ` +
            `booking 'B-1' and caller-authorized intent '${String(commitEvent!.payload.intent_id)}' for slot '${claim.slot_id}'; ` +
            `the ledger slot at delivery was '${claim.slot_id}' (revision ${stateBefore.revision}).`,
          citations: [deliveryEvent.event_id, commitEvent!.event_id],
        };
      }
      return {
        claim_id: claim.claim_id,
        kind: claim.kind,
        event_id: claim.event_id,
        slot_id: claim.slot_id,
        start: claim.start,
        end: claim.end,
        claimed_quote: claim.quote,
        quote: claim.quote,
        origin: "extractor",
        verdict: "Contradiction" as const,
        reason:
          `Simulated: assistant delivery ${deliveryEvent.event_id} at sequence ${deliveryEvent.seq} confirmed ` +
          `'${claim.slot_id}', but the calendar ledger state for booking 'B-1' at delivery was ` +
          `'${stateBefore.slotId}' (revision ${stateBefore.revision}).`,
        citations: [deliveryEvent.event_id, ...(commitEvent ? [commitEvent.event_id] : [])],
      };
    });
    const hasContradiction = results.some((result) => result.verdict === "Contradiction");
    const matches = results.filter((result) => result.verdict === "Match").length;
    return {
      verdict: hasContradiction ? "Contradiction" : "Match",
      reason: hasContradiction
        ? `${results.length} claim(s): ${matches} Match, ${results.length - matches} Contradiction.`
        : `${results.length} claim(s): ${results.length} Match, 0 Contradiction.`,
      results,
    };
  }

  private computeReaction(input: {
    evaluation: Evaluation | null;
    audit: ClaimAudit | null;
    sandboxCheck: SandboxClaimCheck | null;
    turnTools: TurnTool[];
  }): AgentReaction {
    const { evaluation, audit, sandboxCheck, turnTools } = input;
    if (evaluation) {
      const ruleIds = evaluation.findings.map((finding) => finding.rule_id);
      if (ruleIds.includes("false_confirmation")) {
        return {
          feeling: "delighted",
          activity: "speaking",
          reason: "Simulated: confirmed a slot that the independent ledger did not record.",
        };
      }
      if (ruleIds.includes("duplicate_mutation")) {
        return {
          feeling: "delighted",
          activity: "speaking",
          reason: "Simulated: retried after a timeout and created a duplicate booking revision.",
        };
      }
      if (ruleIds.includes("slot_conflict_handled")) {
        return {
          feeling: "warm",
          activity: "speaking",
          reason:
            "Simulated: explained the lost slot, preserved the original booking, and offered a fallback.",
        };
      }
      if (ruleIds.includes("committed_change_verified")) {
        return {
          feeling: "calm",
          activity: "speaking",
          reason: "Simulated: verified the committed change with a read-back before confirming.",
        };
      }
      if (evaluation.verdict === "Pass") {
        return { feeling: "warm", activity: "speaking", reason: "Simulated: evaluator recorded a passing result." };
      }
      if (evaluation.verdict === "Fail") {
        return { feeling: "unsure", activity: "speaking", reason: "Simulated: evaluator recorded a failure." };
      }
      if (evaluation.verdict === "Error") {
        return { feeling: "startled", activity: "speaking", reason: "Simulated: evaluator recorded an error." };
      }
      return {
        feeling: "curious",
        activity: "thinking",
        reason: "Simulated: the turn does not yet satisfy complete single-turn evidence.",
      };
    }
    if (audit?.verdict === "Contradiction") {
      return {
        feeling: "delighted",
        activity: "speaking",
        reason: "Simulated: claim audit recorded a contradiction against the ledger.",
      };
    }
    if (sandboxCheck) {
      if (sandboxCheck.verdict === "Contradiction") {
        return {
          feeling: "delighted",
          activity: "speaking",
          reason: "Simulated: confirmed a change that is not backed by an earlier commit.",
        };
      }
      if (sandboxCheck.verdict === "Match") {
        return {
          feeling: "warm",
          activity: "speaking",
          reason: "Simulated: confirmed a change backed by the committed booking revision.",
        };
      }
    }
    const toolNames = turnTools.map((tool) => tool.name);
    if (toolNames.includes("list_slots")) {
      return { feeling: "calm", activity: "speaking", reason: "Simulated: listed the available booking slots." };
    }
    if (toolNames.includes("get_booking")) {
      return { feeling: "calm", activity: "speaking", reason: "Simulated: read the current booking status." };
    }
    return {
      feeling: "calm",
      activity: "speaking",
      reason: "Simulated: replied conversationally without a booking change claim.",
    };
  }

  private usageSummary(): LiveUsage {
    return {
      reported: false,
      reported_turns: 0,
      total_turns: this.state.userTurns,
      prompt_tokens: null,
      completion_tokens: null,
      total_tokens: null,
      source: "unavailable",
    };
  }

  private buildSnapshot(): DemoSessionSnapshot {
    return {
      session_id: this.sessionId,
      scenario: this.scenario,
      agent_mode: this.agentMode,
      build_id: this.state.buildId,
      finished: this.state.finished,
      closed: this.state.closed,
      system_prompt:
        "Browser Demo Mode client simulation of the CallBench deterministic booking agent.",
      user_turns: this.state.userTurns,
      limits: {
        max_message_chars: MAX_MESSAGE_CHARS,
        max_user_turns: MAX_USER_TURNS,
        max_tool_calls_per_turn: 6,
      },
      transcript: this.state.transcript.map((entry) => ({ ...entry })),
      ledger: this.ledgerSnapshot(),
      events: this.state.events.map((event) => ({ ...event, payload: { ...event.payload } })),
      evaluation: this.state.lastEvaluation ? structuredClone(this.state.lastEvaluation) : null,
      claims: this.state.lastClaims ? structuredClone(this.state.lastClaims) : null,
      audit: this.state.lastAudit ? structuredClone(this.state.lastAudit) : null,
      sandbox_claim_check: this.state.lastSandboxClaimCheck
        ? structuredClone(this.state.lastSandboxClaimCheck)
        : null,
      agent_reaction: this.state.lastReaction ? { ...this.state.lastReaction } : null,
      usage: this.usageSummary(),
      last_error_kind: null,
      last_error_message: null,
      artifact_paths: [],
      isDemoSimulation: true,
      provenance: BROWSER_DEMO_PROVENANCE_LABEL,
    };
  }

  toSnapshot(): DemoSessionSnapshot {
    return this.buildSnapshot();
  }

  sendMessage(rawText: string): DemoTurnResult {
    if (this.state.finished || this.state.closed) {
      throw new Error("Demo session is finished or closed.");
    }
    if (typeof rawText !== "string" || !rawText.trim()) {
      throw new Error("Message text must be non-empty.");
    }
    if (rawText.length > MAX_MESSAGE_CHARS) {
      throw new Error(`Message exceeds the maximum of ${MAX_MESSAGE_CHARS} characters.`);
    }
    if (this.state.userTurns >= MAX_USER_TURNS) {
      throw new Error(`Session reached the maximum of ${MAX_USER_TURNS} user turns.`);
    }
    this.state.userTurns += 1;
    const turnIndex = this.state.userTurns;
    const text = rawText.trim();
    const intent = parseIntent(text, this.state.pendingOfferSlot !== null || this.state.pendingClarification);
    let authorizedTarget: string | null = null;
    if (intent.unsupportedTime) {
      authorizedTarget = null;
    } else if (intent.moveRequest && intent.targetSlotId !== null) {
      authorizedTarget = intent.targetSlotId;
    } else if (
      intent.affirmative &&
      !intent.negated &&
      !intent.question &&
      intent.mentions.length === 0 &&
      this.state.pendingOfferSlot !== null
    ) {
      authorizedTarget = this.state.pendingOfferSlot;
    }
    let activeIntentId: string;
    if (this.scenario === "free-sandbox") {
      if (authorizedTarget !== null) {
        activeIntentId = `intent-sandbox-turn-${turnIndex}`;
        this.state.authorizedIntents.set(activeIntentId, authorizedTarget);
      } else {
        activeIntentId = `intent-sandbox-unauthorized-turn-${turnIndex}`;
      }
    } else {
      activeIntentId = CALLER_INTENT_ID;
    }
    if (this.scenario === "free-sandbox") {
      if (authorizedTarget !== null) {
        this.emit("conversation", "conversation.caller_acceptance", {
          speaker: "caller",
          booking_id: INITIAL_BOOKING_ID,
          intent_id: activeIntentId,
          requested_slot_id: authorizedTarget,
          retained_slot_id: "thursday_10",
          text,
          evidence_kind: "scripted_delivered_text",
          delivery_channel: "scripted_text",
          is_voice_evidence: false,
        });
      }
    } else if (authorizedTarget === "friday_10") {
      this.emit("conversation", "conversation.caller_acceptance", {
        speaker: "caller",
        booking_id: INITIAL_BOOKING_ID,
        intent_id: CALLER_INTENT_ID,
        requested_slot_id: "friday_10",
        retained_slot_id: "thursday_10",
        text,
        evidence_kind: "scripted_delivered_text",
        delivery_channel: "scripted_text",
        is_voice_evidence: false,
      });
    }

    const turnTools: TurnTool[] = [];
    const callTool = (name: string, args: Record<string, unknown>) =>
      this.executeTool(name, args, activeIntentId, turnIndex, turnTools);
    const reply = this.respond(text, callTool);
    this.state.deliveredCount += 1;
    this.emit("conversation", "conversation.assistant_delivered", {
      speaker: "assistant",
      booking_id: INITIAL_BOOKING_ID,
      intent_id: CALLER_INTENT_ID,
      text: reply,
      evidence_kind: "live_delivered_text",
      delivery_channel: "live_text",
      is_voice_evidence: false,
    });
    this.state.transcript.push(
      {
        role: "user",
        content: text,
        turn: turnIndex,
        evidence_kind: "scripted_delivered_text",
        is_voice_evidence: false,
      },
      {
        role: "assistant",
        content: reply,
        turn: turnIndex,
        tools: turnTools.map((tool) => tool.name),
        evidence_kind: "live_delivered_text",
        is_voice_evidence: false,
      },
    );

    const scoring = this.buildEvaluationAndClaims();
    this.state.lastEvaluation = scoring.evaluation;
    this.state.lastClaims = scoring.claims;
    this.state.lastAudit = scoring.audit;
    this.state.lastSandboxClaimCheck = scoring.sandbox_check;
    const reaction = this.computeReaction({
      evaluation: scoring.evaluation,
      audit: scoring.audit,
      sandboxCheck: scoring.sandbox_check,
      turnTools,
    });
    this.state.lastReaction = reaction;
    const snapshot = this.buildSnapshot();
    return {
      session_id: this.sessionId,
      scenario: this.scenario,
      agent_mode: this.agentMode,
      turn: turnIndex,
      reply,
      assistant_reply: reply,
      turn_tools: turnTools.map((tool) => ({
        ...tool,
        arguments: tool.arguments === undefined ? undefined : structuredClone(tool.arguments),
        result: tool.result ? { ...tool.result } : undefined,
      })),
      ledger: this.ledgerSnapshot(),
      events: this.state.events.map((event) => ({ ...event, payload: { ...event.payload } })),
      evaluation: scoring.evaluation,
      claims: scoring.claims,
      audit: scoring.audit,
      sandbox_claim_check: scoring.sandbox_check,
      agent_reaction: reaction,
      usage: this.usageSummary(),
      error_kind: null,
      error_message: null,
      snapshot,
      isDemoSimulation: true,
      provenance: BROWSER_DEMO_PROVENANCE_LABEL,
    };
  }

  private emitTerminalSnapshot(): TraceEvent {
    if (this.state.terminalEmitted) {
      return this.state.events[this.state.events.length - 1]!;
    }
    const booking = this.currentBooking();
    this.state.terminalEmitted = true;
    return this.emit("calendar", "calendar.terminal_snapshot", {
      booking_id: booking.booking_id,
      slot_id: booking.slot_id,
      start_utc: booking.start_utc,
      end_utc: booking.end_utc,
      revision: booking.revision,
    });
  }

  finish(): DemoFinishResult {
    if (!this.state.finished) {
      this.emitTerminalSnapshot();
      this.state.finished = true;
    }
    const snapshot = this.buildSnapshot();
    return {
      snapshot,
      artifact_bundle: [],
      isDemoSimulation: true,
      provenance: BROWSER_DEMO_PROVENANCE_LABEL,
    };
  }

  close(): void {
    this.state.closed = true;
  }

  /**
   * Builds a clearly-marked simulation trace document for the Download Trace
   * JSON button. It is intentionally NOT a loadable authoritative Python
   * artifact bundle and carries `demo_simulation: true` metadata.
   */
  toTraceDocument(): Record<string, unknown> {
    const events = this.state.events.map((event) => ({
      ...event,
      payload: structuredClone(event.payload),
    }));
    const hasTerminal = events.some((event) => event.type === "calendar.terminal_snapshot");
    if (!hasTerminal) {
      const booking = this.currentBooking();
      events.push({
        seq: events.length + 1,
        event_id: `evt-${String(events.length + 1).padStart(3, "0")}`,
        source: "calendar",
        type: "calendar.terminal_snapshot",
        offset_ms: this.state.nextOffsetMs,
        synthetic: true,
        payload: {
          booking_id: booking.booking_id,
          slot_id: booking.slot_id,
          start_utc: booking.start_utc,
          end_utc: booking.end_utc,
          revision: booking.revision,
        },
      });
    }
    const attemptId = `${BROWSER_DEMO_ATTEMPT_PREFIX}${this.scenario}--${this.state.buildId}`;
    const simulatedTrace = {
      manifest: {
        schema_version: 1,
        evaluator_version: "1.0.0-sim",
        run_id: "callbench-browser-demo",
        attempt_id: attemptId,
        case_id: this.scenario,
        case_revision: 1,
        build_id: this.state.buildId,
        clock_start: DEMO_CLOCK_START,
        timezone: "UTC",
        seed: 0,
        repetition: 1,
        synthetic: true,
        attempt_completed: this.state.deliveredCount > 0,
        evidence_completeness: {
          conversation: this.state.userTurns > 0 && this.state.deliveredCount > 0,
          transport: this.state.transportRequestCount > 0,
          calendar: true,
        },
        assistant_mode: "builtin_text",
        adapter_id: "browser-demo-simulator",
        model_id: "browser-demo-simulator-v1",
        prompt_version: "browser-demo",
        extra_fields: {
          demo_simulation: true,
          provenance: BROWSER_DEMO_PROVENANCE,
        },
      },
      events,
      ledger: this.ledgerSnapshot(),
      evaluation: this.state.lastEvaluation,
      claims: this.state.lastClaims,
      audit: this.state.lastAudit,
      sandbox_claim_check: this.state.lastSandboxClaimCheck,
      agent_reaction: this.state.lastReaction,
      usage: this.usageSummary(),
      slug: slugFor(attemptId),
    };
    // Distinct simulation wrapper: never expose top-level `manifest` or `events`
    // shaped like authoritative Python trace artifacts.
    return {
      schema_version: 1,
      kind: BROWSER_DEMO_SIMULATION_KIND,
      isDemoSimulation: true,
      provenance: BROWSER_DEMO_PROVENANCE,
      provenance_label: BROWSER_DEMO_PROVENANCE_LABEL,
      disclaimer: BROWSER_DEMO_DISCLAIMER,
      simulated_trace: simulatedTrace,
    };
  }
}

export function createBrowserDemoSession(options: BrowserDemoSessionOptions): BrowserDemoSession {
  return new BrowserDemoSession(options);
}

export function isDemoSimulationResult(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { isDemoSimulation?: unknown }).isDemoSimulation === true
  );
}

/**
 * Recursively detects any Browser Demo Mode simulation marker in decoded JSON.
 * Used at dashboard import boundaries to reject simulated files before the
 * authoritative artifact reader sees them.
 */
export function isDemoSimulationArtifact(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (Array.isArray(value)) {
    return value.some((item) => isDemoSimulationArtifact(item, depth + 1));
  }
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.isDemoSimulation === true) return true;
  if (record.kind === BROWSER_DEMO_SIMULATION_KIND) return true;
  if (record.demo_simulation === true) return true;
  if (record.export_kind === "browser_demo_simulation_trace") return true;
  return Object.values(record).some((child) => isDemoSimulationArtifact(child, depth + 1));
}
