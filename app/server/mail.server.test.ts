import { beforeEach, describe, expect, it, vi } from "vitest";

// Only the IMAP provider runs. The other modules need secrets that the test does not have.
vi.mock("./providers/gmail.server", () => ({ createGmailProvider: vi.fn() }));
vi.mock("./providers/outlook.server", () => ({ createOutlookProvider: vi.fn() }));
vi.mock("./providers/hosted.server", () => ({ createHostedProvider: vi.fn() }));
vi.mock("./providers/demo.server", () => ({ createDemoProvider: vi.fn() }));
vi.mock("./sanitize.server", () => ({ emailDocument: vi.fn(), hasQuotedHtml: vi.fn(), sanitizeEmailHtml: vi.fn() }));
vi.mock("./db.server", () => ({ query: vi.fn(), queryOne: vi.fn() }));
vi.mock("./rate-limit.server", () => ({ rateLimit: vi.fn(async () => true) }));
vi.mock("./triage.server", () => ({ aiSortingOn: vi.fn(), categoriesFor: vi.fn() }));
vi.mock("./accounts.server", () => ({
  getAccount: vi.fn(async () => ({ id: "acc-1", email: "me@example.com", provider: "imap" })),
  listAccounts: vi.fn(async () => []),
}));
const provider = { send: vi.fn(async () => {}), getThread: vi.fn() };
vi.mock("./providers/imap.server", () => ({ createImapProvider: () => provider }));

const { rateLimit } = vi.mocked(await import("./rate-limit.server"));
const { sendMessage, unsubscribe, unsubscribeEmail, SENDS_PER_HOUR } = await import("./mail.server");

const message = { to: [{ email: "ada@example.com" }], cc: [], bcc: [], subject: "Hi", text: "Hi", html: "<p>Hi</p>", attachments: [] };

beforeEach(() => vi.clearAllMocks());

describe("send limit", () => {
  it("counts each send of the workspace in one shared limit", async () => {
    await sendMessage("user-1", "acc-1", message);
    expect(rateLimit).toHaveBeenCalledWith("send:user-1", SENDS_PER_HOUR, 3600);
    expect(provider.send).toHaveBeenCalledTimes(1);
  });

  it("does not send when the workspace sent too many messages", async () => {
    rateLimit.mockResolvedValueOnce(false);
    await expect(sendMessage("user-1", "acc-1", message)).rejects.toMatchObject({ status: 429 });
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("counts an unsubscribe email too", async () => {
    provider.getThread.mockResolvedValueOnce({
      messages: [{ id: "m1", unsubscribe: { mailto: "mailto:leave@list.example" } }],
    });
    rateLimit.mockResolvedValueOnce(false);
    await expect(unsubscribe("user-1", "acc-1", "t1", "m1")).rejects.toMatchObject({ status: 429 });
    expect(provider.send).not.toHaveBeenCalled();
  });
});

describe("unsubscribeEmail", () => {
  it("sends a fixed body to one address and keeps a short subject", () => {
    const email = unsubscribeEmail("mailto:leave@list.example?subject=unsubscribe%20list-42&body=Buy%20now");
    expect(email.to).toEqual([{ email: "leave@list.example" }]);
    expect(email.subject).toBe("unsubscribe list-42");
    expect(email.text).toBe("Unsubscribe");
    expect(email.html).toBe("<p>Unsubscribe</p>");
  });

  it("refuses more than one address", () => {
    expect(() => unsubscribeEmail("mailto:a@x.example,b@y.example")).toThrow("not valid");
    expect(() => unsubscribeEmail("mailto:a@x.example?cc=b@y.example")).toThrow("not valid");
    expect(() => unsubscribeEmail("mailto:a@x.example?to=b@y.example")).toThrow("not valid");
    expect(() => unsubscribeEmail("mailto:?subject=x")).toThrow("not valid");
  });

  it("replaces a long subject or a subject with line breaks", () => {
    expect(unsubscribeEmail(`mailto:a@x.example?subject=${"x".repeat(101)}`).subject).toBe("Unsubscribe");
    expect(unsubscribeEmail("mailto:a@x.example?subject=hi%0D%0ABcc:%20b@y.example").subject).toBe("Unsubscribe");
  });
});
