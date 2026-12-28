import { onRequestError } from "@metriquee/node/nextjs";
import type { Instrumentation } from "next";

// `next build` checks the types of every file here.
export const hook: Instrumentation.onRequestError = onRequestError;
