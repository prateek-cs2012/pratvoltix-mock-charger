/**
 * Where the probe connects and how it authenticates. Credentials only ever come from the environment
 * and only ever leave this module as an `Authorization` header value; nothing here formats them for output.
 */

export const SUBPROTOCOLS = ["ocpp1.6", "ocpp2.0.1"] as const;
export type Subprotocol = (typeof SUBPROTOCOLS)[number];

export const ENV_BASIC_USER = "PROBE_BASIC_AUTH_USER";
export const ENV_BASIC_PASSWORD = "PROBE_BASIC_AUTH_PASSWORD";

export interface ProbeTarget {
  /** Full station URL (base URL + charger id). Never contains credentials. */
  url: string;
  chargerId: string;
  subprotocol: Subprotocol;
  /** `Basic …` header value, when Basic auth is configured. Never print this. */
  authorization?: string;
}

export class TargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetError";
  }
}

export function isSubprotocol(value: string): value is Subprotocol {
  return (SUBPROTOCOLS as readonly string[]).includes(value);
}

/**
 * Build the station URL. `{chargerId}` / `{stationId}` placeholders are substituted; otherwise the
 * charger id is appended as the last path segment (`ws://host/ocpp` → `ws://host/ocpp/CP001`).
 */
export function stationUrl(base: string, chargerId: string): string {
  if (chargerId.length === 0) {
    throw new TargetError("Charger id must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(base.replace(/\{(chargerId|stationId)\}/g, "__charger__"));
  } catch {
    throw new TargetError("CSMS URL is not a valid URL");
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new TargetError("CSMS URL must use ws:// or wss://");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    // Refuse instead of stripping: a URL with credentials has already been echoed by the shell/process list.
    throw new TargetError(`Do not put credentials in the URL; set ${ENV_BASIC_USER} / ${ENV_BASIC_PASSWORD} instead`);
  }
  const id = encodeURIComponent(chargerId);
  const text = parsed.toString();
  if (text.includes("__charger__")) {
    return text.replaceAll("__charger__", id);
  }
  parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/${id}`;
  return parsed.toString();
}

export interface BasicCredentials {
  username: string;
  password: string;
}

/**
 * OCPP Security Profile 1/2 Basic auth: the username is the charger id unless overridden.
 * Returns undefined when no password is set.
 */
export function readBasicAuth(env: NodeJS.ProcessEnv, chargerId: string): BasicCredentials | undefined {
  const password = env[ENV_BASIC_PASSWORD];
  if (password === undefined || password === "") {
    return undefined;
  }
  const username = env[ENV_BASIC_USER] || chargerId;
  if (username.includes(":")) {
    throw new TargetError("Basic auth username must not contain ':'");
  }
  return { username, password };
}

export function basicAuthHeader(credentials: BasicCredentials): string {
  return `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`, "utf8").toString("base64")}`;
}

export function resolveTarget(
  base: string,
  chargerId: string,
  subprotocol: Subprotocol,
  env: NodeJS.ProcessEnv,
): ProbeTarget {
  const credentials = readBasicAuth(env, chargerId);
  const target: ProbeTarget = { url: stationUrl(base, chargerId), chargerId, subprotocol };
  if (credentials) {
    target.authorization = basicAuthHeader(credentials);
  }
  return target;
}

/** URL safe to print: userinfo dropped, query string and fragment masked (they may carry tokens). */
export function redactUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "<invalid url>";
  }
  url.username = "";
  url.password = "";
  const masked = url.search !== "" ? "?<redacted>" : "";
  url.search = "";
  url.hash = "";
  return `${url.toString()}${masked}`;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** The suite floods a charger id with bad frames; by default it only targets this machine. */
export function isLoopback(raw: string): boolean {
  const host = new URL(raw).hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host.startsWith("127.") || host.endsWith(".localhost");
}

/** Safe one-line description for logs. Mentions whether auth is on, never what it is. */
export function describeTarget(target: ProbeTarget): string {
  const auth = target.authorization ? `basic (from ${ENV_BASIC_PASSWORD})` : "none";
  return `url=${redactUrl(target.url)} charger=${target.chargerId} subprotocol=${target.subprotocol} auth=${auth}`;
}

/** Default health URL: same host as the CSMS, `/health`, http(s) instead of ws(s). */
export function defaultHealthUrl(target: ProbeTarget): string {
  const url = new URL(target.url);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "/health";
  url.search = "";
  url.hash = "";
  return url.toString();
}
