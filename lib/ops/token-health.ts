/**
 * Dead-token detection.
 *
 * Meta invalidates a long-lived token whenever the user changes their password
 * or Meta runs a security action — independently of expiry. Every subsequent
 * send then fails with code 190 (TokenExpiredError), and the only fix is the
 * account owner re-authorising.
 *
 * Before this existed, TokenExpiredError was thrown and never handled: the
 * worker logged one more FAILED row and carried on. A dead token produced 578
 * identical failures over 36 hours with no alert, no health signal, and a
 * wasted API call per comment. The outage was invisible until someone noticed
 * DMs had stopped.
 *
 * So a 190 now: marks the account in Redis, records ONE OperationalEvent per
 * hour per account so the log shows the cause without 578 duplicates, and flips
 * /api/health to degraded so it is externally monitorable.
 *
 * The marker has NO TTL. It used to expire after 3 h, which made a dead account
 * that stopped getting comments look healthy again while it was still dead. A
 * 190 never heals by itself: only a reconnect (the OAuth callback), a later
 * successful send, or a passing live probe (lib/ops/token-probe.ts) clears it.
 * The first time an account goes dead, NOTIFY_WEBHOOK_URL is told once.
 */

import { prisma } from "@/lib/db/client";
import { getRedisConnection } from "@/lib/queue/client";
import { notifyTokenDead } from "@/lib/ops/notify";

const KEY_PREFIX = "health:token-invalid:";
/** One OperationalEvent per account per hour, not one per failed send. */
const EVENT_THROTTLE_SECONDS = 60 * 60;

export interface InvalidToken {
  instagramAccountId: string;
  username: string;
  message: string;
  since: string;
  /** What noticed it: a failed DM send, or the scheduled live probe. */
  detectedBy?: "send" | "probe";
}

export async function recordTokenInvalid(params: {
  instagramAccountId: string;
  username: string;
  workspaceId: string;
  message: string;
  detectedBy?: "send" | "probe";
}): Promise<void> {
  const redis = getRedisConnection();
  const key = `${KEY_PREFIX}${params.instagramAccountId}`;

  try {
    const existing = await redis.get(key);
    const payload: InvalidToken = {
      instagramAccountId: params.instagramAccountId,
      username: params.username,
      message: params.message,
      // Keep the ORIGINAL time so the alert shows how long it has been broken,
      // not when it last retried.
      since: existing ? (JSON.parse(existing) as InvalidToken).since : new Date().toISOString(),
      detectedBy: params.detectedBy ?? "send",
    };
    // No TTL: see the header comment. A plain SET also drops the TTL that
    // markers written by older code still carry.
    await redis.set(key, JSON.stringify(payload));

    // Tell a human once per outage, not once per failed send. NX makes this
    // atomic across concurrent worker jobs; the key is removed on recovery.
    const firstAlert = await redis.set(`${key}:notified`, "1", "NX");
    if (firstAlert) {
      await notifyTokenDead({ username: params.username, message: params.message });
    }

    // Throttle the DB event separately: the Redis key is refreshed constantly,
    // but the operational log should get one row an hour, not hundreds.
    const eventKey = `${key}:event`;
    const fresh = await redis.set(eventKey, "1", "EX", EVENT_THROTTLE_SECONDS, "NX");
    if (fresh) {
      await prisma.operationalEvent.create({
        data: {
          workspaceId: params.workspaceId,
          source: "TOKEN_REFRESH",
          level: "ERROR",
          message:
            `Instagram token for @${params.username} is INVALID — every DM is failing. ` +
            `Meta says: ${params.message}. Fix: reconnect the account in Settings. ` +
            `Do NOT click Disconnect first — that cascade-deletes campaigns and DM history.`,
          payload: { instagramAccountId: params.instagramAccountId, username: params.username },
        },
      }).catch(() => {});
    }
  } catch {
    // Never let health bookkeeping break a send path.
  }
}

/**
 * Clear the marker once the token is proven alive again (a successful send, a
 * passing probe, or a reconnect). Returns true when a marker was actually set,
 * so callers can tell "recovered" apart from "was never broken".
 */
export async function clearTokenInvalid(instagramAccountId: string): Promise<boolean> {
  try {
    const redis = getRedisConnection();
    const key = `${KEY_PREFIX}${instagramAccountId}`;
    const removed = await redis.del(key);
    await redis.del(`${key}:event`, `${key}:notified`);
    return removed > 0;
  } catch {
    return false;
  }
}

/** The marker for one account, or null when it is not known to be dead. */
export async function getTokenInvalid(
  instagramAccountId: string
): Promise<InvalidToken | null> {
  try {
    const raw = await getRedisConnection().get(`${KEY_PREFIX}${instagramAccountId}`);
    return raw ? (JSON.parse(raw) as InvalidToken) : null;
  } catch {
    return null;
  }
}

export async function getInvalidTokens(): Promise<InvalidToken[]> {
  try {
    const redis = getRedisConnection();
    const keys = await redis.keys(`${KEY_PREFIX}*`);
    const out: InvalidToken[] = [];
    for (const k of keys) {
      // Skip the ":event" / ":notified" companion keys.
      if (k.slice(KEY_PREFIX.length).includes(":")) continue;
      const raw = await redis.get(k);
      if (raw) out.push(JSON.parse(raw) as InvalidToken);
    }
    return out;
  } catch {
    return [];
  }
}

/** Is this account's token currently known-bad? */
export async function isTokenInvalid(instagramAccountId: string): Promise<boolean> {
  try {
    return (await getRedisConnection().get(`${KEY_PREFIX}${instagramAccountId}`)) !== null;
  } catch {
    // If we cannot tell, assume healthy — never block sends on a Redis blip.
    return false;
  }
}
