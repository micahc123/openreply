import { describe, it, expect, vi, beforeEach } from "vitest";
import { notifyTokenDead } from "../lib/ops/notify";
import { describeDeadAccount } from "../components/dead-accounts-banner";

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("NEXTAUTH_URL", "https://openreply.example.com");
});

describe("notifyTokenDead", () => {
  it("does nothing when NOTIFY_WEBHOOK_URL is unset", async () => {
    vi.stubEnv("NOTIFY_WEBHOOK_URL", "");
    const fetchImpl = vi.fn();
    expect(
      await notifyTokenDead({ username: "keithai_", message: "x" }, fetchImpl as unknown as typeof fetch)
    ).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("POSTs a short plain-text message naming the account and the fix", async () => {
    vi.stubEnv("NOTIFY_WEBHOOK_URL", "https://ntfy.sh/my-topic");
    const fetchImpl = vi.fn(async () => new Response("ok"));
    const sent = await notifyTokenDead(
      { username: "keithai_", message: "The session has been invalidated" },
      fetchImpl as unknown as typeof fetch
    );

    expect(sent).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://ntfy.sh/my-topic");
    expect(init.method).toBe("POST");
    expect(String(init.body)).toContain("@keithai_");
    expect(String(init.body)).toContain("https://openreply.example.com/dashboard");
  });

  it("never throws when the webhook is down", async () => {
    vi.stubEnv("NOTIFY_WEBHOOK_URL", "https://ntfy.sh/my-topic");
    const fetchImpl = vi.fn(async () => {
      throw new Error("ENOTFOUND");
    });
    await expect(
      notifyTokenDead({ username: "a", message: "b" }, fetchImpl as unknown as typeof fetch)
    ).resolves.toBe(false);
  });
});

describe("describeDeadAccount", () => {
  const now = new Date("2026-11-21T12:00:00.000Z");

  it("says how long Instagram has had the account logged out", () => {
    expect(describeDeadAccount("invalid", "2026-11-21T09:00:00.000Z", now)).toBe(
      "logged out by Instagram 3 hours ago"
    );
    expect(describeDeadAccount("invalid", "2026-11-18T12:00:00.000Z", now)).toBe(
      "logged out by Instagram 3 days ago"
    );
  });

  it("covers expired and unknown-time cases", () => {
    expect(describeDeadAccount("expired", null, now)).toBe("token expired");
    expect(describeDeadAccount("invalid", null, now)).toBe("logged out by Instagram");
  });
});
