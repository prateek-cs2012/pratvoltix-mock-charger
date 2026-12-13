import { describeWait, transcriptText, type TranscriptEntry } from "./connection.js";
import { formatFrameLine } from "./frames.js";
import { PreconditionError, SCENARIOS, heartbeatAnswered, type Scenario, type ScenarioContext, type ScenarioSettings } from "./scenarios.js";
import { describeTarget, redactUrl, type ProbeTarget } from "./target.js";

export interface KnownGap {
  scenario: string;
  reason: string;
  ticket?: string;
}

export class KnownGapsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KnownGapsError";
  }
}

/**
 * Known gaps file: `{ "gaps": [{ "scenario": "<id>", "reason": "...", "ticket": "..." }] }`.
 * Unknown scenario ids and duplicates are errors so the file cannot silently drift from the suite.
 */
export function parseKnownGaps(text: string, validIds: readonly string[]): KnownGap[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new KnownGapsError("Known gaps file is not valid JSON");
  }
  const gaps = (parsed as { gaps?: unknown } | null)?.gaps;
  if (!Array.isArray(gaps)) {
    throw new KnownGapsError('Known gaps file must be an object with a "gaps" array');
  }
  const seen = new Set<string>();
  return gaps.map((entry, index) => {
    const gap = entry as Partial<KnownGap> | null;
    if (typeof gap?.scenario !== "string" || typeof gap.reason !== "string" || gap.reason.trim() === "") {
      throw new KnownGapsError(`gaps[${index}] needs a "scenario" id and a non-empty "reason"`);
    }
    if (!validIds.includes(gap.scenario)) {
      throw new KnownGapsError(`gaps[${index}] names unknown scenario "${gap.scenario}"`);
    }
    if (seen.has(gap.scenario)) {
      throw new KnownGapsError(`gaps[${index}] repeats scenario "${gap.scenario}"`);
    }
    seen.add(gap.scenario);
    const result: KnownGap = { scenario: gap.scenario, reason: gap.reason };
    if (typeof gap.ticket === "string") {
      result.ticket = gap.ticket;
    }
    return result;
  });
}

/**
 * PASS / FAIL: matched or not, no gap listed.
 * XFAIL: listed as a known gap and still failing (does not fail the suite).
 * XPASS: listed as a known gap but now passing (fails the suite so the gap entry gets removed).
 */
export type Verdict = "PASS" | "FAIL" | "XFAIL" | "XPASS";

export function verdictFor(pass: boolean, gap: KnownGap | undefined): Verdict {
  if (gap) {
    return pass ? "XPASS" : "XFAIL";
  }
  return pass ? "PASS" : "FAIL";
}

export function isMismatch(verdict: Verdict): boolean {
  return verdict === "FAIL" || verdict === "XPASS";
}

export interface ScenarioResult {
  id: string;
  title: string;
  expected: string;
  actual: string;
  verdict: Verdict;
  gap?: KnownGap;
  durationMs: number;
  transcript: string[];
}

export interface HealthResult {
  url: string;
  ok: boolean;
  detail: string;
}

export interface SuiteReport {
  target: string;
  startedAt: string;
  results: ScenarioResult[];
  healthBefore: HealthResult;
  healthAfter: HealthResult;
}

const HEALTHY_STATUSES = new Set(["ok", "up", "healthy", "pass"]);

/** 2xx, and if the body is JSON with a `status`, that status must read healthy. */
export async function checkHealth(url: string, timeoutMs = 5_000): Promise<HealthResult> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body = await response.text();
    if (!response.ok) {
      return { url, ok: false, detail: `HTTP ${response.status}` };
    }
    let status: unknown;
    try {
      status = (JSON.parse(body) as { status?: unknown }).status;
    } catch {
      status = undefined;
    }
    if (typeof status === "string" && !HEALTHY_STATUSES.has(status.toLowerCase())) {
      return { url, ok: false, detail: `HTTP ${response.status}, status ${status}` };
    }
    return { url, ok: true, detail: `HTTP ${response.status}${typeof status === "string" ? `, status ${status}` : ""}` };
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    return { url, ok: false, detail: cause ?? (error instanceof Error ? error.message : String(error)) };
  }
}

export interface SuiteOptions {
  target: ProbeTarget;
  /** Charger id used by call-before-boot; defaults to `target`. */
  unbootedTarget?: ProbeTarget;
  settings: ScenarioSettings;
  healthUrl: string;
  gaps: KnownGap[];
  scenarios?: readonly Scenario[];
  onResult?: (result: ScenarioResult) => void;
  /** Health checks are injectable for tests. */
  health?: (url: string) => Promise<HealthResult>;
}

