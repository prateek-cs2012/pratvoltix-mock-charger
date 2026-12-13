import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import type { ProbeTarget } from "./target.js";

/**
 * Outcome of a hand-built WebSocket upgrade. A normal WebSocket client aborts by itself when the server's
 * subprotocol answer is wrong, which hides what the CSMS actually did, so this speaks raw HTTP instead.
 */
export type HandshakeOutcome =
  | { type: "rejected"; status: number }
  | { type: "closed-after-upgrade"; subprotocol?: string }
  | { type: "accepted"; subprotocol?: string }
  | { type: "error"; message: string };

/** HTTP statuses that mean "this upgrade request is unacceptable", as opposed to auth, routing or server failures. */
const REFUSAL_STATUSES = new Set([400, 426]);

/**
 * OCPP-J (1.6 §3.1.2, 2.0.1 part 4) refusal: either fail the upgrade with a protocol-level status, or complete it
 * without `Sec-WebSocket-Protocol` and close immediately. Network errors, 401/403/404 and 5xx are NOT refusals:
 * they say nothing about subprotocol handling.
 */
export function handshakeRefused(outcome: HandshakeOutcome): boolean {
  if (outcome.type === "rejected") {
    return REFUSAL_STATUSES.has(outcome.status);
  }
  return outcome.type === "closed-after-upgrade" && outcome.subprotocol === undefined;
}

export function describeHandshake(outcome: HandshakeOutcome): string {
  switch (outcome.type) {
    case "rejected":
      return `upgrade answered with HTTP ${outcome.status}`;
    case "closed-after-upgrade":
      return `101 (subprotocol ${outcome.subprotocol ?? "none"}) then closed by CSMS`;
    case "accepted":
      return `101 (subprotocol ${outcome.subprotocol ?? "none"}) and connection kept open`;
    default:
      return `connection error: ${outcome.message}`;
  }
}

/**
 * True when the server-to-client byte stream contains a complete or started WebSocket close frame (opcode 0x8).
 * Walks frame headers so a close frame after other frames, or split across reads, is still found.
 */
export function containsCloseFrame(bytes: Buffer): boolean {
  let offset = 0;
  while (offset + 2 <= bytes.length) {
    const opcode = (bytes[offset] ?? 0) & 0x0f;
    if (opcode === 0x08) {
      return true;
    }
    const second = bytes[offset + 1] ?? 0;
    let length = second & 0x7f;
    let header = 2;
    if (length === 126) {
      if (offset + 4 > bytes.length) {
        return false;
      }
      length = bytes.readUInt16BE(offset + 2);
      header = 4;
    } else if (length === 127) {
      if (offset + 10 > bytes.length) {
        return false;
      }
      length = Number(bytes.readBigUInt64BE(offset + 2));
      header = 10;
    }
    if ((second & 0x80) !== 0) {
      header += 4;
    }
    offset += header + length;
  }
  return false;
}

export function probeHandshake(target: ProbeTarget, protocols: string[], windowMs = 2_000): Promise<HandshakeOutcome> {
  const url = new URL(target.url);
  const secure = url.protocol === "wss:";
  url.protocol = secure ? "https:" : "http:";
  const headers: Record<string, string> = {
    Connection: "Upgrade",
    Upgrade: "websocket",
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
  };
  if (protocols.length > 0) {
    headers["Sec-WebSocket-Protocol"] = protocols.join(", ");
  }
  if (target.authorization) {
    headers.Authorization = target.authorization;
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: HandshakeOutcome) => {
      if (!settled) {
        settled = true;
        resolve(outcome);
      }
    };

    const request = (secure ? https : http).request(url, { method: "GET", headers, timeout: 10_000 });
    request.on("response", (response) => {
      response.resume();
      finish({ type: "rejected", status: response.statusCode ?? 0 });
    });
    request.on("timeout", () => {
      request.destroy();
      finish({ type: "error", message: "handshake timed out" });
    });
    request.on("error", (error) => finish({ type: "error", message: error.message }));
    request.on("upgrade", (response, socket: Duplex, head: Buffer) => {
      const header = response.headers["sec-websocket-protocol"];
      const subprotocol = typeof header === "string" && header.length > 0 ? header : undefined;
      const withProtocol = subprotocol === undefined ? {} : { subprotocol };
      let received = Buffer.from(head);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const closedByServer = () => {
        if (timer) {
          clearTimeout(timer);
        }
        socket.destroy();
        finish({ type: "closed-after-upgrade", ...withProtocol });
      };
      socket.on("error", () => undefined);
      // The close frame often arrives in the same read as the 101 (`head`); a server may also hold TCP open
      // waiting for our close reply, so the frame itself counts, not just FIN.
      if (containsCloseFrame(received)) {
        closedByServer();
        return;
      }
      socket.on("data", (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
        if (containsCloseFrame(received)) {
          closedByServer();
        }
      });
      socket.once("end", closedByServer);
      socket.once("close", closedByServer);
      timer = setTimeout(() => {
        finish({ type: "accepted", ...withProtocol });
        socket.destroy();
      }, windowMs);
    });
    request.end();
  });
}
