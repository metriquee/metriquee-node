import { messageOf, type Diagnostics } from "./diagnostics.js";
import { DEFAULT_LOG_RULES, LogRules } from "./log-rules.js";
import type { IngestClient } from "./transport.js";

const REFRESH_MS = 60_000;

/** The log levels set in the dashboard. Whatever goes wrong, the last ones stay in effect. */
export class RemoteLogRules {
  current = new LogRules(DEFAULT_LOG_RULES);

  private etag: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly stopped = new AbortController();

  constructor(
    private readonly ingest: Pick<IngestClient, "getLogConfig">,
    private readonly log: Diagnostics,
  ) {}

  start(): void {
    void this.refresh();
  }

  stop(): void {
    this.stopped.abort();
    clearTimeout(this.timer);
  }

  private async refresh(): Promise<void> {
    const { signal } = this.stopped;
    try {
      const { status, etag, body } = await this.ingest.getLogConfig(this.etag, signal);
      if (status === 200) {
        const { logLevels } = JSON.parse(body ?? "") as { logLevels?: unknown };
        if (!Array.isArray(logLevels)) throw new Error("the answer has no logLevels");
        this.current = new LogRules(logLevels);
        this.etag = etag;
      } else if (status !== 304) throw new Error(`status ${status}`);
    } catch (error) {
      if (!signal.aborted) this.log.debug(`the log levels could not be read: ${messageOf(error)}`);
    }
    if (!signal.aborted) this.timer = setTimeout(() => void this.refresh(), REFRESH_MS).unref();
  }
}
