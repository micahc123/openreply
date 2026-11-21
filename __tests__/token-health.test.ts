import { describe, it, expect, vi, beforeEach } from "vitest";

const { store, mockGet, mockSet, mockDel, mockKeys, mockCreate, mockNotify } = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    mockGet: vi.fn(async (k: string) => store.get(k) ?? null),
    mockSet: vi.fn(async (k: string, v: string, ..._a: unknown[]) => {
      const nx = _a.includes("NX");
      if (nx && store.has(k)) return null;
      store.set(k, v);
      return "OK";
    }),
    mockDel: vi.fn(async (...ks: string[]) => ks.filter((k) => store.delete(k)).length),
    mockKeys: vi.fn(async (p: string) =>
      [...store.keys()].filter((k) => k.startsWith(p.replace("*", "")))
    ),
    mockCreate: vi.fn(async () => ({})),
    mockNotify: vi.fn(async () => true),
  };
});

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ get: mockGet, set: mockSet, del: mockDel, keys: mockKeys }),
}));
vi.mock("@/lib/db/client", () => ({
  prisma: { operationalEvent: { create: mockCreate } },
}));
vi.mock("@/lib/ops/notify", () => ({ notifyTokenDead: mockNotify }));

import {
  recordTokenInvalid,
  clearTokenInvalid,
  getInvalidTokens,
  getTokenInvalid,
  isTokenInvalid,
} from "../lib/ops/token-health";

const acct = {
  instagramAccountId: "acct_1",
  username: "keithai_",
  workspaceId: "ws_1",
  message: "Error validating access token",
};

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
});

describe("dead-token detection", () => {
  it("marks the account so health can report it", async () => {
    await recordTokenInvalid(acct);
    const invalid = await getInvalidTokens();
    expect(invalid).toHaveLength(1);
    expect(invalid[0].username).toBe("keithai_");
  });

  // 578 failed sends must not become 578 identical log rows.
  it("logs one operational event per account, not one per failed send", async () => {
    await recordTokenInvalid(acct);
    await recordTokenInvalid(acct);
    await recordTokenInvalid(acct);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  // The alert should say how long it has been broken, not when it last retried.
  it("keeps the original failure time across repeats", async () => {
    await recordTokenInvalid(acct);
    const first = (await getInvalidTokens())[0].since;
    await new Promise((r) => setTimeout(r, 5));
    await recordTokenInvalid(acct);
    expect((await getInvalidTokens())[0].since).toBe(first);
  });

  it("clears on recovery so health does not stay degraded", async () => {
    await recordTokenInvalid(acct);
    expect(await getInvalidTokens()).toHaveLength(1);
    await clearTokenInvalid("acct_1");
    expect(await getInvalidTokens()).toHaveLength(0);
  });

  it("never throws if Redis is unavailable", async () => {
    mockSet.mockRejectedValueOnce(new Error("redis down"));
    await expect(recordTokenInvalid(acct)).resolves.toBeUndefined();
  });
});

describe("fail-fast probe", () => {
  it("reports a marked account as invalid", async () => {
    await recordTokenInvalid(acct);
    expect(await isTokenInvalid("acct_1")).toBe(true);
  });

  it("reports a healthy account as valid", async () => {
    expect(await isTokenInvalid("acct_never_seen")).toBe(false);
  });

  // A Redis blip must not stop every send in the system.
  it("assumes healthy when Redis is unreachable", async () => {
    mockGet.mockRejectedValueOnce(new Error("redis down"));
    expect(await isTokenInvalid("acct_1")).toBe(false);
  });
});

describe("persistent marker", () => {
  // A dead session never heals on its own. The old 3 h TTL made a quiet dead
  // account read as healthy again.
  it("is written without a TTL", async () => {
    await recordTokenInvalid(acct);
    const markerWrite = mockSet.mock.calls.find((c) => c[0] === "health:token-invalid:acct_1");
    expect(markerWrite).toBeDefined();
    expect(markerWrite!.slice(2)).not.toContain("EX");
  });

  it("exposes since-when and the reason for one account", async () => {
    await recordTokenInvalid({ ...acct, detectedBy: "probe" });
    const marker = await getTokenInvalid("acct_1");
    expect(marker).toMatchObject({ username: "keithai_", detectedBy: "probe" });
    expect(Date.parse(marker!.since)).not.toBeNaN();
    expect(await getTokenInvalid("acct_other")).toBeNull();
  });

  it("does not list its companion keys as extra dead accounts", async () => {
    await recordTokenInvalid(acct);
    expect(store.has("health:token-invalid:acct_1:notified")).toBe(true);
    expect(await getInvalidTokens()).toHaveLength(1);
  });

  it("reports whether clearing removed a real marker", async () => {
    expect(await clearTokenInvalid("acct_1")).toBe(false);
    await recordTokenInvalid(acct);
    expect(await clearTokenInvalid("acct_1")).toBe(true);
    expect(store.size).toBe(0);
  });
});

describe("dead-account alert", () => {
  it("notifies once per outage, not once per failed send", async () => {
    await recordTokenInvalid(acct);
    await recordTokenInvalid(acct);
    await recordTokenInvalid(acct);
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledWith({
      username: "keithai_",
      message: "Error validating access token",
    });
  });

  it("notifies again if the account dies again after a reconnect", async () => {
    await recordTokenInvalid(acct);
    await clearTokenInvalid("acct_1");
    await recordTokenInvalid(acct);
    expect(mockNotify).toHaveBeenCalledTimes(2);
  });
});
