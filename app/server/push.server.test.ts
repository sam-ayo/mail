import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./env.server", () => ({ env: { appUrl: "http://localhost:5180", push: {} } }));
vi.mock("./db.server", () => ({ query: vi.fn(), queryOne: vi.fn() }));
vi.mock("./accounts.server", () => ({ listAccounts: vi.fn() }));
vi.mock("./mail.server", () => ({ providerFor: vi.fn() }));
vi.mock("./triage.server", () => ({ aiSortingOn: vi.fn(), categoriesFor: vi.fn(), senderOf: vi.fn(), sortThreads: vi.fn() }));

const { query } = vi.mocked(await import("./db.server"));
const { saveSubscription, SubscriptionTaken } = await import("./push.server");

const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/device-1", keys: { p256dh: "key", auth: "auth" } };

beforeEach(() => vi.resetAllMocks());

describe("saveSubscription", () => {
  it("changes only a subscription of the same workspace", async () => {
    query.mockResolvedValue([{ "?column?": 1 }]);
    await saveSubscription("user-a", subscription);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(/ON CONFLICT \(endpoint\) DO UPDATE SET p256dh = \$3, auth = \$4\s+WHERE push_subscriptions\.user_id = \$2/);
    expect(sql).not.toMatch(/SET user_id/);
    expect(params).toEqual([subscription.endpoint, "user-a", "key", "auth"]);
  });

  it("refuses the endpoint of another workspace", async () => {
    // The WHERE of the upsert matches no row, so the query returns nothing.
    query.mockResolvedValueOnce([]);
    await expect(saveSubscription("user-a", subscription)).rejects.toBeInstanceOf(SubscriptionTaken);
    // The mail check of the workspace does not start again.
    expect(query).toHaveBeenCalledTimes(1);
  });
});
