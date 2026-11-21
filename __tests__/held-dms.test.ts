import { describe, it, expect, vi, beforeEach } from "vitest";

type Row = {
  id: string;
  workspaceId: string;
  commentId: string;
  commenterId: string;
  commenterName: string | null;
  commentText: string;
  createdAt: Date;
  status: string;
  errorMessage: string | null;
  automation: { postId: string | null };
  instagramAccount: { instagramId: string; username: string };
};

const { db, mockPrisma, mockQueueAdd } = vi.hoisted(() => {
  const db = { rows: [] as Row[], sentCommentIds: new Set<string>() };
  // Enough of Prisma's where-matching for the states held-dms uses.
  const matchesHeld = (row: Row, or: Array<Record<string, unknown>>) =>
    or.some((cond) => {
      const em = (cond.errorMessage as { startsWith: string }).startsWith;
      return row.status === cond.status && (row.errorMessage ?? "").startsWith(em);
    });
  const mockPrisma = {
    dmLog: {
      findMany: vi.fn(async ({ where }: { where: { OR: Array<Record<string, unknown>> } }) =>
        db.rows
          .filter((r) => matchesHeld(r, where.OR) && !r.commentId.startsWith("reveal:"))
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      ),
      findFirst: vi.fn(async ({ where }: { where: { commentId: string } }) =>
        db.sentCommentIds.has(where.commentId) ? { id: "sent" } : null
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: { in: string[] }; OR: Array<Record<string, unknown>> };
          data: { status: string; errorMessage: string };
        }) => {
          let count = 0;
          for (const row of db.rows) {
            if (where.id.in.includes(row.id) && matchesHeld(row, where.OR)) {
              row.status = data.status;
              row.errorMessage = data.errorMessage;
              count += 1;
            }
          }
          return { count };
        }
      ),
    },
    operationalEvent: { create: vi.fn(async () => ({})) },
  };
  return { db, mockPrisma, mockQueueAdd: vi.fn(async () => ({})) };
});

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", () => ({ getDMQueue: () => ({ add: mockQueueAdd }) }));

import {
  replayHeldDms,
  HELD_DM_MESSAGE,
  EXPIRED_HELD_MESSAGE,
  REPLAYING_MESSAGE,
  DUPLICATE_HELD_MESSAGE,
} from "../lib/ops/held-dms";

const NOW = new Date("2026-11-21T12:00:00.000Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 24 * 60 * 60 * 1000);

function row(overrides: Partial<Row> & { id: string; commentId: string }): Row {
  return {
    workspaceId: "ws",
    commenterId: `user_${overrides.commentId}`,
    commenterName: "fan",
    commentText: "guide",
    createdAt: daysAgo(1),
    status: "PENDING",
    errorMessage: HELD_DM_MESSAGE,
    automation: { postId: "media_1" },
    instagramAccount: { instagramId: "ig_1", username: "keithai_" },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.rows = [];
  db.sentCommentIds = new Set();
});

describe("replayHeldDms", () => {
  it("re-queues a held comment through the normal comment path", async () => {
    db.rows = [row({ id: "r1", commentId: "c1" })];
    const result = await replayHeldDms("acct_1", NOW);

    expect(result).toEqual({ replayed: 1, expired: 0, duplicates: 0 });
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "process-comment",
      {
        instagramAccountId: "ig_1",
        commentId: "c1",
        commentText: "guide",
        commenterId: "user_c1",
        commenterName: "fan",
        mediaId: "media_1",
      },
      expect.objectContaining({ priority: expect.any(Number) })
    );
    expect(db.rows[0]).toMatchObject({ status: "PENDING", errorMessage: REPLAYING_MESSAGE });
  });

  // Meta only allows a private reply within 7 days of the comment.
  it("skips comments older than 7 days, marks them, and logs them", async () => {
    db.rows = [row({ id: "old", commentId: "c_old", createdAt: daysAgo(8) })];
    const result = await replayHeldDms("acct_1", NOW);

    expect(result).toEqual({ replayed: 0, expired: 1, duplicates: 0 });
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(db.rows[0]).toMatchObject({ status: "FAILED", errorMessage: EXPIRED_HELD_MESSAGE });
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ level: "WARNING" }),
      })
    );
  });

  it("queues one job per comment even when several campaigns held it", async () => {
    db.rows = [
      row({ id: "r1", commentId: "c1", automation: { postId: null } }),
      row({ id: "r2", commentId: "c1", automation: { postId: "media_9" } }),
    ];
    const result = await replayHeldDms("acct_1", NOW);

    expect(result.replayed).toBe(1);
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    // The post-bound row names the comment's post.
    expect((mockQueueAdd.mock.calls[0] as unknown[])[1]).toMatchObject({ mediaId: "media_9" });
  });

  it("never DMs a comment that already got a DM", async () => {
    db.rows = [row({ id: "r1", commentId: "c1" })];
    db.sentCommentIds.add("c1");
    const result = await replayHeldDms("acct_1", NOW);

    expect(result).toEqual({ replayed: 0, expired: 0, duplicates: 1 });
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(db.rows[0]).toMatchObject({ status: "SKIPPED_DEDUP", errorMessage: DUPLICATE_HELD_MESSAGE });
  });

  // A double-clicked reconnect, or the probe racing the OAuth callback.
  it("does not queue a comment twice when two replays run", async () => {
    db.rows = [row({ id: "r1", commentId: "c1" })];
    await replayHeldDms("acct_1", NOW);
    await replayHeldDms("acct_1", NOW);
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
  });

  it("also re-serves rows older code deferred or failed with a 190", async () => {
    db.rows = [
      row({
        id: "r1",
        commentId: "c1",
        errorMessage: "Deferred: Instagram token is invalid. Reconnect the account, then re-serve.",
      }),
      row({
        id: "r2",
        commentId: "c2",
        status: "FAILED",
        errorMessage: "Meta API Error 190: Error validating access token",
      }),
      // An ordinary failure is not a held DM and must stay untouched.
      row({ id: "r3", commentId: "c3", status: "FAILED", errorMessage: "Meta API Error 10: blocked" }),
    ];
    const result = await replayHeldDms("acct_1", NOW);

    expect(result.replayed).toBe(2);
    expect(db.rows.find((r) => r.id === "r3")).toMatchObject({ status: "FAILED" });
  });

  it("does nothing when nothing is held", async () => {
    expect(await replayHeldDms("acct_1", NOW)).toEqual({ replayed: 0, expired: 0, duplicates: 0 });
    expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();
  });
});
