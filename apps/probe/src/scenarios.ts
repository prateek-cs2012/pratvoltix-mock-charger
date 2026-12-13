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
  /**
   * Target for call-before-boot. A CSMS may track boot state per charger id rather than per connection, so a
   * charger id that has never booted gives a clean result. Defaults to `target`.
   */
  unbootedTarget: ProbeTarget;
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
  expected(subprotocol: Subprotocol): string;
  /** Recoverable scenarios must leave the socket usable: a Heartbeat afterwards still gets a CALLRESULT. */
  recoverable: boolean;
  run(context: ScenarioContext): Promise<ScenarioOutcome>;
}

/** A setup step (e.g. BootNotification) failed, so the scenario cannot judge the CSMS. */
export class PreconditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreconditionError";
  }
}

interface Expectation {
  codes: readonly string[];
  /** Silence is an acceptable answer (only where the spec does not require a reply). */
  silenceAllowed: boolean;
}

/**
 * Accepted CALLERROR codes per OCPP version. OCPP 1.6 spells them FormationViolation / OccurenceConstraintViolation;
 * 2.0.1 uses FormatViolation / OccurrenceConstraintViolation and adds RpcFrameworkError / MessageTypeNotSupported.
 * 1.6 defines no reply for unparseable frames or unknown message types, so silence is allowed there only.
 */
export const EXPECTATIONS: Record<Subprotocol, Record<"malformed" | "messageType" | "missingField" | "wrongType", Expectation>> = {
  "ocpp1.6": {
    malformed: { codes: ["FormationViolation", "ProtocolError"], silenceAllowed: true },
    messageType: { codes: ["FormationViolation", "ProtocolError"], silenceAllowed: true },
    missingField: { codes: ["FormationViolation", "OccurenceConstraintViolation", "ProtocolError"], silenceAllowed: false },
    wrongType: { codes: ["TypeConstraintViolation"], silenceAllowed: false },
  },
  "ocpp2.0.1": {
    malformed: { codes: ["RpcFrameworkError", "FormatViolation"], silenceAllowed: false },
    messageType: { codes: ["MessageTypeNotSupported", "RpcFrameworkError"], silenceAllowed: false },
    missingField: { codes: ["OccurrenceConstraintViolation", "FormatViolation", "ProtocolError"], silenceAllowed: false },
    wrongType: { codes: ["TypeConstraintViolation"], silenceAllowed: false },
  },
};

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

async function open(context: ScenarioContext, target = context.target): Promise<ProbeConnection> {
  const connection = await ProbeConnection.open(target, context.connectionOptions);
  context.connections.push(connection);
  return connection;
}

