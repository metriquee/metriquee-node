import { randomUUID } from "node:crypto";
import { messageOf, type Diagnostics } from "./diagnostics.js";
import { EVENT_KINDS, type EventKind, type EventLists } from "./events.js";
import type { Transport, TransportResponse } from "./transport.js";
import { SDK } from "./version.js";

export interface SenderOptions {
  batchSize: number;
  flushIntervalMs: number;
  maxQueueSize: number;
  maxPayloadBytes: number;
  environment: string;
  release: string;
  host: string;
}

const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const PAUSE_MIN_MS = 30_000;
const PAUSE_MAX_MS = 5 * 60_000;
/** Room for the fields around the events. */
const ENVELOPE_BYTES = 1_024;

/** An event as JSON: written once, whatever the number of splits and retries. */
interface Item {
  kind: EventKind;
  json: string;
  bytes: number;
}

/** One request. It keeps its id and its events until it is accepted or rejected. */
interface Batch {
  json: Buffer;
  count: number;
  dropped: number;
}

type Outcome = "accepted" | "rejected" | "failed";

class Aborted extends Error {}

/**
 * Sends events in the background. An event waits in a queue in memory and leaves with a batch, when there
 * are enough of them or when the interval passes. Temporary failures are tried three times, then sending
 * pauses, longer every time. Nothing here makes the app wait, throws into it or keeps the process alive.
 */
