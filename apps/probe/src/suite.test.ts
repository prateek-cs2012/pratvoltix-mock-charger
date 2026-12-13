import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { ProbeConnection } from "./connection.js";
import { SCENARIOS, scenarioIds } from "./scenarios.js";
import {
  KnownGapsError,
  exitCodeFor,
  formatResult,
  isMismatch,
  parseKnownGaps,
  runSuite,
  verdictFor,
  type HealthResult,
  type SuiteReport,
} from "./suite.js";
import { resolveTarget } from "./target.js";

describe("known gaps", () => {
  const ids = scenarioIds();

  it("parses entries", () => {
    expect(parseKnownGaps('{"gaps":[{"scenario":"oversized-frame","reason":"no cap","ticket":"MOCK-9"}]}', ids)).toEqual([
      { scenario: "oversized-frame", reason: "no cap", ticket: "MOCK-9" },
    ]);
    expect(parseKnownGaps('{"gaps":[]}', ids)).toEqual([]);
  });

  it.each([
    ["nope", "not valid JSON"],
    ["{}", '"gaps" array'],
    ['{"gaps":[{"scenario":"oversized-frame"}]}', "non-empty"],
    ['{"gaps":[{"scenario":"oversized-frame","reason":"  "}]}', "non-empty"],
    ['{"gaps":[{"scenario":"made-up","reason":"x"}]}', "unknown scenario"],
    ['{"gaps":[{"scenario":"oversized-frame","reason":"x"},{"scenario":"oversized-frame","reason":"y"}]}', "repeats"],
  ])("rejects %s", (text, message) => {
    expect(() => parseKnownGaps(text, ids)).toThrow(KnownGapsError);
    expect(() => parseKnownGaps(text, ids)).toThrow(message);
  });
});

describe("verdicts and exit codes", () => {
  const gap = { scenario: "x", reason: "r" };

  it("maps pass/fail and gaps to verdicts", () => {
    expect(verdictFor(true, undefined)).toBe("PASS");
    expect(verdictFor(false, undefined)).toBe("FAIL");
    expect(verdictFor(false, gap)).toBe("XFAIL");
    expect(verdictFor(true, gap)).toBe("XPASS");
    expect(["PASS", "FAIL", "XFAIL", "XPASS"].filter((verdict) => isMismatch(verdict as never))).toEqual(["FAIL", "XPASS"]);
  });

  const healthy: HealthResult = { url: "u", ok: true, detail: "HTTP 200" };
  const report = (verdicts: string[], after = healthy, before = healthy): SuiteReport => ({
    target: "t",
    startedAt: "s",
    healthBefore: before,
    healthAfter: after,
    results: verdicts.map((verdict, index) => ({
      id: `s${index}`,
      title: "",
      expected: "",
      actual: "",
      verdict: verdict as never,
      durationMs: 0,
      transcript: [],
    })),
  });

  it("exits 0 only when everything matched and the CSMS is healthy", () => {
    expect(exitCodeFor(report(["PASS", "XFAIL"]))).toBe(0);
    expect(exitCodeFor(report(["PASS", "FAIL"]))).toBe(1);
    expect(exitCodeFor(report(["XPASS"]))).toBe(1);
    expect(exitCodeFor(report(["PASS"], { ...healthy, ok: false }))).toBe(1);
    expect(exitCodeFor(report([], healthy, { ...healthy, ok: false }))).toBe(2);
  });

  it("prints expected, actual and the gap reason", () => {
    const text = formatResult({ ...report(["XFAIL"]).results[0]!, expected: "E", actual: "A", gap: { scenario: "s0", reason: "R", ticket: "T-1" } });
    expect(text).toContain("expected: E");
    expect(text).toContain("actual:   A");
    expect(text).toContain("known gap: R [T-1]");
  });
});

/**
 * In-process CSMS with switchable strictness, so the scenarios are exercised end-to-end over a real socket.
 * `strict` behaves the way the suite expects; `lax` answers everything with an empty CALLRESULT.
 */
