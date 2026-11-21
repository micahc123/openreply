import { redirect } from "next/navigation";
import DashboardShell from "@/components/dashboard-shell";
import {
  describeDeadAccount,
  type DeadAccount,
} from "@/components/dead-accounts-banner";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { ensureWorkspaceForUser } from "@/lib/workspace";
import { getTokenStatus } from "@/lib/machine-api/accounts";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();

  if (!session?.user?.id) {
    redirect("/login");
  }

  const workspace = await ensureWorkspaceForUser(
    session.user.id,
    session.user.email
  );
  const accounts = await prisma.instagramAccount.findMany({
    where: { workspaceId: workspace.id },
    orderBy: { connectedAt: "desc" },
    select: { id: true, username: true, accessToken: true, tokenExpiresAt: true },
  });

  // Accounts that cannot send right now (Meta logged them out, or the token
  // expired). Reads the marker the worker's live probe and send path maintain.
  const deadAccounts: DeadAccount[] = [];
  for (const account of accounts) {
    const status = await getTokenStatus(account);
    if (status.tokenProblem) {
      deadAccounts.push({
        id: account.id,
        username: account.username,
        detail: describeDeadAccount(status.tokenProblem, status.tokenInvalidSince),
      });
    }
  }

  return (
    <DashboardShell
      workspaceName={workspace.name}
      instagramUsername={accounts[0]?.username ?? null}
      instagramAccountCount={accounts.length}
      deadAccounts={deadAccounts}
    >
      {children}
    </DashboardShell>
  );
}