/** Open and BootNotification; anything but an Accepted CALLRESULT is a precondition failure. */
export async function openBooted(context: ScenarioContext): Promise<ProbeConnection> {
  const connection = await open(context);
  const id = newId();
  connection.send(call(id, "BootNotification", bootPayload(context.target.subprotocol)));
  const result = await connection.response(id, context.settings.replyTimeoutMs);
  const status = result.type === "frame" && result.received.frame.kind === "CALLRESULT" ? (result.received.frame.payload as { status?: unknown }).status : undefined;
  if (status !== "Accepted") {
    const detail = status === undefined ? describeWait(result) : `status ${String(status)}`;
    throw new PreconditionError(`BootNotification not accepted (${detail})`);
  }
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

function describeExpectation(expectation: Expectation): string {
  return `CALLERROR ${expectation.codes.join(" | ")}${expectation.silenceAllowed ? ", or no reply; never a CALLRESULT" : ""}`;
}

function handshakeScenario(id: string, title: string, protocols: string[]): Scenario {
  return {
    id,
    title,
    expected: (subprotocol) =>
      `control handshake with ${subprotocol} accepted; this one refused (HTTP 400/426, or 101 without subprotocol then immediate close)`,
    recoverable: false,
    async run(context) {
      // Positive control: without it, a wrong path, bad credentials or a dead gateway would look like a refusal.
      const control = await probeHandshake(context.target, [context.target.subprotocol], context.settings.quietWindowMs);
      if (control.type !== "accepted" || control.subprotocol !== context.target.subprotocol) {
        return { pass: false, actual: `control handshake not accepted: ${describeHandshake(control)}` };
      }
      const outcome = await probeHandshake(context.target, protocols, context.settings.quietWindowMs);
      return { pass: handshakeRefused(outcome), actual: describeHandshake(outcome) };
    },
  };
}

/** Send one frame on a booted socket and judge the reply against a per-version expectation. */
function replyScenario(options: {
  id: string;
  title: string;
  expectation: (subprotocol: Subprotocol) => Expectation;
  frame: (context: ScenarioContext, uniqueId: string) => string;
  /** Malformed frames may come back under a different id (e.g. "-1" in 2.0.1), so accept any reply. */
  anyId?: boolean;
}): Scenario {
  return {
    id: options.id,
    title: options.title,
    expected: (subprotocol) => describeExpectation(options.expectation(subprotocol)),
    recoverable: true,
    async run(context) {
      const expectation = options.expectation(context.target.subprotocol);
      const connection = await openBooted(context);
      const uniqueId = newId();
      connection.send(options.frame(context, uniqueId));
      const timeout = expectation.silenceAllowed ? context.settings.quietWindowMs : context.settings.replyTimeoutMs;
      const result = await (options.anyId ? connection.anyReply(timeout) : connection.response(uniqueId, timeout));
      const pass = isError(result, expectation.codes) || (expectation.silenceAllowed && result.type === "timeout");
      return { pass, actual: describeWait(result) };
    },
  };
}

export const SCENARIOS: readonly Scenario[] = [
  handshakeScenario("handshake-missing-subprotocol", "No Sec-WebSocket-Protocol offered", []),
  handshakeScenario("handshake-wrong-subprotocol", "Only an unsupported subprotocol offered", ["ocpp0.1-bogus"]),
  {
    id: "call-before-boot",
    title: "Heartbeat before any BootNotification on a new connection",
    // 2.0.1 B02/B03 mandate SecurityError. 1.6 leaves it open; refusing the call is this suite's policy.
    expected: (subprotocol) =>
      subprotocol === "ocpp2.0.1" ? "CALLERROR SecurityError or connection closed" : "any CALLERROR or connection closed (policy; 1.6 does not define it)",
    recoverable: false,
    async run(context) {
      const connection = await open(context, context.unbootedTarget);
      const id = newId();
      connection.send(call(id, "Heartbeat", {}));
      const result = await connection.response(id, context.settings.replyTimeoutMs);
      const refused = context.target.subprotocol === "ocpp2.0.1" ? isError(result, ["SecurityError"]) : isAnyError(result);
      return { pass: refused || result.type === "closed", actual: describeWait(result) };
    },
  },
  replyScenario({
    id: "malformed-json",
    title: "Frame that is not valid JSON",
    expectation: (subprotocol) => EXPECTATIONS[subprotocol].malformed,
    frame: (_context, uniqueId) => `[2,"${uniqueId}","Heartbeat",{`,
    anyId: true,
  }),
  replyScenario({
    id: "wrong-message-type-id",
    title: "Message type id 7",
    expectation: (subprotocol) => EXPECTATIONS[subprotocol].messageType,
    frame: (_context, uniqueId) => JSON.stringify([7, uniqueId, "Heartbeat", {}]),
    anyId: true,
  }),
  replyScenario({
    id: "unknown-action",
    title: "CALL with an action the protocol does not define",
    expectation: () => ({ codes: ["NotImplemented"], silenceAllowed: false }),
    frame: (_context, uniqueId) => call(uniqueId, "ProbeUnknownAction", {}),
  }),
  replyScenario({
    id: "missing-required-field",
    title: "StatusNotification without its status field",
    expectation: (subprotocol) => EXPECTATIONS[subprotocol].missingField,
    frame: (context, uniqueId) => call(uniqueId, "StatusNotification", statusNotification(context.target.subprotocol, { omit: "status" })),
  }),
  replyScenario({
    id: "wrong-field-type",
    title: "StatusNotification with a string where an integer is required",
    expectation: (subprotocol) => EXPECTATIONS[subprotocol].wrongType,
    frame: (context, uniqueId) =>
      call(uniqueId, "StatusNotification", statusNotification(context.target.subprotocol, { wrongType: "connector" })),
  }),
  {
    id: "duplicate-message-id",
    title: "Second CALL reusing the unique id of an answered CALL",
    // The spec forbids reuse but does not say how the CSMS must react; what matters is that it answers (no hang).
    expected: () => "the duplicate gets a CALLRESULT or a CALLERROR (no hang)",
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
    expected: () => "ignored: no reply",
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
    expected: () => "rejected: connection closed (1009 preferred) or CALLERROR; never a CALLRESULT",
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
