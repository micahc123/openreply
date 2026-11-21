/**
 * Held DMs: comments that arrived while an account's token was dead.
 *
 * When Meta kills a session (error 190) every DM fails, but the comment's one
 * private-reply slot is still unused, so the commenter can still be served
 * later. Those rows are kept PENDING with HELD_DM_MESSAGE instead of a final
 * FAILED, and replayed once the account is reconnected (or a live probe shows
 * the token works again).
 *
 * Rules for a replay:
 *   - Only comments younger than Meta's 7-day private-reply window. Older ones
 *     are marked FAILED with a clear reason and logged, never attempted.
 *   - One job per comment id, however many campaigns held it, and never for a
 *     comment that already got a DM from any campaign. A row is claimed with a
 *     conditional update before its job is queued, so two concurrent replays
 *     (a double-clicked reconnect, a probe racing the callback) cannot both
 *     enqueue it.
 *
 * The replayed job goes through the normal processComment path, which skips
 * anything already SENT and re-checks the token, rate limits and plan usage.
 */

import { prisma } from "@/lib/db/client";
import type { Prisma } from "@/app/generated/prisma/client";
import { getDMQueue } from "@/lib/queue/client";
import { PRIORITY_COMMENT } from "@/lib/queue/priority";

export const HELD_DM_PREFIX = "Held: Instagram token is invalid";
export const HELD_DM_MESSAGE = `${HELD_DM_PREFIX}. It will be sent automatically after the account reconnects.`;
export const REPLAYING_MESSAGE = "Replaying after reconnect";
export const EXPIRED_HELD_MESSAGE =
  "Held DM not sent: the comment is older than Meta's 7-day private-reply window.";
export const DUPLICATE_HELD_MESSAGE =
  "Held DM not replayed: this comment already got a DM.";

/** Meta only allows a private reply within 7 days of the comment. */
export const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Every state that means "never sent because the token was dead". The last two
 * are what older code left behind (a pre-send deferral, and a send that failed
 * with 190), so the first reconnect after this ships re-serves those too.
 */
const HELD_STATES: Prisma.DmLogWhereInput[] = [
  { status: "PENDING", errorMessage: { startsWith: HELD_DM_PREFIX } },
  { status: "PENDING", errorMessage: { startsWith: "Deferred: Instagram token is invalid" } },
  { status: "FAILED", errorMessage: { startsWith: "Meta API Error 190" } },
];

export interface ReplayResult {
  replayed: number;
  expired: number;
  duplicates: number;
}

export async function replayHeldDms(
  instagramAccountId: string,
  now: Date = new Date()
): Promise<ReplayResult> {
  const result: ReplayResult = { replayed: 0, expired: 0, duplicates: 0 };

  const rows = await prisma.dmLog.findMany({
    where: {
      instagramAccountId,
      OR: HELD_STATES,
      // Button-tap reveal rows are not comments and have no private-reply slot.
      NOT: { commentId: { startsWith: "reveal:" } },
    },
    select: {
      id: true,
      workspaceId: true,
      commentId: true,
      commenterId: true,
      commenterName: true,
      commentText: true,
      createdAt: true,
      automation: { select: { postId: true } },
      instagramAccount: { select: { instagramId: true, username: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  if (rows.length === 0) return result;

  const username = rows[0].instagramAccount.username;
  const workspaceId = rows[0].workspaceId;

  // The row is written when the comment reaches us, so createdAt is the
  // comment's age as far as we know it.
  const cutoff = now.getTime() - PRIVATE_REPLY_WINDOW_MS;
  const expired = rows.filter((row) => row.createdAt.getTime() < cutoff);
  if (expired.length > 0) {
    await prisma.dmLog.updateMany({
      where: { id: { in: expired.map((row) => row.id) }, OR: HELD_STATES },
      data: { status: "FAILED", errorMessage: EXPIRED_HELD_MESSAGE },
    });
    result.expired = new Set(expired.map((row) => row.commentId)).size;
    console.log(
      `[held-dms] @${username}: skipped ${result.expired} held comment(s) older than 7 days`
    );
  }

  const byComment = new Map<string, typeof rows>();
  for (const row of rows) {
    if (row.createdAt.getTime() < cutoff) continue;
    byComment.set(row.commentId, [...(byComment.get(row.commentId) ?? []), row]);
  }

  for (const [commentId, group] of byComment) {
    const ids = group.map((row) => row.id);

    const alreadySent = await prisma.dmLog.findFirst({
      where: { commentId, status: "SENT" },
      select: { id: true },
    });
    if (alreadySent) {
      await prisma.dmLog.updateMany({
        where: { id: { in: ids }, OR: HELD_STATES },
        data: { status: "SKIPPED_DEDUP", errorMessage: DUPLICATE_HELD_MESSAGE },
      });
      result.duplicates += 1;
      continue;
    }

    const claimed = await prisma.dmLog.updateMany({
      where: { id: { in: ids }, OR: HELD_STATES },
      data: { status: "PENDING", errorMessage: REPLAYING_MESSAGE },
    });
    if (claimed.count === 0) continue; // another replay got here first

    const first = group[0];
    // processComment finds campaigns by the comment's post. Any held row bound
    // to a post names it; any-post campaigns match whatever is passed.
    const mediaId = group.find((row) => row.automation.postId)?.automation.postId ?? "";
    await getDMQueue().add(
      "process-comment",
      {
        instagramAccountId: first.instagramAccount.instagramId,
        commentId,
        commentText: first.commentText,
        commenterId: first.commenterId,
        commenterName: first.commenterName ?? undefined,
        mediaId,
      },
      { priority: PRIORITY_COMMENT }
    );
    result.replayed += 1;
  }

  if (result.replayed + result.expired + result.duplicates > 0) {
    console.log(
      `[held-dms] @${username}: replayed ${result.replayed}, ` +
        `expired ${result.expired}, already-sent ${result.duplicates}`
    );
    await prisma.operationalEvent
      .create({
        data: {
          workspaceId,
          source: "SYSTEM",
          level: result.expired > 0 ? "WARNING" : "INFO",
          message:
            `Held DMs for @${username}: ${result.replayed} re-queued after reconnect, ` +
            `${result.expired} too old to send (over 7 days), ` +
            `${result.duplicates} already DM'd.`,
          payload: { instagramAccountId, ...result },
        },
      })
      .catch(() => {});
  }

  return result;
}
