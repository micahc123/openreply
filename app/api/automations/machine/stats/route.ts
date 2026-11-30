import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { requireMachineAuth } from "@/lib/machine-api/auth";
import { decryptToken } from "@/lib/meta/oauth";
import {
  getAllUserMedia,
  getMediaInsights,
  type InstagramMedia,
} from "@/lib/meta/client";

// Live numbers; never cache.
export const dynamic = "force-dynamic";
// ?insights=1 makes one Meta call per media item.
export const maxDuration = 300;

/**
 * GET /api/automations/machine/stats  (READ-ONLY, bearer-key auth like the
 * other machine routes; see docs/machine-api.md)
 *
 * Per Instagram account: the campaign outcome per post (DM sends, failed DMs,
 * tracked-link clicks, keyed by the Instagram media id the campaign is bound
 * to) and the daily follower snapshots. A script joins these onto its own
 * per-reel table (reelforge deck/insights.mjs). Never returns a token.
 *
 * Query:
 *   instagramUsername=<name>   only this account
 *   insights=1                 also list the account's media with Meta's
 *                              per-media insights (views, reach, likes,
 *                              comments, shares, saved, avg watch time).
 *                              Needs instagramUsername, so one request stays
 *                              inside the function time limit.
 *   mediaLimit=<n>             media to read with insights=1 (default 100, max 500)
 *
 * Campaigns that match any post (matchAnyPost) have no media id; their
 * numbers are reported per account under `unattributed`.
 */

const REEL_METRICS = [
  "views",
  "reach",
  "likes",
  "comments",
  "shares",
  "saved",
  "total_interactions",
  "ig_reels_avg_watch_time",
  "ig_reels_video_view_total_time",
];
const FEED_METRICS = [
  "views",
  "reach",
  "likes",
  "comments",
  "shares",
  "saved",
  "total_interactions",
  "follows",
  "profile_visits",
];