async function runScenario(scenario: Scenario, options: SuiteOptions): Promise<ScenarioResult> {
  const context: ScenarioContext = {
    target: options.target,
    unbootedTarget: options.unbootedTarget ?? options.target,
    settings: options.settings,
    connectionOptions: {},
    connections: [],
  };
  const started = Date.now();
  let pass: boolean;
  let actual: string;
  try {
    const outcome = await scenario.run(context);
    pass = outcome.pass;
    actual = outcome.actual;
    const last = context.connections.at(-1);
    if (scenario.recoverable && last) {
      // AC4: after a recoverable error the same socket must still serve a normal request.
      const alive = await heartbeatAnswered(last, options.settings.replyTimeoutMs);
      const ok = alive.type === "frame" && alive.received.frame.kind === "CALLRESULT";
      actual += `; Heartbeat afterwards: ${ok ? "answered" : describeWait(alive)}`;
      pass = pass && ok;
    }
  } catch (error) {
    pass = false;
    const message = error instanceof Error ? error.message : String(error);
    actual = error instanceof PreconditionError ? `precondition failed: ${message}` : `error: ${message}`;
  }

  const entries: TranscriptEntry[] = [];
  for (const connection of context.connections) {
    await connection.close();
    entries.push(...connection.transcript);
  }
  const gap = options.gaps.find((candidate) => candidate.scenario === scenario.id);
  const result: ScenarioResult = {
    id: scenario.id,
    title: scenario.title,
    expected: scenario.expected(options.target.subprotocol),
    actual,
    verdict: verdictFor(pass, gap),
    durationMs: Date.now() - started,
    transcript: entries.map((entry) => formatFrameLine(entry.at, entry.direction, transcriptText(entry))),
  };
  if (gap) {
    result.gap = gap;
  }
  return result;
}

export async function runSuite(options: SuiteOptions): Promise<SuiteReport> {
  const check = options.health ?? ((url: string) => checkHealth(url));
  // The health URL may carry a token in its query string; only the redacted form is reported.
  const health = async (url: string): Promise<HealthResult> => ({ ...(await check(url)), url: redactUrl(url) });
  const startedAt = new Date().toISOString();
  const healthBefore = await health(options.healthUrl);
  const results: ScenarioResult[] = [];
  if (healthBefore.ok) {
    for (const scenario of options.scenarios ?? SCENARIOS) {
      const result = await runScenario(scenario, options);
      results.push(result);
      options.onResult?.(result);
    }
  }
  const healthAfter = healthBefore.ok ? await health(options.healthUrl) : { ...healthBefore, detail: "not run" };
  return { target: describeTarget(options.target), startedAt, results, healthBefore, healthAfter };
}

/** 0 all matched (known gaps allowed), 1 any mismatch or CSMS unhealthy after the run, 2 CSMS unhealthy before. */
export function exitCodeFor(report: SuiteReport): number {
  if (!report.healthBefore.ok) {
    return 2;
  }
  if (!report.healthAfter.ok || report.results.some((result) => isMismatch(result.verdict))) {
    return 1;
  }
  return 0;
}

export function formatResult(result: ScenarioResult): string {
  const lines = [
    `${result.verdict.padEnd(5)} ${result.id} (${result.durationMs} ms)`,
    `      expected: ${result.expected}`,
    `      actual:   ${result.actual}`,
  ];
  if (result.gap) {
    lines.push(`      known gap: ${result.gap.reason}${result.gap.ticket ? ` [${result.gap.ticket}]` : ""}`);
  }
  if (result.verdict === "XPASS") {
    lines.push("      now passing: remove it from the known gaps file");
  }
  return lines.join("\n");
}

export function formatSummary(report: SuiteReport): string {
  const count = (verdict: Verdict) => report.results.filter((result) => result.verdict === verdict).length;
  const health = (label: string, result: HealthResult) => `${label}: ${result.ok ? "healthy" : "UNHEALTHY"} (${result.url} → ${result.detail})`;
  return [
    `target: ${report.target}`,
    `scenarios: ${report.results.length}  pass: ${count("PASS")}  fail: ${count("FAIL")}  known gaps (xfail): ${count("XFAIL")}  xpass: ${count("XPASS")}`,
    health("CSMS health before", report.healthBefore),
    health("CSMS health after", report.healthAfter),
    `result: ${exitCodeFor(report) === 0 ? "OK" : "MISMATCH"}`,
  ].join("\n");
}
