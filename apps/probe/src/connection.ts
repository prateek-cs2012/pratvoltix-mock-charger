import WebSocket from "ws";
import { abbreviate, describeFrame, inspectFrame, type FrameDirection, type InspectedFrame } from "./frames.js";
import type { ProbeTarget } from "./target.js";

export interface TranscriptEntry {
  at: Date;
  direction: FrameDirection;
  /** Raw frame for sent/received, a short note for events. */
  text: string;
}

export interface ReceivedFrame {
  at: Date;
  raw: string;
  frame: InspectedFrame;
}

export interface CloseInfo {
  code: number;
  reason: string;
}

export type WaitResult =
  | { type: "frame"; received: ReceivedFrame }
  | { type: "timeout" }
  | { type: "closed"; close: CloseInfo };

export interface ProbeConnectionOptions {
  /** Subprotocols to offer. Defaults to the target's. */
  protocols?: string[];
  handshakeTimeoutMs?: number;
  /** Called for every transcript entry as it happens (live printing). */
  onEntry?: (entry: TranscriptEntry) => void;
}

interface Waiter {
  predicate: (received: ReceivedFrame) => boolean;
  resolve: (result: WaitResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * A raw OCPP-J WebSocket. It never answers, validates or rewrites anything: it sends strings verbatim
 * and records what comes back, with timestamps.
 */
export class ProbeConnection {
  readonly transcript: TranscriptEntry[] = [];
  private readonly unread: ReceivedFrame[] = [];
  private readonly waiters = new Set<Waiter>();
  private closeInfo: CloseInfo | undefined;

  private constructor(
    private readonly socket: WebSocket,
    private readonly onEntry?: (entry: TranscriptEntry) => void,
  ) {}

  static open(target: ProbeTarget, options: ProbeConnectionOptions = {}): Promise<ProbeConnection> {
    const headers: Record<string, string> = {};
    if (target.authorization) {
      headers.Authorization = target.authorization;
    }
    const socket = new WebSocket(target.url, options.protocols ?? [target.subprotocol], {
      headers,
      handshakeTimeout: options.handshakeTimeoutMs ?? 10_000,
      perMessageDeflate: false,
    });
    const connection = new ProbeConnection(socket, options.onEntry);

    socket.on("message", (data, isBinary) => {
      const raw = isBinary ? `<binary ${rawLength(data)} bytes>` : rawText(data);
      connection.receive(raw);
    });
    socket.on("close", (code, reason) => {
      connection.closeInfo = { code, reason: reason.toString("utf8") };
      connection.record("event", `closed code=${code}${reason.length > 0 ? ` reason=${reason.toString("utf8")}` : ""}`);
      for (const waiter of connection.waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve({ type: "closed", close: connection.closeInfo });
      }
      connection.waiters.clear();
    });

    return new Promise((resolve, reject) => {
      const onError = (error: Error) => reject(new Error(`Connection failed: ${error.message}`));
      socket.once("error", onError);
      socket.once("open", () => {
        socket.off("error", onError);
        // Later socket errors surface as a close; keep them from becoming unhandled.
        socket.on("error", (error) => connection.record("event", `socket error: ${error.message}`));
        connection.record("event", `connected subprotocol=${socket.protocol || "(none)"}`);
        resolve(connection);
      });
    });
  }

  get isOpen(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  get closed(): CloseInfo | undefined {
    return this.closeInfo;
  }

  get protocol(): string {
    return this.socket.protocol;
  }

  /** Send a frame exactly as given. */
  send(raw: string): void {
    this.record("sent", raw);
    this.socket.send(raw);
  }

  /** Wait for the first unread frame that matches; matched frames are consumed, others stay unread. */
  next(predicate: (received: ReceivedFrame) => boolean, timeoutMs: number): Promise<WaitResult> {
    const index = this.unread.findIndex(predicate);
    if (index >= 0) {
      const [received] = this.unread.splice(index, 1);
      return Promise.resolve({ type: "frame", received: received as ReceivedFrame });
    }
    if (this.closeInfo) {
      return Promise.resolve({ type: "closed", close: this.closeInfo });
    }
    return new Promise((resolve) => {
      const waiter: Waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          resolve({ type: "timeout" });
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  /** The CALLRESULT / CALLERROR (or malformed reply) carrying this unique id. */
  response(uniqueId: string, timeoutMs: number): Promise<WaitResult> {
    return this.next((received) => received.frame.kind !== "CALL" && received.frame.uniqueId === uniqueId, timeoutMs);
  }

  /** Any reply that is not a CSMS-initiated CALL. */
  anyReply(timeoutMs: number): Promise<WaitResult> {
    return this.next((received) => received.frame.kind !== "CALL", timeoutMs);
  }

  /** Wait for the socket to close; undefined if it is still open after the timeout. */
  waitClosed(timeoutMs: number): Promise<CloseInfo | undefined> {
    if (this.closeInfo) {
      return Promise.resolve(this.closeInfo);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.socket.off("close", onClose);
        resolve(undefined);
      }, timeoutMs);
      const onClose = () => {
        clearTimeout(timer);
        resolve(this.closeInfo);
      };
      this.socket.once("close", onClose);
    });
  }

  close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.socket.terminate();
        resolve();
      }, 2_000);
      this.socket.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      this.socket.close(1000);
    });
  }

  private receive(raw: string): void {
    this.record("received", raw);
    const received: ReceivedFrame = { at: new Date(), raw, frame: inspectFrame(raw) };
    for (const waiter of this.waiters) {
      if (waiter.predicate(received)) {
        this.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve({ type: "frame", received });
        return;
      }
    }
    this.unread.push(received);
  }

  private record(direction: FrameDirection, text: string): void {
    const entry: TranscriptEntry = { at: new Date(), direction, text };
    this.transcript.push(entry);
    this.onEntry?.(entry);
  }
}

function rawText(data: WebSocket.RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return data.toString("utf8");
}

function rawLength(data: WebSocket.RawData): number {
  if (Array.isArray(data)) {
    return data.reduce((sum, chunk) => sum + chunk.length, 0);
  }
  return data instanceof ArrayBuffer ? data.byteLength : data.length;
}

/** One-line summary of a wait result for expected/actual reports. */
export function describeWait(result: WaitResult): string {
  switch (result.type) {
    case "frame":
      return describeFrame(result.received.frame);
    case "timeout":
      return "no reply";
    default:
      return `connection closed (code ${result.close.code})`;
  }
}

export function transcriptText(entry: TranscriptEntry, max = 512): string {
  return entry.direction === "event" ? entry.text : abbreviate(entry.text, max);
}
