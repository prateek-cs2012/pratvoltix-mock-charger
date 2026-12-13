import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import type { ProbeTarget } from "./target.js";

/**
 * Outcome of a hand-built WebSocket upgrade. A normal WebSocket client aborts by itself when the server's
 * subprotocol answer is wrong, which hides what the CSMS actually did, so this speaks raw HTTP instead.
 *
 * OCPP-J lets a CSMS refuse a subprotocol either by failing the upgrade (non-101) or by completing it
 * without `Sec-WebSocket-Protocol` and closing immediately. Both count as refused.
 */
export type HandshakeOutcome =
  | { type: "rejected"; status: number }
  | { type: "closed-after-upgrade"; subprotocol?: string }
  | { type: "accepted"; subprotocol?: string }
  | { type: "error"; message: string };

export function handshakeRefused(outcome: HandshakeOutcome): boolean {
  return outcome.type !== "accepted";
}

export function describeHandshake(outcome: HandshakeOutcome): string {
  switch (outcome.type) {
    case "rejected":
      return `upgrade refused with HTTP ${outcome.status}`;
    case "closed-after-upgrade":
      return `101 (subprotocol ${outcome.subprotocol ?? "none"}) then closed by CSMS`;
    case "accepted":
      return `101 (subprotocol ${outcome.subprotocol ?? "none"}) and connection kept open`;
    default:
      return `connection error: ${outcome.message}`;
  }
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
    request.on("upgrade", (response, socket: Duplex) => {
      const header = response.headers["sec-websocket-protocol"];
      const subprotocol = typeof header === "string" && header.length > 0 ? header : undefined;
      const withProtocol = subprotocol === undefined ? {} : { subprotocol };
      // A WebSocket close frame (opcode 0x8) also counts as the CSMS closing, even before TCP FIN.
      socket.on("data", (chunk: Buffer) => {
        if (chunk.length > 0 && ((chunk[0] ?? 0) & 0x0f) === 0x08) {
          onGone();
        }
      });
      const timer = setTimeout(() => {
        socket.destroy();
        finish({ type: "accepted", ...withProtocol });
      }, windowMs);
      const onGone = () => {
        clearTimeout(timer);
        socket.destroy();
        finish({ type: "closed-after-upgrade", ...withProtocol });
      };
      socket.once("end", onGone);
      socket.once("close", onGone);
      socket.on("error", () => undefined);
    });
    request.end();
  });
}
