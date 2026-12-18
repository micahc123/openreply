/**
 * Rate Limiter
 *
 * Redis-based limiter for Instagram private replies (the cold DM sent in
 * answer to a comment).
 *
 * Meta documents 750 private replies per hour, but two of our accounts were
 * suspended in Dec 2026 right after a viral reel while sending 70-80 DMs an
 * hour (plus public replies). Volume that bursty reads as a spam bot, so the
 * cap is now a human-looking pace: at most DM_HOURLY_CAP (default 20) per
 * account per hour, and at least DM_MIN_GAP_SEC (default 90 s) between two
 * sends. Blocked DMs are requeued with jitter, so a viral reel's DMs go out
 * spread over the next day instead of in one burst. A DM still blocked after
 * MAX_QUEUE_AGE_MS (36 h) is skipped.
 */

import Redis from "ioredis";

function envInt(name: string, fallback: number): number {
  const v = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

// Pinned by __tests__/rate-limiter.test.ts.
const RATE_LIMIT_MAX = envInt("DM_HOURLY_CAP", 20);
const RATE_LIMIT_WINDOW = 3600; // 1 hour in seconds
const MIN_GAP_MS = envInt("DM_MIN_GAP_SEC", 90) * 1000;
const REQUEUE_DELAY_MS = 30 * 60 * 1000; // fallback when Redis gives no TTL
const HOURLY_JITTER_MS = 40 * 60 * 1000; // spread retries over the next window
const GAP_JITTER_MS = 4 * 60 * 1000;
const MAX_QUEUE_AGE_MS = 36 * 60 * 60 * 1000;
// Safety net only; the age limit is what normally ends a DM's retries.
const MAX_REQUEUE_ATTEMPTS = 400;

let redis: Redis | null = null;

function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(process.env.REDIS_URL!, {
      maxRetriesPerRequest: null, // required by BullMQ
    });
  }
  return redis;
}

export interface RateLimitResult {
  allowed: boolean;
  currentCount: number;
  remainingDMs: number;
  shouldRequeue: boolean;
  requeueDelayMs: number;
  shouldSkip: boolean;
  reserved: boolean;
}

// Returns {allowed, count, waitMs}. Blocks when the hourly counter is full
// (waitMs = time until the window resets) or when the last send on this
// account was less than the minimum gap ago (waitMs = rest of the gap).
const RESERVE_DM_SLOT_SCRIPT = `
local current = tonumber(redis.call("GET", KEYS[1]) or "0")
local max = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local gap = tonumber(ARGV[3])

if current >= max then
  local left = redis.call("PTTL", KEYS[1])
  return {0, current, left}
end

local gapLeft = redis.call("PTTL", KEYS[2])
if gapLeft > 0 then
  return {0, current, gapLeft}
end

local next_count = redis.call("INCR", KEYS[1])
if next_count == 1 then
  redis.call("EXPIRE", KEYS[1], ttl)
end
if gap > 0 then
  redis.call("SET", KEYS[2], "1", "PX", gap)
end

return {1, next_count, 0}
`;

function toScriptNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number.parseInt(value, 10);
  return 0;
}

function jitter(maxMs: number): number {
  return Math.floor(Math.random() * maxMs);
}

/**
 * Result for a blocked DM. `waitMs` is how long until a slot can open;
 * `hourly` says which limit blocked it (hourly cap vs minimum gap), which
 * decides how widely the retry is spread. `ageMs` is how long this DM has
 * already been waiting.
 */
function blockedResult(
  count: number,
  requeueAttempt: number,
  waitMs = REQUEUE_DELAY_MS,
  hourly = true,
  ageMs = 0
): RateLimitResult {
  if (requeueAttempt >= MAX_REQUEUE_ATTEMPTS || ageMs > MAX_QUEUE_AGE_MS) {
    return {
      allowed: false,
      currentCount: count,
      remainingDMs: 0,
      shouldRequeue: false,
      requeueDelayMs: 0,
      shouldSkip: true,
      reserved: false,
    };
  }

  const base = waitMs > 0 ? waitMs : REQUEUE_DELAY_MS;
  return {
    allowed: false,
    currentCount: count,
    remainingDMs: 0,
    shouldRequeue: true,
    requeueDelayMs: base + jitter(hourly ? HOURLY_JITTER_MS : GAP_JITTER_MS),
    shouldSkip: false,
    reserved: false,
  };
}

/**
 * Check if an Instagram account is within its DM rate limit.
 *
 * Uses a Redis counter with a 1-hour TTL per account.
 * Key pattern: `rate:dm:{instagramAccountId}`
 *
 * @param instagramAccountId - The Instagram account ID to check
 * @param requeueAttempt - How many times this job has been requeued (0 = first attempt)
 * @returns Rate limit result with action recommendations
 */
export async function checkRateLimit(
  instagramAccountId: string,
  requeueAttempt: number = 0
): Promise<RateLimitResult> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;

  const currentCount = await client.get(key);
  const count = currentCount ? parseInt(currentCount, 10) : 0;

  if (count >= RATE_LIMIT_MAX) {
    return blockedResult(count, requeueAttempt);
  }

  return {
    allowed: true,
    currentCount: count,
    remainingDMs: RATE_LIMIT_MAX - count,
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: false,
  };
}

/**
 * Atomically reserve a DM send slot for an Instagram account.
 * This is the worker-safe path; it prevents concurrent jobs from all passing
 * the rate-limit check before any of them increments the Redis counter.
 */
export async function reserveDMSlot(
  instagramAccountId: string,
  requeueAttempt: number = 0,
  ageMs: number = 0
): Promise<RateLimitResult> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;
  const gapKey = `rate:dm:gap:${instagramAccountId}`;

  const result = await client.eval(
    RESERVE_DM_SLOT_SCRIPT,
    2,
    key,
    gapKey,
    RATE_LIMIT_MAX,
    RATE_LIMIT_WINDOW,
    MIN_GAP_MS
  );
  const values = Array.isArray(result) ? result : [];
  const allowedFlag = toScriptNumber(values[0]);
  const count = toScriptNumber(values[1]);
  const waitMs = toScriptNumber(values[2]);

  if (allowedFlag !== 1) {
    return blockedResult(
      count,
      requeueAttempt,
      waitMs,
      count >= RATE_LIMIT_MAX,
      ageMs
    );
  }

  return {
    allowed: true,
    currentCount: count,
    remainingDMs: Math.max(0, RATE_LIMIT_MAX - count),
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: true,
  };
}

/**
 * Backwards-compatible helper for tests and admin scripts.
 * Prefer reserveDMSlot in workers.
 */
export async function incrementDMCounter(
  instagramAccountId: string
): Promise<number> {
  const result = await reserveDMSlot(instagramAccountId, MAX_REQUEUE_ATTEMPTS);
  return result.currentCount;
}

/**
 * Get the current DM count for an Instagram account.
 */
export async function getCurrentDMCount(
  instagramAccountId: string
): Promise<number> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;
  const count = await client.get(key);
  return count ? parseInt(count, 10) : 0;
}

/**
 * Reset the rate limiter for an account (useful for testing).
 */
export async function resetRateLimit(
  instagramAccountId: string
): Promise<void> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;
  await client.del(key);
}

// Export constants for use in tests
export {
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW,
  REQUEUE_DELAY_MS,
  MAX_REQUEUE_ATTEMPTS,
  MIN_GAP_MS,
  MAX_QUEUE_AGE_MS,
};
