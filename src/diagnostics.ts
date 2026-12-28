/** Where the SDK writes about itself. Nothing written here is ever sent to the platform. */
export interface Diagnostics {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** Writes straight to stderr, past `console`: the SDK forwards `console` and must not forward itself. */
export function stderrDiagnostics(debug: boolean): Diagnostics {
  const write = (level: string, message: string) => {
    try {
      process.stderr.write(`[metriquee] ${level}: ${message}\n`);
    } catch {
      // A closed stderr must not reach the app.
    }
  };
  return {
    debug: (message) => debug && write("debug", message),
    info: (message) => write("info", message),
    warn: (message) => write("warning", message),
    error: (message) => write("error", message),
  };
}

export function messageOf(error: unknown): string {
  try {
    return error instanceof Error ? error.message || error.name : String(error);
  } catch {
    return "unknown error";
  }
}
