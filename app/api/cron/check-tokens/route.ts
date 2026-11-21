import { NextRequest, NextResponse } from "next/server";
import { checkAllTokens } from "@/lib/ops/token-probe";

// Live Meta calls; never cache.
export const dynamic = "force-dynamic";
// One throttled call per account; leave room for a few dozen accounts.
export const maxDuration = 300;

/**
 * GET /api/cron/check-tokens
 *
 * Probes every connected account's token against Meta so a session Meta has
 * invalidated is caught even when no DM has failed yet. Pinged by the worker
 * every 6 hours (lib/ops/cron-ping.ts). See lib/ops/token-probe.ts.
 */
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET || process.env.NEXTAUTH_SECRET;

  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const results = await checkAllTokens();

  return NextResponse.json({
    success: true,
    data: {
      totalProcessed: results.length,
      invalid: results.filter((r) => r.status === "invalid").length,
      unknown: results.filter((r) => r.status === "unknown").length,
      results,
    },
  });
}
