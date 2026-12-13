import { SUBPROTOCOLS, isSubprotocol, type Subprotocol } from "./target.js";

export const USAGE = `Usage:
  probe send  --url <ws-url> --charger-id <id> [--subprotocol ocpp1.6|ocpp2.0.1]
              [--file <path>|-] [--delay-ms <n>] [--linger-ms <n>]
  probe suite --url <ws-url> --charger-id <id> [--subprotocol ocpp1.6|ocpp2.0.1]
              [--health-url <url>] [--known-gaps <file>] [--only <id,id>] [--report <file>]
              [--reply-timeout-ms <n>] [--quiet-window-ms <n>] [--oversized-bytes <n>]
              [--unbooted-charger-id <id>] [--allow-remote] [--verbose]
  probe list

suite only targets localhost / 127.x / ::1 unless --allow-remote is given: it floods the charger id with
bad frames and a 2 MiB frame. Use a dedicated charger id, never one a real or mock charger is using.

--url defaults to $PROBE_CSMS_URL. The charger id is appended as the last path segment unless the URL
contains {chargerId}. Basic auth: set PROBE_BASIC_AUTH_PASSWORD (and optionally PROBE_BASIC_AUTH_USER,
default the charger id). Credentials are never accepted on the command line or in the URL.

send: one frame per line, sent verbatim; blank lines and lines starting with # are skipped.
      Without --file (or with --file -) frames are read from stdin as they arrive.`;

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

interface Common {
  url: string;
  chargerId: string;
  subprotocol: Subprotocol;
}

export interface SendArgs extends Common {
  command: "send";
  /** Undefined means stdin. */
  file?: string;
  delayMs: number;
  lingerMs: number;
}

export interface SuiteArgs extends Common {
  command: "suite";
  healthUrl?: string;
  knownGaps?: string;
  only?: string[];
  report?: string;
  replyTimeoutMs: number;
  quietWindowMs: number;
  oversizedBytes: number;
  unbootedChargerId?: string;
  verbose: boolean;
  allowRemote: boolean;
}

export type ProbeArgs = SendArgs | SuiteArgs | { command: "list" } | { command: "help" };

const VALUE_OPTIONS: Record<"send" | "suite", readonly string[]> = {
  send: ["url", "charger-id", "subprotocol", "file", "delay-ms", "linger-ms"],
  suite: [
    "url",
    "charger-id",
    "subprotocol",
    "health-url",
    "known-gaps",
    "only",
    "report",
    "reply-timeout-ms",
    "quiet-window-ms",
    "oversized-bytes",
    "unbooted-charger-id",
  ],
};
const FLAG_OPTIONS: Record<"send" | "suite", readonly string[]> = { send: [], suite: ["verbose", "allow-remote"] };

function readOptions(command: "send" | "suite", argv: string[]): { values: Map<string, string>; flags: Set<string> } {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (!token.startsWith("--")) {
      throw new UsageError(`Unexpected argument: ${token}`);
    }
    const [name, inline] = token.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    if (FLAG_OPTIONS[command].includes(name)) {
      flags.add(name);
      continue;
    }
    if (!VALUE_OPTIONS[command].includes(name)) {
      throw new UsageError(`Unknown option for ${command}: --${name}`);
    }
    const value = inline ?? argv[++index];
    if (value === undefined) {
      throw new UsageError(`--${name} needs a value`);
    }
    values.set(name, value);
  }
  return { values, flags };
}

function nonNegativeInt(values: Map<string, string>, name: string, fallback: number): number {
  const raw = values.get(name);
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new UsageError(`--${name} must be a non-negative integer`);
  }
  return value;
}

function common(values: Map<string, string>, env: NodeJS.ProcessEnv): Common {
  const url = values.get("url") ?? env.PROBE_CSMS_URL;
  if (!url) {
    throw new UsageError("--url is required (or set PROBE_CSMS_URL)");
  }
  const chargerId = values.get("charger-id");
  if (!chargerId) {
    throw new UsageError("--charger-id is required");
  }
  const subprotocol = values.get("subprotocol") ?? "ocpp1.6";
  if (!isSubprotocol(subprotocol)) {
    throw new UsageError(`--subprotocol must be one of ${SUBPROTOCOLS.join(", ")}`);
  }
  return { url, chargerId, subprotocol };
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = {}): ProbeArgs {
  // `pnpm probe -- send …` forwards the separator.
  const [command, ...rest] = argv[0] === "--" ? argv.slice(1) : argv;
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    return { command: "help" };
  }
  if (command === "list") {
    return { command: "list" };
  }
  if (command !== "send" && command !== "suite") {
    throw new UsageError(`Unknown command: ${command}`);
  }
  const { values, flags } = readOptions(command, rest);
  const base = common(values, env);

  if (command === "send") {
    const args: SendArgs = {
      command,
      ...base,
      delayMs: nonNegativeInt(values, "delay-ms", 0),
      lingerMs: nonNegativeInt(values, "linger-ms", 3_000),
    };
    const file = values.get("file");
    if (file !== undefined && file !== "-") {
      args.file = file;
    }
    return args;
  }

  const args: SuiteArgs = {
    command,
    ...base,
    replyTimeoutMs: nonNegativeInt(values, "reply-timeout-ms", 5_000),
    quietWindowMs: nonNegativeInt(values, "quiet-window-ms", 2_000),
    oversizedBytes: nonNegativeInt(values, "oversized-bytes", 2 * 1024 * 1024),
    verbose: flags.has("verbose"),
    allowRemote: flags.has("allow-remote"),
  };
  if (args.oversizedBytes === 0) {
    throw new UsageError("--oversized-bytes must be greater than 0");
  }
  for (const [name, key] of [
    ["health-url", "healthUrl"],
    ["known-gaps", "knownGaps"],
    ["report", "report"],
    ["unbooted-charger-id", "unbootedChargerId"],
  ] as const) {
    const value = values.get(name);
    if (value !== undefined) {
      args[key] = value;
    }
  }
  const only = values.get("only");
  if (only !== undefined) {
    args.only = only
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    if (args.only.length === 0) {
      throw new UsageError("--only needs at least one scenario id");
    }
  }
  return args;
}
