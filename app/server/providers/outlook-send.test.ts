import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Outlook send has steps: attach the files to the draft, then send it.
// A failure must leave the mailbox as it was, so a new try does not attach the
// files two times or leave an extra draft. The fake is the Microsoft Graph API.

vi.mock("../oauth/tokens.server", () => ({
  createTokenSource: () => ({ get: async () => "token", refresh: async () => {} }),
}));
vi.mock("../accounts.server", () => ({ setAccountStatus: vi.fn(), accountWorks: vi.fn() }));

const { createOutlookProvider } = await import("./outlook.server");
const provider = createOutlookProvider({ id: "acc-1", email: "me@example.com" } as never);

/** A fake mailbox. Each send fails until `failSends` is 0. 400 is not tried again by the provider. */
function graph(failSends: number) {
  const drafts = new Map<string, Map<string, string>>(); // draft ID -> attachment ID -> name
  const sent: { id: string; attachments: string[] }[] = [];
  let next = 1;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = url.replace("https://graph.microsoft.com/v1.0/me", "").split("?")[0];
      const method = init.method ?? "GET";
      let m: RegExpMatchArray | null;
      if (method === "POST" && path === "/messages") {
        const id = `draft-${next++}`;
        drafts.set(id, new Map());
        return Response.json({ id });
      }
      if ((m = path.match(/^\/messages\/([^/]+)\/attachments$/))) {
        const id = `att-${next++}`;
        drafts.get(m[1])!.set(id, JSON.parse(String(init.body)).name);
        return Response.json({ id }, { status: 201 });
      }
      if ((m = path.match(/^\/messages\/([^/]+)\/attachments\/([^/]+)$/)) && method === "DELETE") {
        drafts.get(m[1])?.delete(m[2]);
        return new Response(null, { status: 204 });
      }
      if ((m = path.match(/^\/messages\/([^/]+)\/send$/))) {
        if (failSends > 0) {
          failSends--;
          return Response.json({ error: { message: "The message is too large" } }, { status: 400 });
        }
        sent.push({ id: m[1], attachments: [...drafts.get(m[1])!.values()] });
        drafts.delete(m[1]);
        return new Response(null, { status: 202 });
      }
      const id = decodeURIComponent(path.split("/")[2] ?? "");
      if (!drafts.has(id)) return Response.json({ error: { message: "Not found" } }, { status: 404 });
      if (method === "DELETE") {
        drafts.delete(id);
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH") return Response.json({});
      return Response.json({ isDraft: true });
    }),
  );
  return { drafts, sent };
}

const message = {
  to: [{ email: "bob@example.net" }],
  cc: [],
  bcc: [],
  subject: "Report",
  text: "Hi",
  html: "<p>Hi</p>",
  attachments: [{ filename: "report.pdf", contentType: "application/pdf", content: Buffer.from("%PDF") }],
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Outlook send that fails, then a new try", () => {
  it("a saved draft gets its files one time", async () => {
    const mailbox = graph(1);
    mailbox.drafts.set("d1", new Map());
    await expect(provider.send(message as never, { draftId: "d1" })).rejects.toThrow("too large");
    expect([...mailbox.drafts.get("d1")!.values()]).toEqual([]);
    await provider.send(message as never, { draftId: "d1" });
    expect(mailbox.sent).toEqual([{ id: "d1", attachments: ["report.pdf"] }]);
  });

  it("a new message with files leaves no draft behind", async () => {
    const mailbox = graph(1);
    await expect(provider.send(message as never)).rejects.toThrow("too large");
    expect([...mailbox.drafts.keys()]).toEqual([]);
    await provider.send(message as never);
    expect(mailbox.sent.map((s) => s.attachments)).toEqual([["report.pdf"]]);
    expect([...mailbox.drafts.keys()]).toEqual([]);
  });
});
