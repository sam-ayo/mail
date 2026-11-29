import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ThreadSummary } from "~/lib/mail";
import type { MailProvider } from "./providers/types";

// These tests need Postgres. They run only when TEST_DATABASE_URL names a local database
// that has the migrations, else they skip. Example:
//   createdb -h 127.0.0.1 relay_test
//   DATABASE_URL=postgres://postgres@127.0.0.1:5432/relay_test scripts/migrate.sh
//   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/relay_test pnpm test
// The fakes are the network: SMTP, IMAP, the Google token endpoint, web push, and the inbox list.
const db = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL;
  const local = !!url && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  if (local) {
    // Test values only. They replace the values of a .env file, which can have real keys.
    Object.assign(process.env, {
      DATABASE_URL: url,
      SESSION_SECRET: "test-session-secret",
      ENCRYPTION_KEY: "test-encryption-key",
      TYPESAFE_API_KEY: "test-no-requests",
      VAPID_PUBLIC_KEY: "test",
      VAPID_PRIVATE_KEY: "test",
      COMPOSIO_API_KEY: "",
    });
  }
  return { on: local };
});

// ---- fakes ----
const smtp = vi.hoisted(() => ({ mode: "ok" as "ok" | "lost-answer" | "refused", delivered: [] as string[] }));
vi.mock("nodemailer", () => ({
  default: {
    createTransport: () => ({
      sendMail: async (mail: { envelope: { to: string[] } }) => {
        if (smtp.mode === "refused") {
          throw Object.assign(new Error("550 Mailbox unavailable"), { responseCode: 550 });
        }
        smtp.delivered.push(mail.envelope.to.join(","));
        // The server took the message, then the connection closed before its answer came.
        if (smtp.mode === "lost-answer") throw Object.assign(new Error("Connection closed"), { code: "ECONNRESET" });
      },
      close() {},
    }),
  },
}));
vi.mock("imapflow", () => ({
  ImapFlow: class {
    usable = true;
    async connect() {}
    on() {}
    async logout() {}
    async list() {
      return [{ path: "Sent", name: "Sent", specialUse: "\\Sent" }];
    }
    async append() {}
  },
}));
const google = vi.hoisted(() => ({ refresh: async (): Promise<unknown> => undefined }));
vi.mock("./oauth/google.server", () => ({ googleRefresh: () => google.refresh() }));
vi.mock("./agent-connections.server", () => ({ consentAllows: async () => true }));

const fakes = vi.hoisted(() => new Map<string, unknown>());
vi.mock("./mail.server", async (importOriginal) => {
  const real = await importOriginal<typeof import("./mail.server")>();
  return {
    ...real,
    providerFor: (account: { id: string }) =>
      (fakes.get(account.id) as MailProvider | undefined) ?? real.providerFor(account as never),
  };
});
const pushed = vi.hoisted(() => [] as string[]);
vi.mock("web-push", () => ({
  default: {
    setVapidDetails() {},
    sendNotification: async (_subscription: unknown, payload: string) => {
      pushed.push(JSON.parse(payload).body.split("\n")[0]);
    },
  },
}));
const dbFault = vi.hoisted(() => ({ failPushRead: false }));
vi.mock("./db.server", async (importOriginal) => {
  const real = await importOriginal<typeof import("./db.server")>();
  const check = (sql: string) => {
    if (dbFault.failPushRead && /FROM push_subscriptions WHERE user_id/.test(sql)) {
      dbFault.failPushRead = false;
      throw new Error("Connection terminated due to connection timeout");
    }
  };
  return {
    ...real,
    query: async (sql: string, params?: unknown[]) => (check(sql), real.query(sql, params as never)),
    queryOne: async (sql: string, params?: unknown[]) => (check(sql), real.queryOne(sql, params as never)),
  };
});

// ---- the code under test, loaded only with a test database ----
let accounts: typeof import("./accounts.server");
let tokens: typeof import("./oauth/tokens.server");
let types: typeof import("./providers/types");
let triage: typeof import("./triage.server");
let push: typeof import("./push.server");
let sendLink: typeof import("./send-link.server");
let agentSend: typeof import("~/routes/api.agent-send");
let database: typeof import("./db.server");

