import { describe, expect, it } from "vitest";
import { UsageError, parseArgs } from "./args.js";
import {
  ENV_BASIC_PASSWORD,
  ENV_BASIC_USER,
  TargetError,
  defaultHealthUrl,
  describeTarget,
  isLoopback,
  readBasicAuth,
  redactUrl,
  resolveTarget,
  stationUrl,
} from "./target.js";

const SECRET = "s3cret-Pa55";

describe("stationUrl", () => {
  it("appends the charger id as the last path segment", () => {
    expect(stationUrl("ws://localhost:8080/ocpp", "CP001")).toBe("ws://localhost:8080/ocpp/CP001");
    expect(stationUrl("ws://localhost:8080/ocpp/", "CP001")).toBe("ws://localhost:8080/ocpp/CP001");
  });

  it("substitutes {chargerId} and {stationId}", () => {
    expect(stationUrl("wss://csms.example/ocpp/{chargerId}/x", "CP 1")).toBe("wss://csms.example/ocpp/CP%201/x");
    expect(stationUrl("ws://h/ocpp/{stationId}", "CP001")).toBe("ws://h/ocpp/CP001");
  });

  it("rejects non-WebSocket URLs, empty ids and credentials in the URL", () => {
    expect(() => stationUrl("http://h/ocpp", "CP001")).toThrow(TargetError);
    expect(() => stationUrl("not a url", "CP001")).toThrow(TargetError);
    expect(() => stationUrl("ws://h/ocpp", "")).toThrow(TargetError);
    let message = "";
    try {
      stationUrl(`ws://CP001:${SECRET}@h/ocpp`, "CP001");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(ENV_BASIC_PASSWORD);
    expect(message).not.toContain(SECRET);
  });
});

describe("Basic auth", () => {
  it("is off without a password", () => {
    expect(readBasicAuth({}, "CP001")).toBeUndefined();
    expect(readBasicAuth({ [ENV_BASIC_PASSWORD]: "" }, "CP001")).toBeUndefined();
  });

  it("defaults the username to the charger id", () => {
    expect(readBasicAuth({ [ENV_BASIC_PASSWORD]: SECRET }, "CP001")).toEqual({ username: "CP001", password: SECRET });
    expect(readBasicAuth({ [ENV_BASIC_PASSWORD]: SECRET, [ENV_BASIC_USER]: "other" }, "CP001")?.username).toBe("other");
  });

  it("rejects a username containing a colon", () => {
    expect(() => readBasicAuth({ [ENV_BASIC_PASSWORD]: SECRET }, "CP:1")).toThrow(TargetError);
  });

  it("builds the header but never prints the credentials", () => {
    const target = resolveTarget("ws://h/ocpp", "CP001", "ocpp1.6", { [ENV_BASIC_PASSWORD]: SECRET });
    const encoded = Buffer.from(`CP001:${SECRET}`).toString("base64");
    expect(target.authorization).toBe(`Basic ${encoded}`);
    const printed = describeTarget(target) + JSON.stringify({ ...target, authorization: undefined });
    expect(printed).not.toContain(SECRET);
    expect(printed).not.toContain(encoded);
    expect(describeTarget(target)).toContain("auth=basic");
  });

  it("reports auth=none without a password", () => {
    expect(describeTarget(resolveTarget("ws://h/ocpp", "CP001", "ocpp2.0.1", {}))).toBe(
      "url=ws://h/ocpp/CP001 charger=CP001 subprotocol=ocpp2.0.1 auth=none",
    );
  });
});

describe("redactUrl and isLoopback", () => {
  it("masks query strings and drops userinfo", () => {
    expect(redactUrl("wss://h/ocpp/CP001?token=abc#x")).toBe("wss://h/ocpp/CP001?<redacted>");
    expect(redactUrl("http://u:p@h/health")).toBe("http://h/health");
    expect(describeTarget(resolveTarget("ws://h/ocpp?key=abc", "CP001", "ocpp1.6", {}))).not.toContain("abc");
  });

  it("recognises loopback hosts only", () => {
    for (const url of ["ws://localhost:8080/ocpp", "ws://127.0.0.1/ocpp", "ws://127.1.2.3/ocpp", "ws://[::1]:8080/ocpp"]) {
      expect(isLoopback(url)).toBe(true);
    }
    for (const url of ["ws://csms.example/ocpp", "ws://10.0.0.5/ocpp", "ws://host.docker.internal/ocpp"]) {
      expect(isLoopback(url)).toBe(false);
    }
  });
});

describe("defaultHealthUrl", () => {
  it("maps ws/wss to http/https /health on the same host", () => {
    expect(defaultHealthUrl(resolveTarget("ws://localhost:8080/ocpp", "CP001", "ocpp1.6", {}))).toBe("http://localhost:8080/health");
    expect(defaultHealthUrl(resolveTarget("wss://csms.example/ocpp?x=1", "CP001", "ocpp1.6", {}))).toBe("https://csms.example/health");
  });
});

describe("parseArgs", () => {
  it("parses send with defaults", () => {
    expect(parseArgs(["send", "--url", "ws://h/ocpp", "--charger-id", "CP001"])).toEqual({
      command: "send",
      url: "ws://h/ocpp",
      chargerId: "CP001",
      subprotocol: "ocpp1.6",
      delayMs: 0,
      lingerMs: 3000,
    });
  });

  it("treats --file - as stdin and accepts --name=value", () => {
    const args = parseArgs(["send", "--url=ws://h/ocpp", "--charger-id=CP001", "--file", "-", "--subprotocol=ocpp2.0.1"]);
    expect(args).toMatchObject({ command: "send", subprotocol: "ocpp2.0.1" });
    expect(args).not.toHaveProperty("file");
  });

  it("falls back to PROBE_CSMS_URL", () => {
    expect(parseArgs(["send", "--charger-id", "CP001"], { PROBE_CSMS_URL: "ws://env/ocpp" })).toMatchObject({ url: "ws://env/ocpp" });
  });

  it("parses suite options", () => {
    expect(
      parseArgs([
        "suite",
        "--url",
        "ws://h/ocpp",
        "--charger-id",
        "CP001",
        "--known-gaps",
        "gaps.json",
        "--only",
        "unknown-action, malformed-json",
        "--verbose",
        "--oversized-bytes",
        "1024",
        "--unbooted-charger-id",
        "CP-FRESH",
        "--allow-remote",
      ]),
    ).toMatchObject({
      unbootedChargerId: "CP-FRESH",
      allowRemote: true,
      command: "suite",
      knownGaps: "gaps.json",
      only: ["unknown-action", "malformed-json"],
      verbose: true,
      oversizedBytes: 1024,
      replyTimeoutMs: 5000,
    });
  });

  it.each([
    [["send", "--charger-id", "CP001"]],
    [["send", "--url", "ws://h"]],
    [["send", "--url", "ws://h", "--charger-id", "CP001", "--subprotocol", "ocpp1.5"]],
    [["send", "--url", "ws://h", "--charger-id", "CP001", "--password", "x"]],
    [["send", "--url", "ws://h", "--charger-id", "CP001", "--delay-ms", "-1"]],
    [["suite", "--url", "ws://h", "--charger-id", "CP001", "--only", " , "]],
    [["suite", "--url", "ws://h", "--charger-id", "CP001", "--oversized-bytes", "0"]],
    [["send", "--url", "ws://h", "--charger-id"]],
    [["suite", "positional"]],
    [["bogus"]],
  ])("rejects %j", (argv) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
  });

  it("recognises help and list, ignoring a leading -- from pnpm", () => {
    expect(parseArgs([])).toEqual({ command: "help" });
    expect(parseArgs(["list"])).toEqual({ command: "list" });
    expect(parseArgs(["--", "list"])).toEqual({ command: "list" });
  });
});
