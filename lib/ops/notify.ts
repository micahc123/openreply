/**
 * Optional push alert for a dead Instagram account.
 *
 * Set NOTIFY_WEBHOOK_URL to any endpoint that accepts a plain-text POST, e.g.
 * an ntfy.sh topic (https://ntfy.sh/<your-secret-topic>). token-health calls
 * this once per outage, when an account first goes dead, so the owner hears
 * about it before commenters notice their DMs never came.
 *
 * Never throws and never sends the token: only the username and Meta's error
 * text leave the process.
 */

import { getBaseUrl } from "@/lib/env";

const TIMEOUT_MS = 5_000;

export async function notifyTokenDead(
  params: { username: string; message: string },
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  const url = process.env.NOTIFY_WEBHOOK_URL?.trim();
  if (!url) return false;

  const body =
    `@${params.username}'s Instagram session is dead, so OpenReply cannot DM for it. ` +
    `Comments are being held and will be sent after you reconnect: ${getBaseUrl()}/dashboard ` +
    `(Meta said: ${params.message.slice(0, 200)})`;

  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        // Read by ntfy; ignored by plain webhooks.
        Title: "OpenReply: Instagram account needs reconnecting",
        Tags: "warning",
        Click: `${getBaseUrl()}/dashboard`,
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error(`[notify] Webhook returned ${response.status}`);
      return false;
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error(`[notify] Webhook request failed: ${message}`);
    return false;
  }
}
