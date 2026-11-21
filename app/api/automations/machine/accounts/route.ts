import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { requireMachineAuth } from "@/lib/machine-api/auth";
import { getTokenStatus } from "@/lib/machine-api/accounts";
import { checkAllTokens, type AccountProbe } from "@/lib/ops/token-probe";

// Live token state; never cache.
export const dynamic = "force-dynamic";
// ?verify=1 makes one throttled Meta call per account.
export const maxDuration = 300;

/**
 * GET /api/automations/machine/accounts
 *
 * Every connected Instagram account, for a script that needs to know which
 * `instagramUsername` values the upsert route will accept. Bearer-key auth
 * (AUTOMATION_API_KEY); see docs/machine-api.md. Never returns the token.
 *
 * `?verify=1` probes every token against Meta first (the same check the worker
 * runs every 6 hours), so tokenOk reflects Meta's answer right now rather than
 * the last probe or failed send. It makes one throttled call per account.
 */
export async function GET(request: NextRequest) {
  const denied = requireMachineAuth(request);
  if (denied) return denied;

  const verify = new URL(request.url).searchParams.get("verify") === "1";
  let probes: Map<string, AccountProbe> | null = null;
  let verifiedAt: string | null = null;
  if (verify) {
    const results = await checkAllTokens();
    probes = new Map(results.map((r) => [r.instagramAccountId, r]));
    verifiedAt = new Date().toISOString();
  }

  const accounts = await prisma.instagramAccount.findMany({
    select: {
      id: true,
      instagramId: true,
      username: true,
      name: true,
      workspaceId: true,
      accessToken: true,
      tokenExpiresAt: true,
      connectedAt: true,
    },
    orderBy: { connectedAt: "asc" },
  });

  const now = new Date();
  const data = await Promise.all(
    accounts.map(async (account) => {
      const { tokenProblem, tokenInvalidSince, tokenInvalidReason } =
        await getTokenStatus(account, now);
      const probe = probes?.get(account.id);
      return {
        id: account.id,
        instagramId: account.instagramId,
        username: account.username,
        name: account.name,
        workspaceId: account.workspaceId,
        tokenOk: tokenProblem === null,
        tokenProblem,
        tokenInvalidSince,
        tokenInvalidReason,
        ...(probes ? { tokenProbe: probe?.status ?? "skipped" } : {}),
        tokenExpiresAt: account.tokenExpiresAt,
        connectedAt: account.connectedAt,
      };
    })
  );

  return NextResponse.json(
    { success: true, ...(verifiedAt ? { verifiedAt } : {}), data },
    { headers: { "Cache-Control": "no-store" } }
  );
}