beforeAll(async () => {
  if (!db.on) return;
  accounts = await import("./accounts.server");
  tokens = await import("./oauth/tokens.server");
  types = await import("./providers/types");
  triage = await import("./triage.server");
  push = await import("./push.server");
  sendLink = await import("./send-link.server");
  agentSend = await import("~/routes/api.agent-send");
  database = await import("./db.server");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(async () => {
  if (db.on) await database.pool.end();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const imapCredentials = {
  user: "me@example.org",
  password: "x",
  imap: { host: "imap.example.org", port: 993, secure: true },
  smtp: { host: "smtp.example.org", port: 465, secure: true },
};

async function workspace() {
  const userId = await accounts.createUser();
  // AI sorting is on by default. These tests send nothing to the AI.
  await database.query("UPDATE users SET ai_sorting = false WHERE id = $1", [userId]);
  return userId;
}

describe.skipIf(!db.on)("send link of send_with_files", () => {
  async function post(url: string) {
    const form = new FormData();
    form.append("file", new File(["%PDF-1.4"], "invoice.pdf", { type: "application/pdf" }));
    const response = await agentSend.action({ request: new Request(url, { method: "POST", body: form }) } as never);
    return { status: response.status, body: (await response.json()) as { error?: string } };
  }
  async function link() {
    const userId = await workspace();
    const email = `send-${userId}@example.org`;
    await accounts.insertAccount({ userId, provider: "imap", email, name: "Me", credentials: imapCredentials });
    return sendLink.createSendLink(userId, "client-1", {
      account_id: email,
      mode: "new",
      to: ["bob@example.net"],
      subject: "Invoice",
      body: "Hello",
    }).url;
  }

  it("does not send again after a send whose result is not known", async () => {
    smtp.delivered.length = 0;
    smtp.mode = "lost-answer";
    const url = await link();
    const first = await post(url);
    const second = await post(url);
    expect(first.status).toBe(502);
    expect(first.body.error).not.toMatch(/Nothing was sent/);
    expect(second.status).toBe(409);
    expect(smtp.delivered).toHaveLength(1);
  });

  it("can try again after the mail server refused the message", async () => {
    smtp.delivered.length = 0;
    smtp.mode = "refused";
    const url = await link();
    const first = await post(url);
    expect(first.body.error).toMatch(/Nothing was sent/);
    smtp.mode = "ok";
    const second = await post(url);
    expect(second.status).toBe(200);
    expect(smtp.delivered).toHaveLength(1);
  });
});

describe.skipIf(!db.on)("account status and token refresh", () => {
  async function googleAccount() {
    const userId = await workspace();
    const email = `google-${userId}@gmail.com`;
    const id = await accounts.insertAccount({
      userId,
      provider: "google",
      email,
      name: "Me",
      credentials: { accessToken: "old", refreshToken: "old-refresh", expiresAt: 0 } as never,
    });
    const reconnect = () =>
      accounts.upsertAccount({
        userId,
        provider: "google",
        email,
        name: "Me",
        credentials: { accessToken: "new", refreshToken: "new-refresh", expiresAt: Date.now() + 3600e3 } as never,
      });
    return { id, account: (await accounts.getAccountById(id))!, reconnect };
  }

  it("a refused refresh of the old grant does not mark a new sign-in", async () => {
    const { id, account, reconnect } = await googleAccount();
    const source = tokens.createTokenSource(account);
    google.refresh = async () => {
      await reconnect();
      throw new types.ProviderAuthError("invalid_grant");
    };
    await expect(source.get()).resolves.toBe("new");
    const after = (await accounts.getAccountById(id))!;
    expect(after.status).toBe("active");
    expect((after.credentials as { refreshToken: string }).refreshToken).toBe("new-refresh");
  });

  it("a slow refresh of the old grant does not replace the new credentials", async () => {
    const { id, account, reconnect } = await googleAccount();
    const source = tokens.createTokenSource(account);
    google.refresh = async () => {
      await reconnect();
      return { accessToken: "from-old", refreshToken: "old-refresh", expiresAt: Date.now() + 3600e3 };
    };
    await expect(source.get()).resolves.toBe("new");
    const after = (await accounts.getAccountById(id))!;
    expect((after.credentials as { refreshToken: string }).refreshToken).toBe("new-refresh");
  });

  it("a refused refresh with no new sign-in still marks the account", async () => {
    const { id, account } = await googleAccount();
    google.refresh = async () => {
      throw new types.ProviderAuthError("invalid_grant");
    };
    await expect(tokens.createTokenSource(account).get()).rejects.toThrow();
    expect((await accounts.getAccountById(id))!.status).toBe("reauth_required");
  });

  it("an account that works again goes back to active", async () => {
    smtp.mode = "ok";
    const userId = await workspace();
    const id = await accounts.insertAccount({
      userId,
      provider: "imap",
      email: `status-${userId}@example.org`,
      name: "Me",
      credentials: imapCredentials,
    });
    await accounts.setAccountStatus(id, "reauth_required");
    const { createImapProvider } = await import("./providers/imap.server");
    const provider = createImapProvider((await accounts.getAccountById(id))!);
    await provider.send({ to: [{ email: "bob@example.net" }], cc: [], bcc: [], subject: "s", text: "t", html: "t", attachments: [] });
    expect((await accounts.getAccountById(id))!.status).toBe("active");
  });
});

describe.skipIf(!db.on)("full inbox sort", () => {
  it("turning AI sorting on again during a run sorts the full inbox again", async () => {
    const userId = await accounts.createUser();
    const id = await accounts.insertAccount({
      userId,
      provider: "imap",
      email: `sort-${userId}@example.org`,
      name: "Me",
      credentials: {} as never,
    });
    let releasePage2!: () => void;
    const page2 = new Promise<void>((resolve) => (releasePage2 = resolve));
    const read: (string | undefined)[] = [];
    fakes.set(id, {
      // Pages of 25 sorted conversations: nothing goes to the AI.
      listThreads: async ({ cursor }: { cursor?: string }) => {
        read.push(cursor);
        if (cursor === "25") await page2;
        return { threads: [], listed: 25, nextCursor: cursor === undefined ? "25" : undefined };
      },
    });
    const run = triage.sortInboxes(userId);
    await sleep(300);
    await triage.setAiSorting(userId, false);
    await triage.setAiSorting(userId, true);
    releasePage2();
    await run;
    const row = await database.queryOne<{ inbox_sorted_at: Date | null; inbox_sort_cursor: string | null }>(
      "SELECT inbox_sorted_at, inbox_sort_cursor FROM accounts WHERE id = $1",
      [id],
    );
    expect(row).toEqual({ inbox_sorted_at: null, inbox_sort_cursor: null });
    // The next run starts again at the top.
    read.length = 0;
    await triage.sortInboxes(userId);
    expect(read[0]).toBeUndefined();
  });
});

describe.skipIf(!db.on)("sign-in accounts", () => {
  it("two accounts that turn off at the same time leave one sign-in account", async () => {
    for (let i = 0; i < 20; i++) {
      const userId = await workspace();
      const add = (n: number) =>
        accounts.insertAccount({
          userId,
          provider: "imap",
          email: `signin-${n}-${userId}@example.org`,
          name: "Me",
          credentials: {} as never,
          canSignIn: true,
        });
      const [a, b] = [await add(1), await add(2)];
      await Promise.all([accounts.setAccountSignIn(userId, a, false), accounts.setAccountSignIn(userId, b, false)]);
      const row = await database.queryOne<{ n: number }>(
        "SELECT count(*)::int AS n FROM accounts WHERE user_id = $1 AND can_sign_in",
        [userId],
      );
      expect(row!.n).toBe(1);
    }
  });
});

describe.skipIf(!db.on)("new-mail check", () => {
  async function inbox() {
    pushed.length = 0;
    const userId = await workspace();
    const id = await accounts.insertAccount({
      userId,
      provider: "imap",
      email: `check-${userId}@example.org`,
      name: "Me",
      credentials: {} as never,
    });
    await database.query("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1, $2, 'k', 'a')", [
      userId,
      `https://push.example/${userId}`,
    ]);
    let threads: ThreadSummary[] = [];
    const thread = (n: number, minutesAgo: number) =>
      ({
        accountId: id,
        id: `t${n}`,
        subject: `mail ${n}`,
        snippet: "",
        participants: [{ email: "sender@example.net" }],
        date: new Date(Date.now() - minutesAgo * 60e3).toISOString(),
        unread: true,
        starred: false,
      }) as ThreadSummary;
    fakes.set(id, {
      // The newest first, in pages. The cursor is the number of threads before the page.
      listThreads: async ({ limit = 10, cursor }: { limit?: number; cursor?: string }) => {
        const all = [...threads].sort((x, y) => Date.parse(y.date) - Date.parse(x.date));
        const from = Number(cursor ?? 0);
        const page = all.slice(from, from + limit);
        return { threads: page, nextCursor: from + limit < all.length ? String(from + limit) : undefined };
      },
    });
    threads = [thread(0, 120)];
    await push.checkNewMail(); // The first check only records the newest date.
    return (count: number) => {
      threads = [...threads, ...Array.from({ length: count }, (_, i) => thread(i + 1, 60 - i))];
    };
  }

  it("a burst of more than one page gets a notification for each new thread", async () => {
    const arrive = await inbox();
    arrive(12);
    await push.checkNewMail();
    expect(pushed).toEqual(["12 new messages"]);
  });

  it("a failure while it notifies does not lose the notifications", async () => {
    const arrive = await inbox();
    arrive(2);
    dbFault.failPushRead = true;
    await push.checkNewMail();
    await push.checkNewMail();
    expect([...pushed].sort()).toEqual(["mail 1", "mail 2"]);
  });
});
