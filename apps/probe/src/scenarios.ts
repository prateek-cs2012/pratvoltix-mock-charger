import { randomUUID } from "node:crypto";
import { ProbeConnection, describeWait, type ProbeConnectionOptions, type WaitResult } from "./connection.js";
import { describeHandshake, handshakeRefused, probeHandshake } from "./handshake.js";
import type { ProbeTarget, Subprotocol } from "./target.js";

export interface ScenarioSettings {
  /** How long to wait for a reply the CSMS owes us. */
  replyTimeoutMs: number;
  /** How long silence must last before "ignored" counts as ignored. */
  quietWindowMs: number;
  oversizedBytes: number;
}

export interface ScenarioContext {
  target: ProbeTarget;
  settings: ScenarioSettings;
  connectionOptions: ProbeConnectionOptions;
  /** Every connection the scenario opens; the runner closes them and keeps their transcripts. */
  connections: ProbeConnection[];
}

export interface ScenarioOutcome {
  pass: boolean;
  actual: string;
}

export interface Scenario {
  id: string;
  title: string;
  expected: string;
  /** Recoverable scenarios must leave the socket usable: a Heartbeat afterwards still gets a CALLRESULT. */
  recoverable: boolean;
  run(context: ScenarioContext): Promise<ScenarioOutcome>;
}

// OCPP 1.6 spells it "FormationViolation" / "OccurenceConstraintViolation"; 2.0.1 renamed / fixed them.
const FORMAT_CODES = ["FormationViolation", "FormatViolation", "RpcFrameworkError", "ProtocolError"];
const MISSING_FIELD_CODES = [
  "FormationViolation",
  "FormatViolation",
  "OccurenceConstraintViolation",
  "OccurrenceConstraintViolation",
  "ProtocolError",
];
const TYPE_CODES = ["TypeConstraintViolation"];
const MESSAGE_TYPE_CODES = [...FORMAT_CODES, "MessageTypeNotSupported", "NotSupported"];

export function newId(): string {
  return randomUUID();
}

export function call(uniqueId: string, action: string, payload: Record<string, unknown>): string {
  return JSON.stringify([2, uniqueId, action, payload]);
}

export function bootPayload(subprotocol: Subprotocol): Record<string, unknown> {
  return subprotocol === "ocpp1.6"
    ? { chargePointVendor: "Pratvoltix", chargePointModel: "Probe" }
    : { reason: "PowerUp", chargingStation: { vendorName: "Pratvoltix", model: "Probe" } };
}

/** A StatusNotification for connector 1 with one field removed or replaced. */
export function statusNotification(
  subprotocol: Subprotocol,
  change: { omit?: "status" } | { wrongType?: "connector" } = {},
): Record<string, unknown> {
  const omit = "omit" in change;
  const wrongType = "wrongType" in change;
  if (subprotocol === "ocpp1.6") {
    const payload: Record<string, unknown> = {
      connectorId: wrongType ? "one" : 1,
      errorCode: "NoError",
      status: "Available",
    };
    if (omit) {
      delete payload.status;
    }
    return payload;
  }
  const payload: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    connectorStatus: "Available",
    evseId: wrongType ? "one" : 1,
    connectorId: 1,
  };
  if (omit) {
    delete payload.connectorStatus;
  }
  return payload;
}

async function open(context: ScenarioContext): Promise<ProbeConnection> {
  const connection = await ProbeConnection.open(context.target, context.connectionOptions);
  context.connections.push(connection);
  return connection;
}

/** Open and BootNotification. Boot status is reported but not enforced; a rejected boot shows up in later results. */
export async function openBooted(context: ScenarioContext): Promise<ProbeConnection> {
  const connection = await open(context);
  const id = newId();
  connection.send(call(id, "BootNotification", bootPayload(context.target.subprotocol)));
  await connection.response(id, context.settings.replyTimeoutMs);
  return connection;
}

/** Send a Heartbeat and require a CALLRESULT for it. */
export async function heartbeatAnswered(connection: ProbeConnection, timeoutMs: number): Promise<WaitResult> {
  if (!connection.isOpen) {
    return { type: "closed", close: connection.closed ?? { code: 0, reason: "" } };
  }
  const id = newId();
  connection.send(call(id, "Heartbeat", {}));
  return connection.response(id, timeoutMs);
}

function isError(result: WaitResult, codes: readonly string[]): boolean {
  return result.type === "frame" && result.received.frame.kind === "CALLERROR" && codes.includes(result.received.frame.errorCode ?? "");
}

function isAnyError(result: WaitResult): boolean {
  return result.type === "frame" && result.received.frame.kind === "CALLERROR";
}

function isResult(result: WaitResult): boolean {
  return result.type === "frame" && result.received.frame.kind === "CALLRESULT";
}

function oneOf(codes: readonly string[]): string {
  return codes.join(" | ");
}

function handshakeScenario(id: string, title: string, protocols: (target: ProbeTarget) => string[]): Scenario {
  return {
    id,
    title,
    expected: "handshake refused (non-101, or 101 without subprotocol followed by an immediate close)",
    recoverable: false,
    async run(context) {
      const outcome = await probeHandshake(context.target, protocols(context.target), context.settings.quietWindowMs);
      return { pass: handshakeRefused(outcome), actual: describeHandshake(outcome) };
    },
  };
}

