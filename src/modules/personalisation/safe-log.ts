import logger from "../../utils/logging";

/**
 * Logs a failure with only the error's code or name. A database error message can echo the
 * query, and search terms (or anything else a shopper typed) must never reach the logs.
 */
export const logSafeFailure = (what: string, error: unknown) => {
	const e = error as { code?: unknown; name?: unknown } | null;
	logger.errors.error(`${what} failed: ${String(e?.code ?? e?.name ?? "unknown error")}`);
};
