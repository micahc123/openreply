/**
 * Live token probe.
 *
 * The dead-token marker used to be set only when a DM send failed. An account
 * that got no comments (or whose comments were all webhooks we never received)
 * stayed "healthy" while Meta had already invalidated its session, and the
 * owner found out only after commenters were silently missed.
 *
 * So the worker now asks Meta directly, every 6 hours and once after boot
 * (app/api/cron/check-tokens), with the cheapest authenticated call there is:
 * GET /me?fields=id. A 190 marks the account dead (no TTL) until a reconnect;
 * a pass clears a stale marker and replays any DMs held while it was dead.
 * Network errors, rate limits and 5xx are "unknown" and change nothing.
 */

import { prisma } from "@/lib/db/client";
import { getMetaGraphApiVersion } from "@/lib/env";
import { decryptToken } from "@/lib/meta/oauth";
import { getRedisConnection } from "@/lib/queue/client";
import { clearTokenInvalid, recordTokenInvalid } from "@/lib/ops/token-health";
import { replayHeldDms } from "@/lib/ops/held-dms";

/**
 * Meta codes that mean the token itself is unusable. 190 covers password
 * changes, security resets, expiry and revoked permissions (via subcodes); 102
 * is the older "API session" variant.
 */
const AUTH_ERROR_CODES = new Set([190, 102]);

/** Pause between accounts so a sweep never bursts Meta's rate limits. */
export const PROBE_DELAY_MS = 1_500;

const LAST_PROBE_KEY = "health:token-probe:last";

export type ProbeStatus = "ok" | "invalid" | "unknown";

export interface ProbeResult {
  status: ProbeStatus;
  /** Meta's error text (never the token). Absent on "ok". */
  message?: string;
}

export async function probeInstagramToken(
  accessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<ProbeResult> {
  const url = new URL(`https://graph.instagram.com/${getMetaGraphApiVersion()}/me`);
  url.searchParams.set("fields", "id");
  url.searchParams.set("access_token", accessToken);

  try {
    const response = await fetchImpl(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await response.json().catch(() => null)) as {
      id?: string;
      error?: { code?: number; message?: string };
    } | null;

    if (response.ok && data?.id) return { status: "ok" };

    const code = data?.error?.code;
    const message = data?.error?.message ?? `HTTP ${response.status}`;
    if (code !== undefined && AUTH_ERROR_CODES.has(code)) {
      return { status: "invalid", message };
    }
    return { status: "unknown", message };
  } catch (error) {
    return {
      status: "unknown",
      message: error instanceof Error ? error.message : "Probe request failed",
    };
  }
}

export interface AccountProbe {
  instagramAccountId: string;
  username: string;
  status: ProbeStatus;
  message?: string;
}

/**
 * Probe every connected account (or just `accountIds`), one at a time with a
 * pause between them, and record what Meta says. Never throws per account.
 */
export async function checkAllTokens(
  options: {
    accountIds?: string[];
    delayMs?: number;
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<AccountProbe[]> {
  const {
    accountIds,
    delayMs = PROBE_DELAY_MS,
    fetchImpl = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;

  const accounts = await prisma.instagramAccount.findMany({
    where: {
      accessToken: { not: "" },
      ...(accountIds ? { id: { in: accountIds } } : {}),
    },
    select: { id: true, workspaceId: true, username: true, accessToken: true },
    orderBy: { connectedAt: "asc" },
  });

  const results: AccountProbe[] = [];
  for (const [index, account] of accounts.entries()) {
    if (index > 0 && delayMs > 0) await sleep(delayMs);

    let token: string;
    try {
      token = decryptToken(account.accessToken);
    } catch {
      results.push({
        instagramAccountId: account.id,
        username: account.username,
        status: "unknown",
        message: "Stored token could not be decrypted",
      });
      continue;
    }

    const probe = await probeInstagramToken(token, fetchImpl);

    if (probe.status === "invalid") {
      await recordTokenInvalid({
        instagramAccountId: account.id,
        username: account.username,
        workspaceId: account.workspaceId,
        message: probe.message ?? "Token rejected by Meta",
        detectedBy: "probe",
      });
    } else if (probe.status === "ok") {
      // A working token proves any marker is stale. If there was one, the
      // comments held meanwhile can go out now.
      if (await clearTokenInvalid(account.id)) {
        await replayHeldDms(account.id).catch((error) => {
          console.error(
            `[token-probe] Replaying held DMs for @${account.username} failed:`,
            error instanceof Error ? error.message : error
          );
        });
      }
    }

    results.push({
      instagramAccountId: account.id,
      username: account.username,
      status: probe.status,
      ...(probe.message ? { message: probe.message } : {}),
    });
  }

  try {
    await getRedisConnection().set(LAST_PROBE_KEY, new Date().toISOString());
  } catch {
    /* health bookkeeping only */
  }

  return results;
}

/** When the last full or partial probe finished, or null if never. */
export async function getLastTokenProbeAt(): Promise<string | null> {
  try {
    return await getRedisConnection().get(LAST_PROBE_KEY);
  } catch {
    return null;
  }
}
