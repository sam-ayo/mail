import type { MessageStructureObject } from "imapflow";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/accounts.server", () => ({ accountWorks: vi.fn(), setAccountStatus: vi.fn() }));

// A synthetic mailbox. Each message has a body structure and the raw bytes of its parts.
interface FakeMessage {
  uid: number;
  subject: string;
  bodyStructure: MessageStructureObject;
  parts: Record<string, string>;
}
const mailbox: { messages: FakeMessage[] } = { messages: [] };
const fetches: { range: string; query: Record<string, unknown> }[] = [];
let failPreviewFetch = false;

vi.mock("imapflow", () => ({
  ImapFlow: class {
    usable = true;
    mailbox = { path: "INBOX", uidValidity: 42n };
    async connect() {}
    on() {}
    async logout() {}
    async getMailboxLock() {
      return { release() {} };
    }
    async search() {
      return mailbox.messages.map((m) => m.uid);
    }
    async *fetch(range: string, query: Record<string, unknown>) {
      fetches.push({ range, query });
      const uids = range.split(",").map(Number);
      const parts = query.bodyParts as { key: string; maxLength: number }[] | undefined;
      if (parts && failPreviewFetch) throw new Error("connection reset");
      for (const message of mailbox.messages.filter((m) => uids.includes(m.uid))) {
        if (parts) {
          // As imapflow gives a partial section: the key without <origin>, at most maxLength bytes.
          const bodyParts = new Map(
            parts.map((p) => [p.key.toLowerCase(), Buffer.from(message.parts[p.key] ?? "", "utf8").subarray(0, p.maxLength)]),
          );
          yield { uid: message.uid, bodyParts };
        } else {
          yield {
            uid: message.uid,
            flags: new Set<string>(),
            internalDate: new Date("2026-12-18T10:00:00Z"),
            bodyStructure: message.bodyStructure,
            envelope: { subject: message.subject, date: new Date(`2026-12-18T10:0${message.uid}:00Z`), from: [{ name: "Sender", address: "sender@example.test" }], to: [] },
          };
        }
      }
    }
  },
}));

const { createImapProvider } = await import("./imap.server");

const text = (part: string | undefined, encoding = "7bit") =>
  ({ ...(part && { part }), type: "text/plain", parameters: { charset: "utf-8" }, encoding }) as MessageStructureObject;
const htmlPart = (part: string | undefined) =>
  ({ ...(part && { part }), type: "text/html", parameters: { charset: "utf-8" }, encoding: "quoted-printable" }) as MessageStructureObject;

let accountNumber = 0;
function provider() {
  const account = {
    id: `account-${++accountNumber}`,
    userId: "user-1",
    provider: "imap",
    email: "me@example.test",
    name: "",
    color: "blue",
    status: "active",
    canSignIn: false,
    credentials: {
      user: "me@example.test",
      password: "synthetic",
      imap: { host: "imap.example.test", port: 993, secure: true },
      smtp: { host: "smtp.example.test", port: 465, secure: true },
    },
  };
  return createImapProvider(account as Parameters<typeof createImapProvider>[0]);
}

const list = (p: ReturnType<typeof provider>) => p.listThreads({ folder: "inbox", limit: 50 } as Parameters<typeof p.listThreads>[0]);
const snippets = (page: Awaited<ReturnType<typeof list>>) => Object.fromEntries(page.threads.map((t) => [t.subject, t.snippet]));
const previewFetches = () => fetches.filter((f) => f.query.bodyParts);

beforeEach(() => {
  fetches.length = 0;
  failPreviewFetch = false;
  mailbox.messages = [
    { uid: 1, subject: "Plain", bodyStructure: text(undefined), parts: { "1": "Plain text test email.\r\nSecond line." } },
    {
      uid: 2,
      subject: "Alternative",
      bodyStructure: { type: "multipart/alternative", childNodes: [text("1"), htmlPart("2")] } as MessageStructureObject,
      parts: { "1": "Text version of the alternative mail.", "2": "<p>HTML version</p>" },
    },
    {
      uid: 3,
      subject: "Mixed",
      bodyStructure: {
        type: "multipart/mixed",
        childNodes: [
          { part: "1", type: "multipart/alternative", childNodes: [text("1.1", "base64"), htmlPart("1.2")] },
          { part: "2", type: "application/pdf", disposition: "attachment", dispositionParameters: { filename: "invoice.pdf" } },
        ],
      } as MessageStructureObject,
      parts: { "1.1": Buffer.from("Invoice attached, thanks!").toString("base64") },
    },
    { uid: 4, subject: "HTML only", bodyStructure: htmlPart(undefined), parts: { "1": "<html><head><style>p{}</style></head><body><p>Caf=C3=A9 news</p></body></html>" } },
    {
      uid: 5,
      subject: "Attachment only",
      bodyStructure: { type: "multipart/mixed", childNodes: [{ part: "1", type: "image/png", disposition: "attachment" }] } as MessageStructureObject,
      parts: {},
    },
  ];
});

describe("IMAP list previews", () => {
  it("shows a body preview for plain, alternative, mixed and HTML-only messages", async () => {
    expect(snippets(await list(provider()))).toEqual({
      Plain: "Plain text test email. Second line.",
      Alternative: "Text version of the alternative mail.",
      Mixed: "Invoice attached, thanks!",
      "HTML only": "Café news",
      "Attachment only": "",
    });
  });

  it("fetches only the start of one part, with one FETCH for each section", async () => {
    await list(provider());
    expect(previewFetches().map((f) => [f.range, f.query.bodyParts])).toEqual([
      ["1,2", [{ key: "1", maxLength: 4096 }]],
      ["3", [{ key: "1.1", maxLength: 4096 }]],
      ["4", [{ key: "1", maxLength: 24576 }]],
    ]);
    // The list never asks for whole messages.
    expect(fetches.some((f) => f.query.source)).toBe(false);
  });

  it("does not fetch the previews again when the list loads again", async () => {
    const imap = provider();
    await list(imap);
    fetches.length = 0;
    const again = await list(imap);
    expect(previewFetches()).toHaveLength(0);
    expect(snippets(again).Plain).toBe("Plain text test email. Second line.");
  });

  it("still lists the messages, without previews, when the preview fetch fails", async () => {
    failPreviewFetch = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const page = await list(provider());
    expect(page.threads.map((t) => [t.subject, t.snippet])).toHaveLength(5);
    expect(page.threads.every((t) => t.snippet === "")).toBe(true);
    expect(error).toHaveBeenCalledWith("IMAP previews failed", expect.any(String), "connection reset");
    error.mockRestore();
  });
});