async function fakeCsms(mode: "strict" | "lax"): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    response.writeHead(request.url === "/health" ? 200 : 404, { "content-type": "application/json" });
    response.end('{"status":"ok"}');
  });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: mode === "strict" ? 64 * 1024 : 100 * 1024 * 1024,
    handleProtocols: (protocols) => (protocols.has("ocpp1.6") ? "ocpp1.6" : false),
  });
  server.on("upgrade", (request, socket, head) => {
    const offered = String(request.headers["sec-websocket-protocol"] ?? "");
    if (mode === "strict" && !offered.split(",").map((value) => value.trim()).includes("ocpp1.6")) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => handle(ws, mode));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/ocpp`,
    close: async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function handle(ws: WebSocket, mode: "strict" | "lax"): void {
  let booted = false;
  const error = (id: string, code: string) => ws.send(JSON.stringify([4, id, code, "", {}]));
  // An oversized frame makes ws close with 1009 and emit an error; that is the behaviour under test.
  ws.on("error", () => undefined);
  ws.on("message", (data) => {
    let frame: unknown[];
    try {
      frame = JSON.parse(String(data)) as unknown[];
    } catch {
      if (mode === "strict") {
        error("-1", "FormationViolation");
      }
      return;
    }
    const [type, id, action, payload] = frame as [number, string, string, Record<string, unknown>];
    if (mode === "lax") {
      if (type !== 3) {
        ws.send(JSON.stringify([3, id, {}]));
      }
      return;
    }
    if (type === 3 || type === 4) {
      return;
    }
    if (type !== 2) {
      error(id, "MessageTypeNotSupported");
      return;
    }
    if (action === "BootNotification") {
      booted = true;
      ws.send(JSON.stringify([3, id, { status: "Accepted", currentTime: new Date().toISOString(), interval: 60 }]));
      return;
    }
    if (!booted) {
      error(id, "SecurityError");
      return;
    }
    if (action === "Heartbeat") {
      ws.send(JSON.stringify([3, id, { currentTime: new Date().toISOString() }]));
    } else if (action === "StatusNotification") {
      if (payload.status === undefined) {
        error(id, "OccurenceConstraintViolation");
      } else if (typeof payload.connectorId !== "number") {
        error(id, "TypeConstraintViolation");
      } else {
        ws.send(JSON.stringify([3, id, {}]));
      }
    } else {
      error(id, "NotImplemented");
    }
  });
}

describe("suite against a fake CSMS", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  const settings = { replyTimeoutMs: 1_000, quietWindowMs: 200, oversizedBytes: 256 * 1024 };
  const healthy = async (url: string): Promise<HealthResult> => ({ url, ok: true, detail: "HTTP 200" });

  it("passes every scenario against a strict CSMS", async () => {
    const csms = await fakeCsms("strict");
    close = csms.close;
    const target = resolveTarget(csms.url, "CP001", "ocpp1.6", {});
    const report = await runSuite({ target, settings, healthUrl: csms.url.replace("ws:", "http:").replace("/ocpp", "/health"), gaps: [] });
    expect(report.results.map((result) => [result.id, result.verdict, result.actual])).toEqual(
      SCENARIOS.map((scenario) => [scenario.id, "PASS", expect.any(String)]),
    );
    expect(report.healthAfter.ok).toBe(true);
    expect(exitCodeFor(report)).toBe(0);
    const unknown = report.results.find((result) => result.id === "unknown-action");
    expect(unknown?.actual).toContain("CALLERROR NotImplemented");
    expect(unknown?.actual).toContain("Heartbeat afterwards: answered");
    expect(unknown?.transcript.some((line) => line.includes(" >> ") && line.includes("ProbeUnknownAction"))).toBe(true);
  }, 20_000);

  it("reports mismatches against a lax CSMS and honours known gaps", async () => {
    const csms = await fakeCsms("lax");
    close = csms.close;
    const target = resolveTarget(csms.url, "CP001", "ocpp1.6", {});
    const report = await runSuite({
      target,
      settings,
      healthUrl: "unused",
      health: healthy,
      gaps: [{ scenario: "unknown-action", reason: "lax CSMS answers everything" }],
    });
    const verdicts = Object.fromEntries(report.results.map((result) => [result.id, result.verdict]));
    expect(verdicts).toMatchObject({
      "handshake-missing-subprotocol": "FAIL",
      "call-before-boot": "FAIL",
      "unknown-action": "XFAIL",
      "missing-required-field": "FAIL",
      "duplicate-message-id": "PASS",
      "callresult-unknown-id": "PASS",
      "oversized-frame": "FAIL",
    });
    expect(exitCodeFor(report)).toBe(1);
  }, 20_000);

  it("skips scenarios and exits 2 when the CSMS is unhealthy before the run", async () => {
    const target = resolveTarget("ws://127.0.0.1:1/ocpp", "CP001", "ocpp1.6", {});
    const report = await runSuite({
      target,
      settings,
      healthUrl: "unused",
      health: async (url) => ({ url, ok: false, detail: "ECONNREFUSED" }),
      gaps: [],
    });
    expect(report.results).toEqual([]);
    expect(exitCodeFor(report)).toBe(2);
  });

  it("records sent and received frames with timestamps on a raw connection", async () => {
    const csms = await fakeCsms("strict");
    close = csms.close;
    const connection = await ProbeConnection.open(resolveTarget(csms.url, "CP001", "ocpp1.6", {}));
    connection.send('[2,"b1","BootNotification",{}]');
    const reply = await connection.response("b1", 1_000);
    expect(reply.type).toBe("frame");
    await connection.close();
    expect(connection.transcript.map((entry) => entry.direction)).toEqual(["event", "sent", "received", "event"]);
    expect(connection.transcript[1]?.text).toBe('[2,"b1","BootNotification",{}]');
    expect(connection.transcript.every((entry) => entry.at instanceof Date)).toBe(true);
  });
});
