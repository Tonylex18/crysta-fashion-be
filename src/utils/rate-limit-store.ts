import crypto from "crypto";
import type { ClientRateLimitInfo, Options, Store } from "express-rate-limit";
import { prisma } from "./prisma";

const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
let cleanupTimer: NodeJS.Timeout | null = null;

// Deletes expired counters now and then. Started on first use, and unref'd so it never keeps the process alive.
const startCleanup = () => {
	if (cleanupTimer) return;
	cleanupTimer = setInterval(() => {
		prisma.$executeRaw`DELETE FROM "RateLimitCounter" WHERE "resetAt" < now()`.catch((error: any) => {
			console.error("Rate-limit counter cleanup failed:", error?.message);
		});
	}, CLEANUP_INTERVAL_MS);
	cleanupTimer.unref();
};

type CounterRow = { hits: number; resetAt: Date };

/**
 * express-rate-limit store backed by Postgres (the RateLimitCounter table), so counters are shared by
 * every server instance and survive restarts. Fixed window, like the default memory store.
 * Each limiter needs its own instance with a unique name.
 */
export class PostgresRateLimitStore implements Store {
	private windowSeconds = 60;

	// Keys live in a shared table, not in this process.
	localKeys = false;

	// Lets express-rate-limit tell limiters apart when several count the same client in one request.
	readonly prefix: string;

	constructor(private readonly name: string) {
		this.prefix = `${name}:`;
	}

	init(options: Options) {
		this.windowSeconds = options.windowMs / 1000;
	}

	// The client key can be an email or IP; only its hash is stored.
	private rowKey(key: string) {
		return `${this.name}:${crypto.createHash("sha256").update(key).digest("hex")}`;
	}

	async get(key: string): Promise<ClientRateLimitInfo | undefined> {
		const rows = await prisma.$queryRaw<CounterRow[]>`
			SELECT "hits", "resetAt" FROM "RateLimitCounter"
			WHERE "key" = ${this.rowKey(key)} AND "resetAt" > now()`;
		return rows[0] ? { totalHits: rows[0].hits, resetTime: rows[0].resetAt } : undefined;
	}

	// One atomic statement: starts a new window if the old one has expired, otherwise adds a hit.
	async increment(key: string): Promise<ClientRateLimitInfo> {
		startCleanup();
		const rows = await prisma.$queryRaw<CounterRow[]>`
			INSERT INTO "RateLimitCounter" ("key", "hits", "resetAt")
			VALUES (${this.rowKey(key)}, 1, now() + make_interval(secs => ${this.windowSeconds}::double precision))
			ON CONFLICT ("key") DO UPDATE SET
				"hits" = CASE WHEN "RateLimitCounter"."resetAt" <= now() THEN 1 ELSE "RateLimitCounter"."hits" + 1 END,
				"resetAt" = CASE WHEN "RateLimitCounter"."resetAt" <= now() THEN EXCLUDED."resetAt" ELSE "RateLimitCounter"."resetAt" END
			RETURNING "hits", "resetAt"`;
		return { totalHits: rows[0].hits, resetTime: rows[0].resetAt };
	}

	// Used by skipSuccessfulRequests/skipFailedRequests. Only touches a window that is still open.
	async decrement(key: string): Promise<void> {
		await prisma.$executeRaw`
			UPDATE "RateLimitCounter" SET "hits" = "hits" - 1
			WHERE "key" = ${this.rowKey(key)} AND "hits" > 0 AND "resetAt" > now()`;
	}

	async resetKey(key: string): Promise<void> {
		await prisma.$executeRaw`DELETE FROM "RateLimitCounter" WHERE "key" = ${this.rowKey(key)}`;
	}

	async resetAll(): Promise<void> {
		await prisma.$executeRaw`DELETE FROM "RateLimitCounter" WHERE "key" LIKE ${`${this.name}:%`}`;
	}
}
