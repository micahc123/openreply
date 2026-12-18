/**
 * Rate Limiter — Unit Tests
 *
 * Tests the hourly private-reply cap enforcement using mocked Redis.
 * Assertions derive from RATE_LIMIT_MAX so they survive a change to the cap.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockGet, mockEval, mockDel } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockEval: vi.fn(),
  mockDel: vi.fn(),
}));

vi.mock("ioredis", () => {
  const MockRedis = vi.fn().mockImplementation(function (
    this: Record<string, unknown>
  ) {
    this.get = mockGet;
    this.eval = mockEval;
    this.del = mockDel;
    return this;
  });
  return { default: MockRedis };
});

vi.stubEnv("REDIS_URL", "redis://localhost:6379");

import {
  checkRateLimit,
  incrementDMCounter,
  reserveDMSlot,
  RATE_LIMIT_MAX,
  MAX_REQUEUE_ATTEMPTS,
  MIN_GAP_MS,
  MAX_QUEUE_AGE_MS,
} from "../lib/utils/rate-limiter";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("checkRateLimit", () => {
  it("should allow when count is below limit", async () => {
    mockGet.mockResolvedValue("5");

    const result = await checkRateLimit("account_123");

    expect(result.allowed).toBe(true);
    expect(result.currentCount).toBe(5);
    expect(result.remainingDMs).toBe(RATE_LIMIT_MAX - 5);
    expect(result.shouldRequeue).toBe(false);
    expect(result.shouldSkip).toBe(false);
    expect(result.reserved).toBe(false);
  });

  it("should allow when no previous count exists", async () => {
    mockGet.mockResolvedValue(null);

    const result = await checkRateLimit("account_123");

    expect(result.allowed).toBe(true);
    expect(result.currentCount).toBe(0);
    expect(result.remainingDMs).toBe(RATE_LIMIT_MAX);
  });

  it("should deny when count reaches the limit", async () => {
    mockGet.mockResolvedValue(String(RATE_LIMIT_MAX));

    const result = await checkRateLimit("account_123");

    expect(result.allowed).toBe(false);
    expect(result.shouldRequeue).toBe(true);
    expect(result.shouldSkip).toBe(false);
  });

  it("should skip after max requeue attempts", async () => {
    mockGet.mockResolvedValue(String(RATE_LIMIT_MAX));

    const result = await checkRateLimit("account_123", MAX_REQUEUE_ATTEMPTS);

    expect(result.allowed).toBe(false);
    expect(result.shouldRequeue).toBe(false);
    expect(result.shouldSkip).toBe(true);
  });
});

describe("reserveDMSlot", () => {
  it("should atomically reserve a slot when below the hourly cap", async () => {
    mockEval.mockResolvedValue([1, 5, 0]);

    const result = await reserveDMSlot("account_123");

    expect(mockEval).toHaveBeenCalledWith(
      expect.any(String),
      2,
      "rate:dm:account_123",
      "rate:dm:gap:account_123",
      RATE_LIMIT_MAX,
      3600,
      MIN_GAP_MS
    );
    expect(result.allowed).toBe(true);
    expect(result.reserved).toBe(true);
    expect(result.currentCount).toBe(5);
    expect(result.remainingDMs).toBe(RATE_LIMIT_MAX - 5);
  });

  it("should recommend requeue when the atomic reserve is denied", async () => {
    mockEval.mockResolvedValue([0, RATE_LIMIT_MAX, 20 * 60 * 1000]);

    const result = await reserveDMSlot("account_123", 0);

    expect(result.allowed).toBe(false);
    expect(result.reserved).toBe(false);
    expect(result.shouldRequeue).toBe(true);
    expect(result.shouldSkip).toBe(false);
    // waits for the window to reset, plus up to 40 min of spread
    expect(result.requeueDelayMs).toBeGreaterThanOrEqual(20 * 60 * 1000);
    expect(result.requeueDelayMs).toBeLessThan(60 * 60 * 1000);
  });

  it("spaces sends out: a gap block retries within minutes", async () => {
    mockEval.mockResolvedValue([0, 3, 45_000]);

    const result = await reserveDMSlot("account_123", 0);

    expect(result.shouldRequeue).toBe(true);
    expect(result.requeueDelayMs).toBeGreaterThanOrEqual(45_000);
    expect(result.requeueDelayMs).toBeLessThan(45_000 + 4 * 60 * 1000);
  });

  it("skips a DM that has waited longer than the queue age limit", async () => {
    mockEval.mockResolvedValue([0, RATE_LIMIT_MAX, 60_000]);

    const result = await reserveDMSlot("account_123", 5, MAX_QUEUE_AGE_MS + 1);

    expect(result.shouldRequeue).toBe(false);
    expect(result.shouldSkip).toBe(true);
  });

  it("should skip after max requeue attempts", async () => {
    mockEval.mockResolvedValue(["0", String(RATE_LIMIT_MAX), "0"]);

    const result = await reserveDMSlot("account_123", MAX_REQUEUE_ATTEMPTS);

    expect(result.allowed).toBe(false);
    expect(result.shouldRequeue).toBe(false);
    expect(result.shouldSkip).toBe(true);
  });
});

describe("incrementDMCounter", () => {
  it("should use the atomic reservation path", async () => {
    mockEval.mockResolvedValue([1, 51, 139]);

    const count = await incrementDMCounter("account_123");

    expect(mockEval).toHaveBeenCalled();
    expect(count).toBe(51);
  });
});

describe("rate limit ceiling", () => {
  // Deliberate value pins. Two accounts were suspended in Dec 2026 while
  // sending 70-80 DMs an hour after a viral reel; the cap is a human pace.
  // Fails loudly if an upstream merge restores Meta's raw 600-750/hour.
  it("caps cold DMs at 20 an hour per account", () => {
    expect(RATE_LIMIT_MAX).toBe(20);
  });

  it("keeps at least 90 s between two sends", () => {
    expect(MIN_GAP_MS).toBe(90_000);
  });

  it("still clears a viral reel's DMs within the queue age limit", () => {
    // ~700 keyword comments in a day at 20/hour = 35 h
    expect(RATE_LIMIT_MAX * (MAX_QUEUE_AGE_MS / 3_600_000)).toBeGreaterThanOrEqual(700);
  });
});
