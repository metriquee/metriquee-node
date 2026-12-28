import { tracingChannel, type TracingChannel } from "node:diagnostics_channel";
import { createRequire } from "node:module";
import { format, stripVTControlCharacters } from "node:util";
import type { Client } from "./client.js";
import { messageOf } from "./diagnostics.js";
import type { LogLevel } from "./events.js";
import { isErrorLike } from "./exceptions.js";
import { maskedCopy, type LogInput } from "./log-entry.js";
import { state } from "./state.js";

type Method = (this: any, ...args: any[]) => unknown;

/** `require` publishes the name, `import` the path. */
const WINSTON = /^winston$|[\\/]winston[\\/]lib[\\/]winston\.js$/;

const CONSOLE_LEVELS = {
  log: "Information",
  info: "Information",
  debug: "Debug",
  warn: "Warning",
  error: "Error",
  trace: "Trace",
} as const satisfies Record<string, LogLevel>;

const WINSTON_LEVELS: Record<string, LogLevel> = {
  fatal: "Critical",
  emerg: "Critical",
  alert: "Critical",
  crit: "Critical",
  error: "Error",
  warning: "Warning",
  warn: "Warning",
  http: "Debug",
  verbose: "Debug",
  debug: "Debug",
  silly: "Trace",
  trace: "Trace",
};

/** Collects `console`, pino and winston. The logger of NestJS is in nestjs.ts. */
export function patchLoggers(): void {
  const shared = state();
  if (shared.logsPatched) return;
  shared.logsPatched = true;
  patchConsole();
  subscribe("pino_asJson", ({ instance, arguments: args, result }) => {
    if (typeof result === "string") capturePino(instance, Number(args?.[2]), result);
  });
  // Loaded later, which is the rule: `init` runs before the app.
  subscribe("module.require", ({ id, result }) => {
    if (WINSTON.test(String(id))) patchWinston(result);
  });
  // Any path will do: the cache is one for the whole process.
  for (const [path, module] of Object.entries(createRequire(process.execPath).cache))
    if (WINSTON.test(path) && module?.loaded) patchWinston(module.exports);
}

/** Replaces methods of `target` once, whichever copy of this package comes first. */
export function patchOnce(target: object, methods: Record<string, (original: Method) => Method>): void {
  const mark = Symbol.for("metriquee.node.patched");
  if (Object.hasOwn(target, mark)) return;
  Object.defineProperty(target, mark, { value: true });
  for (const [name, wrap] of Object.entries(methods)) {
    const original = (target as Record<string, unknown>)[name];
    if (typeof original !== "function") continue;
    Object.defineProperty(target, name, {
      value: wrap(original as Method),
      writable: true,
      configurable: true,
      enumerable: Object.getOwnPropertyDescriptor(target, name)?.enumerable ?? false,
    });
  }
}

/**
 * Runs `action` for the client, if there is one that collects logs. An error in it never reaches the app,
 * and what it writes to `console`, for example in the `toString` of a logged object, is not collected.
 */
export function collectLog(action: (client: Client) => void): void {
  const { client, quiet } = state();
  if (!client?.settings.logs.enabled || quiet > 0) return;
  quietly(() => {
    try {
      action(client);
    } catch (error) {
      client.log.debug(`a log entry could not be collected: ${messageOf(error)}`);
    }
  });
}

/** Does not collect `console` meanwhile: a logger that writes there was collected itself. */
export function quietly<T>(action: () => T): T {
  const shared = state();
  shared.quiet++;
  try {
    return action();
  } finally {
    shared.quiet--;
  }
}

function patchConsole(): void {
  const wrap =
    (level: LogLevel) =>
    (original: Method): Method =>
      function (...args) {
        collectLog((client) => {
          if (!client.allowsLog(level, "console")) return;
          const message = format(...args.map((arg) => maskedCopy(arg, client.bodyRules.masker)));
          client.captureLog({
            level,
            category: "console",
            message: stripVTControlCharacters(message),
            error: args.find(isErrorLike),
          });
        });
        // `console.trace` calls `console.error`.
        return quietly(() => original.apply(this, args));
      };
  patchOnce(
    console,
    Object.fromEntries(Object.entries(CONSOLE_LEVELS).map(([name, level]) => [name, wrap(level)])),
  );
}