function jsonError(status: number, error: string) {
  return NextResponse.json(
    { success: false, error },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

type Counts = { dmSends: number; dmFailed: number; dmTotal: number; linkClicks: number };
const zero = (): Counts => ({ dmSends: 0, dmFailed: 0, dmTotal: 0, linkClicks: 0 });

export async function GET(request: NextRequest) {
  const denied = requireMachineAuth(request);
  if (denied) return denied;

  const params = new URL(request.url).searchParams;
  const username = params.get("instagramUsername")?.trim().replace(/^@/, "") || null;
  const withInsights = params.get("insights") === "1";
  const mediaLimit = Math.min(500, Math.max(1, Number(params.get("mediaLimit")) || 100));
  if (withInsights && !username) {
    return jsonError(400, "insights=1 needs instagramUsername (one account per request)");
  }

  const accounts = await prisma.instagramAccount.findMany({
    where: username ? { username: { equals: username, mode: "insensitive" } } : {},
    select: { id: true, instagramId: true, username: true, accessToken: true },
    orderBy: { connectedAt: "asc" },
  });
  if (username && accounts.length === 0) {
    return jsonError(404, `No connected Instagram account named ${username}`);
  }
  const accountIds = accounts.map((a) => a.id);

  const [automations, dmGroups, clickGroups, snapshots] = await Promise.all([
    prisma.automation.findMany({
      where: { instagramAccountId: { in: accountIds } },
      select: {
        id: true,
        instagramAccountId: true,
        postId: true,
        postUrl: true,
        keywords: true,
        matchAnyPost: true,
        isActive: true,
      },
    }),
    prisma.dmLog.groupBy({
      by: ["automationId", "status"],
      where: { instagramAccountId: { in: accountIds } },
      _count: { _all: true },
      _min: { createdAt: true },
      _max: { createdAt: true },
    }),
    prisma.linkClick.groupBy({
      by: ["automationId"],
      where: { instagramAccountId: { in: accountIds } },
      _count: { _all: true },
    }),
    prisma.followerSnapshot.findMany({
      where: { instagramAccountId: { in: accountIds } },
      select: { instagramAccountId: true, date: true, followersCount: true, backfilled: true },
      orderBy: { date: "asc" },
    }),
  ]);

  // per automation counts
  const perAutomation = new Map<string, Counts & { firstDmAt: Date | null; lastDmAt: Date | null }>();
  const auto = (id: string) => {
    let c = perAutomation.get(id);
    if (!c) perAutomation.set(id, (c = { ...zero(), firstDmAt: null, lastDmAt: null }));
    return c;
  };
  for (const g of dmGroups) {
    const c = auto(g.automationId);
    const n = g._count._all;
    c.dmTotal += n;
    if (g.status === "SENT") {
      c.dmSends += n;
      if (g._min.createdAt && (!c.firstDmAt || g._min.createdAt < c.firstDmAt)) c.firstDmAt = g._min.createdAt;
      if (g._max.createdAt && (!c.lastDmAt || g._max.createdAt > c.lastDmAt)) c.lastDmAt = g._max.createdAt;
    }
    if (g.status === "FAILED") c.dmFailed += n;
  }
  for (const g of clickGroups) auto(g.automationId).linkClicks += g._count._all;

  const data = [];
  for (const account of accounts) {
    const posts = new Map<
      string,
      Counts & { mediaId: string; permalink: string | null; automationIds: string[]; keywords: string[]; active: boolean; firstDmAt: string | null; lastDmAt: string | null }
    >();
    const unattributed = zero();
    for (const a of automations.filter((x) => x.instagramAccountId === account.id)) {
      const c = perAutomation.get(a.id) ?? { ...zero(), firstDmAt: null, lastDmAt: null };
      if (!a.postId || a.matchAnyPost) {
        unattributed.dmSends += c.dmSends;
        unattributed.dmFailed += c.dmFailed;
        unattributed.dmTotal += c.dmTotal;
        unattributed.linkClicks += c.linkClicks;
        continue;
      }
      let p = posts.get(a.postId);
      if (!p) {
        p = { mediaId: a.postId, permalink: a.postUrl, automationIds: [], keywords: [], active: false, ...zero(), firstDmAt: null, lastDmAt: null };
        posts.set(a.postId, p);
      }
      p.automationIds.push(a.id);
      p.keywords.push(...a.keywords);
      p.active ||= a.isActive;
      p.permalink ??= a.postUrl;
      p.dmSends += c.dmSends;
      p.dmFailed += c.dmFailed;
      p.dmTotal += c.dmTotal;
      p.linkClicks += c.linkClicks;
      const f = c.firstDmAt?.toISOString() ?? null;
      const l = c.lastDmAt?.toISOString() ?? null;
      if (f && (!p.firstDmAt || f < p.firstDmAt)) p.firstDmAt = f;
      if (l && (!p.lastDmAt || l > p.lastDmAt)) p.lastDmAt = l;
    }

    let media: unknown[] | undefined;
    let insightsError: string | undefined;
    if (withInsights) {
      try {
        // Trial reels (key "…:trial") are not listed by /me/media: read them by id.
        const trials = await prisma.scheduledPost.findMany({
          where: {
            instagramAccountId: account.id,
            status: "PUBLISHED",
            externalKey: { endsWith: ":trial" },
            mediaId: { not: null },
          },
          select: { mediaId: true, publishedAt: true, permalink: true, caption: true },
          orderBy: { publishedAt: "desc" },
          take: 100,
        });
        media = await mediaWithInsights(decryptToken(account.accessToken), mediaLimit, trials);
      } catch (error) {
        insightsError = error instanceof Error ? error.message.slice(0, 200) : "insights failed";
      }
    }

    data.push({
      username: account.username,
      instagramId: account.instagramId,
      followerSnapshots: snapshots
        .filter((s) => s.instagramAccountId === account.id)
        .map((s) => ({
          date: s.date.toISOString().slice(0, 10),
          followers: s.followersCount,
          backfilled: s.backfilled,
        })),
      posts: [...posts.values()],
      unattributed,
      ...(withInsights ? { media: media ?? [], ...(insightsError ? { insightsError } : {}) } : {}),
    });
  }

  return NextResponse.json(
    { success: true, generatedAt: new Date().toISOString(), data },
    { headers: { "Cache-Control": "no-store" } }
  );
}

type TrialPost = {
  mediaId: string | null;
  publishedAt: Date | null;
  permalink: string | null;
  caption: string;
};

async function mediaWithInsights(token: string, max: number, trials: TrialPost[] = []) {
  const list: (InstagramMedia & { isTrial?: boolean })[] = await getAllUserMedia(token, max);
  const listed = new Set(list.map((m) => m.id));
  for (const t of trials) {
    if (!t.mediaId || listed.has(t.mediaId)) continue;
    list.push({
      id: t.mediaId,
      timestamp: t.publishedAt?.toISOString() ?? "",
      permalink: t.permalink ?? undefined,
      media_type: "VIDEO",
      media_product_type: "REELS",
      caption: t.caption,
      isTrial: true,
    } as InstagramMedia & { isTrial: boolean });
  }
  const out = [];
  for (const m of list) {
    const metrics = m.media_product_type === "REELS" ? REEL_METRICS : FEED_METRICS;
    let insights: Record<string, number> | null = null;
    let error: string | undefined;
    try {
      insights = (await getMediaInsights(token, m.id, metrics)) as Record<string, number>;
    } catch (e) {
      error = e instanceof Error ? e.message.slice(0, 160) : "insights failed";
    }
    out.push({
      id: m.id,
      timestamp: m.timestamp,
      permalink: m.permalink ?? null,
      mediaProductType: m.media_product_type ?? null,
      mediaType: m.media_type,
      caption: (m.caption ?? "").slice(0, 200),
      likeCount: m.like_count ?? null,
      commentsCount: m.comments_count ?? null,
      insights,
      ...(m.isTrial ? { isTrial: true } : {}),
      ...(error ? { insightsError: error } : {}),
    });
  }
  return out;
}
