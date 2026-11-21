import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockPrisma,
  mockRecordTokenInvalid,
  mockClearTokenInvalid,
  mockReplayHeldDms,
  mockDecryptToken,
  mockRedisSet,
} = vi.hoisted(() => ({
  mockPrisma: { instagramAccount: { findMany: vi.fn() } },
  mockRecordTokenInvalid: vi.fn(async () => {}),
  mockClearTokenInvalid: vi.fn(async () => false),
  mockReplayHeldDms: vi.fn(async () => ({ replayed: 0, expired: 0, duplicates: 0 })),
  mockDecryptToken: vi.fn((v: string) => `plain-${v}`),
  mockRedisSet: vi.fn(async () => "OK"),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/ops/token-health", () => ({
  recordTokenInvalid: mockRecordTokenInvalid,
  clearTokenInvalid: mockClearTokenInvalid,
}));
vi.mock("@/lib/ops/held-dms", () => ({ replayHeldDms: mockReplayHeldDms }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: mockDecryptToken }));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ set: mockRedisSet, get: vi.fn() }),
}));

import { checkAllTokens, probeInstagramToken } from "../lib/ops/token-probe";

const SESSION_INVALIDATED =
  "Error validating access token: The session has been invalidated because the user changed their password or Facebook has changed the session for security reasons.";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const fetchOk = vi.fn(async () => jsonResponse(200, { id: "123" }));
const fetch190 = vi.fn(async () =>
  jsonResponse(400, {
    error: { message: SESSION_INVALIDATED, type: "OAuthException", code: 190, error_subcode: 460 },
  })
);

const accounts = [
  { id: "acct_a", workspaceId: "ws", username: "henrycreates.ai", accessToken: "enc-a" },
  { id: "acct_b", workspaceId: "ws", username: "keithai_", accessToken: "enc-b" },
];

beforeEach(() => {
  vi.clearAllMocks();
  mockClearTokenInvalid.mockResolvedValue(false);
});

describe("probeInstagramToken", () => {
  it("calls GET /me?fields=id with the token", async () => {
    await probeInstagramToken("tok", fetchOk as unknown as typeof fetch);
    const url = new URL(String((fetchOk.mock.calls[0] as unknown[])[0]));
    expect(url.host).toBe("graph.instagram.com");
    expect(url.pathname).toMatch(/\/me$/);
    expect(url.searchParams.get("fields")).toBe("id");
    expect(url.searchParams.get("access_token")).toBe("tok");
  });

  it("reports ok when Meta returns the id", async () => {
    expect(await probeInstagramToken("tok", fetchOk as unknown as typeof fetch)).toEqual({
      status: "ok",
    });
  });

  it("reports a 190 session invalidation as invalid, with Meta's reason", async () => {
    const result = await probeInstagramToken("tok", fetch190 as unknown as typeof fetch);
    expect(result).toEqual({ status: "invalid", message: SESSION_INVALIDATED });
  });

  // A rate limit or an outage says nothing about the token; never mark on it.
  it("treats rate limits, 5xx and network errors as unknown", async () => {
    const rateLimited = vi.fn(async () =>
      jsonResponse(400, { error: { message: "Application request limit reached", code: 4 } })
    );
    const outage = vi.fn(async () => new Response("bad gateway", { status: 502 }));
    const offline = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    for (const impl of [rateLimited, outage, offline]) {
      const result = await probeInstagramToken("tok", impl as unknown as typeof fetch);
      expect(result.status).toBe("unknown");
    }
  });
});

describe("checkAllTokens", () => {
  it("marks a dead account persistently and leaves the live one alone", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue(accounts);
    const fetchImpl = vi.fn(async (url: URL) =>
      url.searchParams.get("access_token") === "plain-enc-a" ? fetch190() : fetchOk()
    );

    const results = await checkAllTokens({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    });

    expect(results.map((r) => [r.username, r.status])).toEqual([
      ["henrycreates.ai", "invalid"],
      ["keithai_", "ok"],
    ]);
    expect(mockRecordTokenInvalid).toHaveBeenCalledTimes(1);
    expect(mockRecordTokenInvalid).toHaveBeenCalledWith({
      instagramAccountId: "acct_a",
      username: "henrycreates.ai",
      workspaceId: "ws",
      message: SESSION_INVALIDATED,
      detectedBy: "probe",
    });
    expect(mockRedisSet).toHaveBeenCalledWith("health:token-probe:last", expect.any(String));
  });

  it("pauses between accounts to stay polite with Meta", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue([...accounts, { ...accounts[0], id: "acct_c" }]);
    const sleep = vi.fn(async () => {});
    await checkAllTokens({ fetchImpl: fetchOk as unknown as typeof fetch, sleep, delayMs: 1500 });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1500);
  });

  it("replays held DMs when a passing probe clears a stale marker", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue([accounts[0]]);
    mockClearTokenInvalid.mockResolvedValue(true);
    await checkAllTokens({ fetchImpl: fetchOk as unknown as typeof fetch, sleep: async () => {} });
    expect(mockReplayHeldDms).toHaveBeenCalledWith("acct_a");
  });

  it("does not replay anything for an account that was never marked", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue([accounts[0]]);
    await checkAllTokens({ fetchImpl: fetchOk as unknown as typeof fetch, sleep: async () => {} });
    expect(mockReplayHeldDms).not.toHaveBeenCalled();
  });

  it("reports an undecryptable token as unknown without calling Meta", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue([accounts[0]]);
    mockDecryptToken.mockImplementationOnce(() => {
      throw new Error("bad key");
    });
    const fetchImpl = vi.fn();
    const [result] = await checkAllTokens({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    });
    expect(result.status).toBe("unknown");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mockRecordTokenInvalid).not.toHaveBeenCalled();
  });

  it("only probes the requested accounts", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue([]);
    await checkAllTokens({ accountIds: ["acct_b"], sleep: async () => {} });
    expect(mockPrisma.instagramAccount.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { accessToken: { not: "" }, id: { in: ["acct_b"] } },
      })
    );
  });
});