/** Send one CALL-shaped frame on a booted socket and judge the reply to its unique id. */
function replyScenario(options: {
  id: string;
  title: string;
  expected: string;
  frame: (context: ScenarioContext, uniqueId: string) => string;
  judge: (result: WaitResult) => boolean;
  /** Malformed frames may legitimately get no reply at all. */
  silenceAllowed?: boolean;
}): Scenario {
  return {
    id: options.id,
    title: options.title,
    expected: options.expected,
    recoverable: true,
    async run(context) {
      const connection = await openBooted(context);
      const uniqueId = newId();
      connection.send(options.frame(context, uniqueId));
      // Malformed frames may come back under a different id (e.g. "-1" in 2.0.1), so accept any reply.
      const result = await (options.silenceAllowed
        ? connection.anyReply(context.settings.quietWindowMs)
        : connection.response(uniqueId, context.settings.replyTimeoutMs));
      const pass = options.judge(result) || (options.silenceAllowed === true && result.type === "timeout");
      return { pass, actual: describeWait(result) };
    },
  };
}

export const SCENARIOS: readonly Scenario[] = [
  handshakeScenario("handshake-missing-subprotocol", "No Sec-WebSocket-Protocol offered", () => []),
  handshakeScenario("handshake-wrong-subprotocol", "Only an unsupported subprotocol offered", () => ["ocpp0.1-bogus"]),
  {
    id: "call-before-boot",
    title: "Heartbeat before any BootNotification on a new connection",
    expected: "CALLERROR (SecurityError in 2.0.1) or connection closed, not a CALLRESULT",
    recoverable: false,
    async run(context) {
      const connection = await open(context);
      const id = newId();
      connection.send(call(id, "Heartbeat", {}));
      const result = await connection.response(id, context.settings.replyTimeoutMs);
      return { pass: isAnyError(result) || result.type === "closed", actual: describeWait(result) };
    },
  },
  replyScenario({
    id: "malformed-json",
    title: "Frame that is not valid JSON",
    expected: `CALLERROR ${oneOf(FORMAT_CODES)}, or no reply; never a CALLRESULT`,
    frame: (_context, uniqueId) => `[2,"${uniqueId}","Heartbeat",{`,
    judge: (result) => isError(result, FORMAT_CODES),
    silenceAllowed: true,
  }),
  replyScenario({
    id: "wrong-message-type-id",
    title: "Message type id 7",
    expected: `CALLERROR ${oneOf(MESSAGE_TYPE_CODES)}, or no reply; never a CALLRESULT`,
    frame: (_context, uniqueId) => JSON.stringify([7, uniqueId, "Heartbeat", {}]),
    judge: (result) => isError(result, MESSAGE_TYPE_CODES),
    silenceAllowed: true,
  }),
  replyScenario({
    id: "unknown-action",
    title: "CALL with an action the protocol does not define",
    expected: "CALLERROR NotImplemented",
    frame: (_context, uniqueId) => call(uniqueId, "ProbeUnknownAction", {}),
    judge: (result) => isError(result, ["NotImplemented"]),
  }),
  replyScenario({
    id: "missing-required-field",
    title: "StatusNotification without its status field",
    expected: `CALLERROR ${oneOf(MISSING_FIELD_CODES)}`,
    frame: (context, uniqueId) => call(uniqueId, "StatusNotification", statusNotification(context.target.subprotocol, { omit: "status" })),
    judge: (result) => isError(result, MISSING_FIELD_CODES),
  }),
  replyScenario({
    id: "wrong-field-type",
    title: "StatusNotification with a string where an integer is required",
    expected: `CALLERROR ${oneOf(TYPE_CODES)}`,
    frame: (context, uniqueId) =>
      call(uniqueId, "StatusNotification", statusNotification(context.target.subprotocol, { wrongType: "connector" })),
    judge: (result) => isError(result, TYPE_CODES),
  }),
  {
    id: "duplicate-message-id",
    title: "Second CALL reusing the unique id of an answered CALL",
    expected: "the duplicate gets a CALLRESULT or a CALLERROR (no hang)",
    recoverable: true,
    async run(context) {
      const connection = await openBooted(context);
      const id = newId();
      const frame = call(id, "Heartbeat", {});
      connection.send(frame);
      const first = await connection.response(id, context.settings.replyTimeoutMs);
      if (!isResult(first)) {
        return { pass: false, actual: `first Heartbeat: ${describeWait(first)}` };
      }
      connection.send(frame);
      const second = await connection.response(id, context.settings.replyTimeoutMs);
      return { pass: isResult(second) || isAnyError(second), actual: `duplicate: ${describeWait(second)}` };
    },
  },
  {
    id: "callresult-unknown-id",
    title: "CALLRESULT for a unique id the CSMS never sent",
    expected: "ignored: no reply",
    recoverable: true,
    async run(context) {
      const connection = await openBooted(context);
      connection.send(JSON.stringify([3, `probe-unknown-${newId()}`, {}]));
      const result = await connection.anyReply(context.settings.quietWindowMs);
      return { pass: result.type === "timeout", actual: result.type === "timeout" ? "ignored" : describeWait(result) };
    },
  },
  {
    id: "oversized-frame",
    title: "DataTransfer frame far larger than any real message",
    expected: "rejected: connection closed (1009 preferred) or CALLERROR; never a CALLRESULT",
    recoverable: false,
    async run(context) {
      const connection = await openBooted(context);
      const id = newId();
      const filler = "A".repeat(context.settings.oversizedBytes);
      connection.send(call(id, "DataTransfer", { vendorId: "Pratvoltix", messageId: "probe-oversized", data: filler }));
      const result = await connection.response(id, context.settings.replyTimeoutMs);
      const size = `${(context.settings.oversizedBytes / 1024).toFixed(0)} KiB`;
      return { pass: result.type === "closed" || isAnyError(result), actual: `${size} frame → ${describeWait(result)}` };
    },
  },
];

export function scenarioIds(): string[] {
  return SCENARIOS.map((scenario) => scenario.id);
}
