export interface DeadAccount {
  id: string;
  username: string;
  /** Short reason, e.g. "logged out by Instagram 3 days ago". */
  detail: string;
}

function ago(since: string, now: Date): string {
  const hours = Math.max(0, Math.floor((now.getTime() - Date.parse(since)) / 3_600_000));
  if (hours < 1) return "under an hour ago";
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

/**
 * Called on the server (dashboard layout) so the text is identical on server
 * and client; formatting a date in the browser would mismatch on hydration.
 */
export function describeDeadAccount(
  problem: "invalid" | "expired" | "missing",
  since: string | null,
  now: Date = new Date()
): string {
  if (problem === "expired") return "token expired";
  if (problem === "missing") return "no token stored";
  if (!since || Number.isNaN(Date.parse(since))) return "logged out by Instagram";
  return `logged out by Instagram ${ago(since, now)}`;
}

/**
 * Red banner on every dashboard page while an account cannot send. Reconnect
 * goes through the normal connect flow, which updates the existing account in
 * place (campaigns and history kept) and replays comments held while it was
 * dead. There is deliberately no Disconnect here: that cascade-deletes
 * campaigns.
 */
export default function DeadAccountsBanner({
  accounts,
}: {
  accounts: DeadAccount[];
}) {
  if (accounts.length === 0) return null;

  return (
    <div
      role="alert"
      className="mb-6 rounded border border-error/30 bg-error/10 p-4 text-sm"
    >
      <p className="font-semibold text-error">
        {accounts.length === 1
          ? "1 Instagram account can't send DMs"
          : `${accounts.length} Instagram accounts can't send DMs`}
      </p>
      <p className="mt-1 text-muted">
        New matching comments are being held and will be sent after you
        reconnect, if they are under 7 days old. Log in to Instagram as the
        account first, or pick it when Instagram asks.
      </p>
      <ul className="mt-3 space-y-2">
        {accounts.map((account) => (
          <li
            key={account.id}
            className="flex flex-wrap items-center justify-between gap-2"
          >
            <span className="text-foreground">
              @{account.username}{" "}
              <span className="text-error">· {account.detail}</span>
            </span>
            <a
              href="/api/instagram/connect?reauth=1"
              className="inline-flex items-center justify-center rounded border border-error/40 px-3 py-1.5 text-sm font-medium text-error transition-all hover:bg-error/10"
            >
              Reconnect @{account.username}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
