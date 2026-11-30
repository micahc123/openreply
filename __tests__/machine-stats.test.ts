import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, mockMedia, mockInsights } = vi.hoisted(() => ({
  mockPrisma: {
    instagramAccount: { findMany: vi.fn() },
    automation: { findMany: vi.fn() },
    dmLog: { groupBy: vi.fn() },
    linkClick: { groupBy: vi.fn() },
    followerSnapshot: { findMany: vi.fn() },
    scheduledPost: { findMany: vi.fn() },
  },
  mockMedia: vi.fn(),
  mockInsights: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: (s: string) => `plain-${s}` }));
vi.mock("@/lib/meta/client", () => ({ getAllUserMedia: mockMedia, getMediaInsights: mockInsights }));

import { GET as getStats } from "../app/api/automations/machine/stats/route";

const KEY = "k".repeat(40);
const BASE = "https://openreply.example.com/api/automations/machine/stats";
const call = (qs = "", auth: string | null = `Bearer ${KEY}`) =>
  getStats(new NextRequest(BASE + qs, { headers: auth ? { authorization: auth } : {} }));

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.scheduledPost.findMany.mockResolvedValue([]);
  vi.unstubAllEnvs();
  vi.stubEnv("AUTOMATION_API_KEY", KEY);
  mockPrisma.instagramAccount.findMany.mockResolvedValue([
    { id: "a1", instagramId: "ig1", username: "keithai_", accessToken: "SECRET" },
  ]);
  mockPrisma.automation.findMany.mockResolvedValue([
    { id: "au1", instagramAccountId: "a1", postId: "m1", postUrl: "https://ig/p/1", keywords: ["SKILL"], matchAnyPost: false, isActive: true },
    { id: "au2", instagramAccountId: "a1", postId: null, postUrl: null, keywords: ["ANY"], matchAnyPost: true, isActive: true },
  ]);
  const d = (s: string) => new Date(s);
  mockPrisma.dmLog.groupBy.mockResolvedValue([
    { automationId: "au1", status: "SENT", _count: { _all: 5 }, _min: { createdAt: d("2026-11-01") }, _max: { createdAt: d("2026-11-03") } },
    { automationId: "au1", status: "FAILED", _count: { _all: 2 }, _min: { createdAt: d("2026-11-02") }, _max: { createdAt: d("2026-11-02") } },
    { automationId: "au2", status: "SENT", _count: { _all: 3 }, _min: { createdAt: d("2026-11-04") }, _max: { createdAt: d("2026-11-04") } },
  ]);
  mockPrisma.linkClick.groupBy.mockResolvedValue([{ automationId: "au1", _count: { _all: 4 } }]);
  mockPrisma.followerSnapshot.findMany.mockResolvedValue([
    { instagramAccountId: "a1", date: d("2026-11-01"), followersCount: 100, backfilled: false },
  ]);
});

describe("GET /api/automations/machine/stats", () => {
  it("needs the machine key", async () => {
    expect((await call("", null)).status).toBe(401);
    expect((await call("", "Bearer nope")).status).toBe(401);
    expect(mockPrisma.instagramAccount.findMany).not.toHaveBeenCalled();
  });

  it("returns DM sends, link clicks and follower snapshots per post, never the token", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("SECRET");
    const [acct] = JSON.parse(text).data;
    expect(acct.username).toBe("keithai_");
    expect(acct.posts).toEqual([
      expect.objectContaining({ mediaId: "m1", dmSends: 5, dmFailed: 2, dmTotal: 7, linkClicks: 4, firstDmAt: "2026-11-01T00:00:00.000Z", lastDmAt: "2026-11-03T00:00:00.000Z" }),
    ]);
    expect(acct.unattributed).toEqual({ dmSends: 3, dmFailed: 0, dmTotal: 3, linkClicks: 0 });
    expect(acct.followerSnapshots).toEqual([{ date: "2026-11-01", followers: 100, backfilled: false }]);
    expect(acct.media).toBeUndefined();
    expect(mockMedia).not.toHaveBeenCalled();
  });

  it("insights=1 needs one account", async () => {
    expect((await call("?insights=1")).status).toBe(400);
  });

  it("insights=1 lists media with Meta insights and keeps going past a failed item", async () => {
    mockMedia.mockResolvedValue([
      { id: "m1", timestamp: "2026-11-01T00:00:00+0000", media_type: "VIDEO", media_product_type: "REELS", caption: "hi" },
      { id: "m2", timestamp: "2026-11-02T00:00:00+0000", media_type: "IMAGE", media_product_type: "FEED" },
    ]);
    mockInsights.mockResolvedValueOnce({ views: 10, ig_reels_avg_watch_time: 4000 }).mockRejectedValueOnce(new Error("nope"));
    const res = await call("?insights=1&instagramUsername=@keithai_");
    expect(res.status).toBe(200);
    const [acct] = (await res.json()).data;
    expect(mockMedia).toHaveBeenCalledWith("plain-SECRET", 100);
    expect(mockInsights.mock.calls[0][2]).toContain("ig_reels_avg_watch_time");
    expect(mockInsights.mock.calls[1][2]).toContain("follows");
    expect(acct.media[0].insights).toEqual({ views: 10, ig_reels_avg_watch_time: 4000 });
    expect(acct.media[1]).toEqual(expect.objectContaining({ insights: null, insightsError: "nope" }));
  });

  it("insights=1 also reads published trial reels, which /me/media does not list", async () => {
    mockMedia.mockResolvedValue([
      { id: "m1", timestamp: "2026-11-01T00:00:00+0000", media_type: "VIDEO", media_product_type: "REELS", caption: "hi" },
    ]);
    mockPrisma.scheduledPost.findMany.mockResolvedValue([
      { mediaId: "t1", publishedAt: new Date("2026-11-03T00:00:00Z"), permalink: "https://ig/t1", caption: "trial" },
      { mediaId: "m1", publishedAt: new Date("2026-11-01T00:00:00Z"), permalink: null, caption: "hi" },
    ]);
    mockInsights.mockResolvedValue({ views: 5 });
    const [acct] = (await (await call("?insights=1&instagramUsername=@keithai_")).json()).data;
    expect(acct.media.map((m: { id: string }) => m.id)).toEqual(["m1", "t1"]);
    expect(acct.media[1]).toEqual(expect.objectContaining({ isTrial: true, permalink: "https://ig/t1", insights: { views: 5 } }));
    expect(acct.media[0].isTrial).toBeUndefined();
  });

  it("404s an unknown account", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue([]);
    expect((await call("?instagramUsername=nobody")).status).toBe(404);
  });
});
