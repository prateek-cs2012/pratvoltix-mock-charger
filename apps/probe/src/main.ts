#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { USAGE, UsageError, parseArgs, type SendArgs, type SuiteArgs } from "./args.js";
import { ProbeConnection, type TranscriptEntry } from "./connection.js";
import { formatFrameLine, parseFrameScript } from "./frames.js";
import { SCENARIOS, scenarioIds } from "./scenarios.js";
import { KnownGapsError, exitCodeFor, formatResult, formatSummary, parseKnownGaps, runSuite, type KnownGap } from "./suite.js";
import { SUBPROTOCOLS, TargetError, defaultHealthUrl, describeTarget, isLoopback, resolveTarget } from "./target.js";

function printEntry(entry: TranscriptEntry): void {
  process.stdout.write(`${formatFrameLine(entry.at, entry.direction, entry.text)}\n`);
}

async function* frameSource(file: string | undefined): AsyncGenerator<string> {
  if (file !== undefined) {
    yield* parseFrameScript(await readFile(file, "utf8"));
    return;
  }
  // Stream stdin so frames can be typed interactively or piped.
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    yield* parseFrameScript(line);
  }
}

async function send(args: SendArgs): Promise<number> {
  const target = resolveTarget(args.url, args.chargerId, args.subprotocol, process.env);
  process.stderr.write(`probe: ${describeTarget(target)}\n`);
  const connection = await ProbeConnection.open(target, { onEntry: printEntry });
  let first = true;
  for await (const frame of frameSource(args.file)) {
    if (!connection.isOpen) {
      process.stderr.write("probe: connection closed by CSMS; remaining frames not sent\n");
      return 1;
    }
    if (!first && args.delayMs > 0) {
      await sleep(args.delayMs);
    }
    first = false;
    connection.send(frame);
  }
  // Give the CSMS time to answer the last frames, then close.
  await connection.waitClosed(args.lingerMs);
  await connection.close();
  return 0;
}

async function suite(args: SuiteArgs): Promise<number> {
  const target = resolveTarget(args.url, args.chargerId, args.subprotocol, process.env);
  if (!args.allowRemote && !isLoopback(target.url)) {
    throw new UsageError("suite only targets a local stack (localhost / 127.x / ::1); pass --allow-remote to override");
  }
  const unbootedTarget = args.unbootedChargerId
    ? resolveTarget(args.url, args.unbootedChargerId, args.subprotocol, process.env)
    : target;
  let gaps: KnownGap[] = [];
  if (args.knownGaps) {
    gaps = parseKnownGaps(await readFile(args.knownGaps, "utf8"), scenarioIds());
  }
  let scenarios = SCENARIOS;
  if (args.only) {
    const unknown = args.only.filter((id) => !scenarioIds().includes(id));
    if (unknown.length > 0) {
      throw new UsageError(`Unknown scenario id(s): ${unknown.join(", ")}`);
    }
    scenarios = SCENARIOS.filter((scenario) => args.only?.includes(scenario.id));
  }

  process.stdout.write(`probe suite: ${describeTarget(target)}\n`);
  process.stdout.write(`known gaps: ${args.knownGaps ? `${gaps.length} from ${args.knownGaps}` : "none"}\n\n`);
  const report = await runSuite({
    target,
    unbootedTarget,
    settings: {
      replyTimeoutMs: args.replyTimeoutMs,
      quietWindowMs: args.quietWindowMs,
      oversizedBytes: args.oversizedBytes,
    },
    healthUrl: args.healthUrl ?? defaultHealthUrl(target),
    gaps,
    scenarios,
    onResult: (result) => {
      process.stdout.write(`${formatResult(result)}\n`);
      if (args.verbose) {
        for (const line of result.transcript) {
          process.stdout.write(`        ${line}\n`);
        }
      }
    },
  });
  process.stdout.write(`\n${formatSummary(report)}\n`);
  if (args.report) {
    await writeFile(args.report, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    process.stdout.write(`report: ${args.report}\n`);
  }
  return exitCodeFor(report);
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), process.env);
  switch (args.command) {
    case "help":
      process.stdout.write(`${USAGE}\n`);
      return 0;
    case "list":
      for (const scenario of SCENARIOS) {
        process.stdout.write(`${scenario.id}\n  ${scenario.title}\n`);
        for (const subprotocol of SUBPROTOCOLS) {
          process.stdout.write(`  expected (${subprotocol}): ${scenario.expected(subprotocol)}\n`);
        }
      }
      return 0;
    case "send":
      return send(args);
    default:
      return suite(args);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`probe: ${message}\n`);
    if (error instanceof UsageError) {
      process.stderr.write(`\n${USAGE}\n`);
    }
    process.exitCode = error instanceof UsageError || error instanceof TargetError || error instanceof KnownGapsError ? 2 : 1;
  },
);
