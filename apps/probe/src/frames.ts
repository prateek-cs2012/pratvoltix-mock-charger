/**
 * Frame handling for the raw probe. Nothing here re-serializes a frame: outbound frames are sent
 * byte-for-byte as written, and inbound frames are inspected leniently so a broken CSMS reply is
 * reported rather than thrown.
 */

export const CALL = 2;
export const CALL_RESULT = 3;
export const CALL_ERROR = 4;

export type FrameKind = "CALL" | "CALLRESULT" | "CALLERROR" | "INVALID";

export interface InspectedFrame {
  kind: FrameKind;
  uniqueId?: string;
  action?: string;
  payload?: unknown;
  errorCode?: string;
  errorDescription?: string;
  /** Why the frame is not well-formed OCPP-J. Set only when `kind` is INVALID. */
  problem?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(problem: string, uniqueId?: string): InspectedFrame {
  return uniqueId === undefined ? { kind: "INVALID", problem } : { kind: "INVALID", problem, uniqueId };
}

/** Classify one OCPP-J frame. Never throws. */
export function inspectFrame(raw: string): InspectedFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return invalid("not valid JSON");
  }
  if (!Array.isArray(parsed)) {
    return invalid("not a JSON array");
  }
  if (parsed.length < 3) {
    return invalid("array has fewer than 3 elements");
  }

  const [type, uniqueId] = parsed;
  if (typeof uniqueId !== "string" || uniqueId.length === 0) {
    return invalid("unique id is not a non-empty string");
  }

  if (type === CALL) {
    const [, , action, payload] = parsed;
    if (parsed.length !== 4) {
      return invalid("CALL must have 4 elements", uniqueId);
    }
    if (typeof action !== "string" || action.length === 0) {
      return invalid("CALL action is not a non-empty string", uniqueId);
    }
    if (!isObject(payload)) {
      return invalid("CALL payload is not an object", uniqueId);
    }
    return { kind: "CALL", uniqueId, action, payload };
  }

  if (type === CALL_RESULT) {
    if (parsed.length !== 3) {
      return invalid("CALLRESULT must have 3 elements", uniqueId);
    }
    if (!isObject(parsed[2])) {
      return invalid("CALLRESULT payload is not an object", uniqueId);
    }
    return { kind: "CALLRESULT", uniqueId, payload: parsed[2] };
  }

  if (type === CALL_ERROR) {
    const [, , errorCode, errorDescription, details] = parsed;
    if (parsed.length !== 5) {
      return invalid("CALLERROR must have 5 elements", uniqueId);
    }
    if (typeof errorCode !== "string" || errorCode.length === 0) {
      return invalid("CALLERROR error code is not a non-empty string", uniqueId);
    }
    if (typeof errorDescription !== "string") {
      return invalid("CALLERROR description is not a string", uniqueId);
    }
    if (!isObject(details)) {
      return invalid("CALLERROR details is not an object", uniqueId);
    }
    return { kind: "CALLERROR", uniqueId, errorCode, errorDescription, payload: details };
  }

  return invalid(`unsupported message type id ${JSON.stringify(type)}`, uniqueId);
}

/** Short human summary, e.g. `CALLERROR NotImplemented id=abc`. */
export function describeFrame(frame: InspectedFrame): string {
  const id = frame.uniqueId === undefined ? "" : ` id=${frame.uniqueId}`;
  switch (frame.kind) {
    case "CALL":
      return `CALL ${frame.action}${id}`;
    case "CALLRESULT":
      return `CALLRESULT${id}`;
    case "CALLERROR":
      return `CALLERROR ${frame.errorCode}${id}`;
    default:
      return `INVALID (${frame.problem})${id}`;
  }
}

/**
 * Split a frame script into frames. One frame per line, sent verbatim. Blank lines and lines whose
 * first non-space character is `#` are skipped. A trailing CR (CRLF files) is removed; nothing else
 * on the line is touched, so deliberately malformed frames survive intact.
 */
export function parseFrameScript(text: string): string[] {
  const frames: string[] = [];
  for (const line of text.split("\n")) {
    const frame = line.endsWith("\r") ? line.slice(0, -1) : line;
    const trimmed = frame.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    frames.push(frame);
  }
  return frames;
}

/** Shorten very long frames for logs and reports; the wire copy is never shortened. */
export function abbreviate(raw: string, max = 512): string {
  if (raw.length <= max) {
    return raw;
  }
  return `${raw.slice(0, max)}… (+${raw.length - max} chars)`;
}

export type FrameDirection = "sent" | "received" | "event";

const ARROWS: Record<FrameDirection, string> = { sent: ">>", received: "<<", event: "--" };

/** One transcript line: ISO timestamp, direction arrow, frame text. */
export function formatFrameLine(at: Date, direction: FrameDirection, text: string): string {
  return `${at.toISOString()} ${ARROWS[direction]} ${text}`;
}
