import { beforeEach, describe, expect, it, vi } from "vitest";

// A send has two parts: the delivery, then the copy in Sent and the removal of the draft.
// After the delivery, a failure must not make the send fail, because a new try sends the
// message again. The fakes are the SMTP server, the IMAP server, Resend, and the database.

const delivered: string[] = [];

vi.mock("nodemailer", () => ({
  default: {
    createTransport: () => ({
      sendMail: async (mail: { envelope: { to: string[] } }) => {
        delivered.push(`smtp ${mail.envelope.to.join(",")}`);
      },
      close() {},
    }),
  },
}));

// The IMAP server refuses the copy in Sent, for example because the mailbox is full.
vi.mock("imapflow", () => ({
  ImapFlow: class {
    usable = true;
    async connect() {}
    on() {}
    async logout() {}
    async list() {
      return [{ path: "Sent", name: "Sent", specialUse: "\\Sent" }];
    }
    async append() {
      throw new Error("NO [OVERQUOTA] Mailbox is full");
    }
  },
}));

vi.mock("../resend.server", () => ({
  sendWithResend: async () => {
    delivered.push("resend");
    return { id: "re_1", messageId: "<m@example.org>" };
  },
  getSentMessageId: async () => undefined,
}));

// The database connection drops when the copy in Sent is written.
vi.mock("../db.server", () => ({
  query: async (sql: string) => {
    if (/INSERT INTO hosted_messages/i.test(sql)) throw new Error("connection terminated unexpectedly");
    return [];
  },
  queryOne: async (sql: string) => {
    if (/INSERT INTO hosted_messages/i.test(sql)) throw new Error("connection terminated unexpectedly");
    return undefined;
  },
}));
vi.mock("../accounts.server", () => ({ setAccountStatus: vi.fn(), accountWorks: vi.fn() }));

const { createImapProvider } = await import("./imap.server");
const { createHostedProvider } = await import("./hosted.server");

const message = {
  to: [{ email: "bob@example.net" }],
  cc: [],
  bcc: [],
  subject: "Invoice 42",
  text: "Hello",
  html: "<p>Hello</p>",
  attachments: [],
};

beforeEach(() => {
  delivered.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("send after the delivery", () => {
  it("IMAP: a failed copy in Sent does not make a delivered message fail", async () => {
    const provider = createImapProvider({
      id: "imap-1",
      email: "me@example.org",
      status: "active",
      credentials: {
        user: "me@example.org",
        password: "x",
        imap: { host: "imap.example.org", port: 993, secure: true },
        smtp: { host: "smtp.example.org", port: 465, secure: true },
      },
    } as never);
    await expect(provider.send(message as never)).resolves.toBeUndefined();
    expect(delivered).toEqual(["smtp bob@example.net"]);
  });

  it("Hosted: a failed copy in Sent does not make a delivered message fail", async () => {
    const provider = createHostedProvider({ id: "hosted-1", email: "me@example.org", status: "active" } as never);
    await expect(provider.send(message as never)).resolves.toBeUndefined();
    expect(delivered).toEqual(["resend"]);
  });
});
