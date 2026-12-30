import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { OutgoingMessage } from "./types";

// These tests need Postgres. See state.db.test.ts for the setup.
const on = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) return false;
  Object.assign(process.env, {
    DATABASE_URL: url,
    SESSION_SECRET: "test-session-secret",
    ENCRYPTION_KEY: "test-encryption-key",
  });
  return true;
});

/** Loads the modules again, as a second app container does. */
async function container() {
  vi.resetModules();
  return {
    accounts: await import("../accounts.server"),
    demo: await import("./demo.server"),
    workspace: await import("../demo-accounts.server"),
    database: await import("../db.server"),
  };
}

describe.skipIf(!on)("the demo mailbox with two app containers", () => {
  let a: Awaited<ReturnType<typeof container>>;
  let b: typeof a;
  beforeAll(async () => {
    a = await container();
    b = await container();
  });
  afterAll(async () => {
    await a.database.pool.end();
    await b.database.pool.end();
  });

  async function mailbox() {
    const userId = await a.workspace.createDemoWorkspace();
    const [account] = (await a.accounts.listAccounts(userId)).filter((x) => x.email === "alex@northwind.io");
    return { userId, account, inA: a.demo.createDemoProvider(account), inB: b.demo.createDemoProvider(account) };
  }
  const message = (over: Partial<OutgoingMessage> = {}): OutgoingMessage => ({
    to: [{ email: "maya@northwind.io" }],
    cc: [],
    bcc: [],
    subject: "Hello",
    text: "See you there.",
    html: "<p>See you there.</p>",
    attachments: [],
    ...over,
  }) as OutgoingMessage;

  it("gives both containers the same sample mail, also when they read at the same time", async () => {
    const { inA, inB } = await mailbox();
    const [first, second] = await Promise.all([
      inA.listThreads({ folder: "inbox", limit: 50 }),
      inB.listThreads({ folder: "inbox", limit: 50 }),
    ]);
    expect(first.threads.length).toBeGreaterThan(0);
    expect(second).toEqual(first);
  });

  it("shows a sent message, its file, and a changed folder in the other container", async () => {
    const { inA, inB } = await mailbox();
    const [archived] = (await inA.listThreads({ folder: "inbox", limit: 50 })).threads;
    await inA.modifyThread(archived.id, "archive");
    const content = Buffer.from([0, 255, 1, 128]);
    await inA.send(message({ text: "nul \0 here", attachments: [{ filename: "a.bin", contentType: "application/octet-stream", content }] as never }));

    expect((await inB.listThreads({ folder: "archive", limit: 50 })).threads.map((t) => t.id)).toContain(archived.id);
    const [sent] = (await inB.listThreads({ folder: "sent", limit: 50 })).threads;
    expect(sent.subject).toBe("Hello");
    const [mail] = (await inB.getThread(sent.id)).messages;
    expect(mail.text).toBe("nul \0 here");
    expect((await inB.getAttachment(mail.id, mail.attachments[0].id)).data.equals(content)).toBe(true);
  });

  it("keeps all the changes that the containers make at the same time", async () => {
    const { inA, inB } = await mailbox();
    const before = (await inA.listThreads({ folder: "sent", limit: 50 })).threads.length;
    await Promise.all([0, 1, 2, 3, 4, 5].map((n) => (n % 2 ? inA : inB).send(message({ subject: `Mail ${n}` }))));
    expect((await inA.listThreads({ folder: "sent", limit: 50 })).threads).toHaveLength(before + 6);
  });

  it("refuses a message that makes the mailbox too large, and keeps the mail", async () => {
    const { inA } = await mailbox();
    const before = await inA.listThreads({ folder: "sent", limit: 50 });
    const content = Buffer.alloc(7_000_000);
    const send = inA.send(message({ attachments: [{ filename: "big", contentType: "x/y", content }] as never }));
    await expect(send).rejects.toThrow("The demo mailbox is full");
    expect(await inA.listThreads({ folder: "sent", limit: 50 })).toEqual(before);
  });

  it("deletes the mail with the account", async () => {
    const { userId, account, inA } = await mailbox();
    await inA.listThreads({ folder: "inbox", limit: 1 });
    await a.accounts.deleteAccount(userId, account.id);
    expect(await a.database.query("SELECT 1 FROM demo_mailboxes WHERE account_id = $1", [account.id])).toEqual([]);
  });
});