/** Reads the line pino wrote, so the serializers and the `redact` paths of the app are already applied. */
function capturePino(logger: any, number: number, line: string): void {
  collectLog((client) => {
    const level = pinoLevel(number);
    // Spares reading the line when no category is sent at this level.
    if (!client.allowsLog(level)) return;
    const {
      time,
      pid,
      hostname,
      level: _,
      name,
      ...properties
    } = JSON.parse(line) as Record<string, unknown>;
    const category = typeof name === "string" && name ? name : "pino";
    if (!client.allowsLog(level, category)) return;
    const message = take(properties, setting(logger, "pino.messageKey") ?? "msg");
    const error = take(properties, setting(logger, "pino.errorKey") ?? "err");
    client.captureLog({
      level,
      category,
      message: message === undefined ? "" : String(message),
      properties,
      ...serializedError(error),
    });
  });
}

const pinoSymbols = new Map<string, symbol>();

/** pino keeps its options under symbols it does not export, on the logger its children inherit from. */
function setting(logger: any, name: string): string | undefined {
  let symbol = pinoSymbols.get(name);
  // Two versions of pino have two symbols.
  if (!symbol || !(symbol in logger)) {
    for (let at = logger; at && !(symbol && symbol in logger); at = Object.getPrototypeOf(at))
      symbol = Object.getOwnPropertySymbols(at).find(({ description }) => description === name);
    if (!symbol) return undefined;
    pinoSymbols.set(name, symbol);
  }
  const value: unknown = logger[symbol];
  return typeof value === "string" ? value : undefined;
}

function pinoLevel(number: number): LogLevel {
  if (number >= 60) return "Critical";
  if (number >= 50) return "Error";
  if (number >= 40) return "Warning";
  if (number >= 30) return "Information";
  return number >= 20 ? "Debug" : "Trace";
}

function serializedError(error: unknown): Pick<LogInput, "error" | "stack"> {
  if (typeof error !== "object" || error === null) return error === undefined ? {} : { error };
  const { type, message, stack } = error as Record<string, unknown>;
  const text = stack ?? message;
  return typeof text === "string"
    ? { stack: { text, type: typeof type === "string" ? type : undefined } }
    : { error };
}

function patchWinston(winston: any): void {
  const logger = winston?.Logger?.prototype;
  if (!logger) return;
  // An entry can wait in the stream, so what belongs to the caller is noted when it is written.
  const callers = new WeakMap<object, ReturnType<Client["trace"]>>();
  let formatting: { info: any } | undefined;

  patchOnce(logger, {
    write: (original) =>
      function (info, ...rest) {
        const client = state().client;
        if (client && typeof info === "object" && info !== null) callers.set(info, client.trace());
        return original.call(this, info, ...rest);
      },
    _transform: (original) =>
      function (info, ...rest) {
        const outer = formatting;
        formatting = { info };
        try {
          return original.call(this, info, ...rest);
        } finally {
          formatting = outer;
        }
      },
    // Here the formats of the logger, which may hide something, are applied.
    push: (original) =>
      function (info, ...rest) {
        const source = formatting?.info;
        formatting = undefined;
        if (source && typeof info === "object" && info !== null)
          captureWinston(this, info, callers.get(source));
        return original.call(this, info, ...rest);
      },
  });
  const transport = winston.transports?.Console?.prototype;
  if (transport)
    patchOnce(transport, {
      log: (original) =>
        function (...args) {
          return quietly(() => original.apply(this, args));
        },
    });
}

function captureWinston(logger: any, info: any, trace: ReturnType<Client["trace"]> | undefined): void {
  collectLog((client) => {
    // The formats can change the name, for example to add a color.
    const name = String(info[Symbol.for("level")] ?? info.level);
    const level = WINSTON_LEVELS[name] ?? "Information";
    if (!client.allowsLog(level) || logger.isLevelEnabled?.(name) === false) return;
    const { level: _, message, timestamp, stack, label, ...properties } = info as Record<string, unknown>;
    const named = label ?? properties.service;
    const category = typeof named === "string" && named ? named : "winston";
    if (!client.allowsLog(level, category)) return;
    const error = [message, ...Object.values(properties)].find(isErrorLike);
    client.captureLog(
      {
        level,
        category,
        message: stripVTControlCharacters(
          typeof message === "string" ? message : format(maskedCopy(message, client.bodyRules.masker)),
        ),
        properties,
        error,
        stack: typeof stack === "string" ? { text: stack } : undefined,
      },
      trace,
    );
  });
}

function take(from: Record<string, unknown>, key: string): unknown {
  const value = from[key];
  delete from[key];
  return value;
}

function subscribe(name: string, onEnd: (message: any) => void): void {
  const ignore = () => undefined;
  const channel = tracingChannel(name) as TracingChannel<string, object>;
  channel.subscribe({ start: ignore, end: onEnd, asyncStart: ignore, asyncEnd: ignore, error: ignore });
}