export class Sender {
  // The oldest event in `queue` is at `head`; the ones before it are gone.
  private head = 0;
  private queue: { kind: EventKind; event: unknown }[] = [];
  // Taken from the queue and not sent yet, in order.
  private readonly unsent: Batch[] = [];
  private dropped = 0;
  private pauses = 0;
  private pausedUntil = 0;
  private unauthorizedLogged = false;
  private wake: (() => void) | undefined;
  private readonly abort = new AbortController();
  private loop: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly options: SenderOptions,
    private readonly transport: Transport,
    private readonly log: Diagnostics,
    private readonly random: () => number = Math.random,
  ) {}

  start(): void {
    this.loop ??= this.run();
  }

  enqueue<K extends EventKind>(kind: K, event: EventLists[K]): void {
    this.queue.push({ kind, event });
    // Full: the oldest go, so that the newest, the most useful once the platform is back, stay. Removing
    // them in blocks keeps this cheap while the queue stays full.
    const extra = this.queue.length - this.head - this.options.maxQueueSize;
    if (extra > 0) {
      this.head += extra;
      this.dropped += extra;
      this.compact();
    }
    if (this.queued >= this.options.batchSize) this.wake?.();
  }

  /** Stops the loop and sends what is left, once: one attempt for each batch, up to the first failure. */
  stop(): Promise<void> {
    this.stopping ??= (async () => {
      this.abort.abort();
      await this.loop;
      await this.drain(new AbortController().signal, true);
    })();
    return this.stopping;
  }

  /**
   * Everything that is waiting, as request bodies, for the moment the process ends. Empty while sending is
   * paused: the platform is unreachable and waiting for it would only delay the exit.
   */
  takeRemaining(): Buffer[] {
    if (this.pausedUntil > Date.now()) return [];
    while (this.takeBatch());
    return this.unsent.splice(0).map((batch) => batch.json);
  }

  private get queued(): number {
    return this.queue.length - this.head;
  }

  private compact(): void {
    if (this.head > 1_024 && this.head * 2 > this.queue.length) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
  }

  private async run(): Promise<void> {
    const signal = this.abort.signal;
    while (!signal.aborted) {
      try {
        const pause = this.pausedUntil - Date.now();
        if (pause > 0) await sleep(pause, signal);
        else await this.batchReady(signal);
        await this.drain(signal, false);
      } catch (error) {
        if (signal.aborted) return;
        // The loop must survive anything; what is unsent stays for the next round.
        this.log.error(`sending failed: ${messageOf(error)}; trying again on the next flush`);
      }
    }
  }

  // Resolves when a full batch waits, or after the interval.
  private async batchReady(signal: AbortSignal): Promise<void> {
    if (this.queued >= this.options.batchSize) return;
    const waiting = new AbortController();
    this.wake = () => waiting.abort();
    try {
      await sleep(this.options.flushIntervalMs, AbortSignal.any([signal, waiting.signal]));
    } catch (error) {
      if (signal.aborted) throw error;
    } finally {
      this.wake = undefined;
    }
  }

  private async drain(signal: AbortSignal, final: boolean): Promise<void> {
    while (this.unsent.length > 0 || this.takeBatch()) {
      const batch = this.unsent[0]!;
      const outcome = await this.sendWithRetry(batch, final ? 1 : MAX_ATTEMPTS, signal);
      if (outcome === "failed") {
        if (!final) this.pause();
        return;
      }
      this.unsent.shift();
      if (outcome === "accepted") {
        this.dropped -= batch.dropped;
        if (this.pauses > 0) this.log.info("the platform is reachable again; sending resumed");
        this.pauses = 0;
      }
    }
  }

  private pause(): void {
    const duration = Math.min(PAUSE_MAX_MS, PAUSE_MIN_MS * 2 ** Math.min(this.pauses, 10));
    this.pauses++;
    this.pausedUntil = Date.now() + duration;
    const waiting = this.queued + this.unsent.reduce((sum, batch) => sum + batch.count, 0);
    this.log.warn(
      `the platform is unreachable; sending pauses for ${duration / 1000} s ` +
        `(${waiting} event(s) waiting, at most ${this.options.maxQueueSize} kept)`,
    );
  }

  private async sendWithRetry(batch: Batch, attempts: number, signal: AbortSignal): Promise<Outcome> {
    for (let attempt = 1; ; attempt++) {
      let response: TransportResponse | undefined;
      let failure: string;
      try {
        response = await this.transport(batch.json, signal);
        if (response.status >= 200 && response.status < 300) {
          this.unauthorizedLogged = false;
          return "accepted";
        }
        if (!isTransient(response.status)) {
          this.logRejected(response.status, batch);
          return "rejected";
        }
        failure = `HTTP ${response.status}`;
      } catch (error) {
        if (signal.aborted) throw new Aborted();
        failure = messageOf(error);
      }

      if (attempt >= attempts) {
        this.log.warn(`a batch of ${batch.count} event(s) not sent after ${attempt} attempt(s): ${failure}`);
        return "failed";
      }
      const delay = retryAfter(response?.retryAfter) ?? this.backoff(attempt);
      // A server that asks for a long wait gets it as a pause.
      if (delay > PAUSE_MAX_MS) return "failed";
      this.log.debug(`sending failed (${failure}); attempt ${attempt + 1} in ${Math.round(delay)} ms`);
      await sleep(delay, signal);
    }
  }

  private logRejected(status: number, batch: Batch): void {
    if (status !== 401) {
      this.log.warn(
        `the platform rejected a batch of ${batch.count} event(s) with HTTP ${status}; it is not sent again`,
      );
      return;
    }
    // Once until a batch is accepted: every batch fails the same way.
    if (this.unauthorizedLogged) return;
    this.unauthorizedLogged = true;
    this.log.error(
      "the platform rejected the ingest key (401). Check connectionString; batches are dropped until it is fixed",
    );
  }

  private backoff(attempt: number): number {
    const base = RETRY_BASE_MS * 2 ** (attempt - 1);
    return Math.min(base + this.random() * 0.5 * base, RETRY_MAX_MS);
  }

  // Moves up to one batch of events from the queue to `unsent`, as several batches when they are large.
  private takeBatch(): boolean {
    while (this.queued > 0) {
      const taken = this.queue.slice(this.head, this.head + this.options.batchSize);
      this.head += taken.length;
      if (this.queued === 0) {
        this.queue = [];
        this.head = 0;
      }
      this.compact();

      const items = taken.flatMap(({ kind, event }) => this.serialize(kind, event));
      if (items.length === 0) continue;
      // The number of dropped events goes with the first batch and is subtracted once that is accepted.
      const parts = this.split(items);
      this.unsent.push(...parts.map((part, i) => this.build(part, i === 0 ? this.dropped : 0)));
      return true;
    }
    return false;
  }

  private serialize(kind: EventKind, event: unknown): Item[] {
    try {
      const json = JSON.stringify(event);
      return [{ kind, json, bytes: Buffer.byteLength(json) + 1 }];
    } catch (error) {
      // One bad event must not take its batch with it.
      this.log.warn(`an event could not be written as JSON and is dropped: ${messageOf(error)}`);
      return [];
    }
  }

  private split(items: Item[]): Item[][] {
    const size = items.reduce((sum, item) => sum + item.bytes, 0) + ENVELOPE_BYTES;
    if (items.length <= 1 || size <= this.options.maxPayloadBytes) return [items];
    const middle = Math.floor(items.length / 2);
    return [...this.split(items.slice(0, middle)), ...this.split(items.slice(middle))];
  }

  private build(items: Item[], dropped: number): Batch {
    const { environment, release, host } = this.options;
    const envelope = JSON.stringify({
      batchId: randomUUID(),
      flushedAt: new Date().toISOString(),
      sdk: SDK,
      environment,
      release,
      host,
      ...(dropped > 0 ? { droppedEvents: dropped } : {}),
    });
    const lists = EVENT_KINDS.map((kind) => {
      const events = items.filter((item) => item.kind === kind).map((item) => item.json);
      return `"${kind}":[${events.join(",")}]`;
    });
    return {
      json: Buffer.from(`${envelope.slice(0, -1)},${lists.join(",")}}`),
      count: items.length,
      dropped,
    };
  }
}

function isTransient(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** `Retry-After` as milliseconds: seconds or a date, undefined when missing or malformed. */
function retryAfter(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const wait = /^\s*-?\d+\s*$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(wait) ? undefined : Math.max(0, wait);
}

/** Never keeps the process alive. Rejects as soon as the signal aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Aborted());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Aborted());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
