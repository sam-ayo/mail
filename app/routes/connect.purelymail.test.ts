import { beforeEach, describe, expect, it, vi } from "vitest";
import { redirect } from "react-router";

vi.mock("~/server/env.server", () => ({ env: { isProduction: false, sessionSecret: "test-secret" } }));
vi.mock("~/server/auth.server", () => ({
  getUserId: vi.fn(),
  connectAccount: vi.fn(),
  redirectWithError: vi.fn(async (_session: unknown, to: string, error: string) =>
    redirect(to, { headers: { "X-Error": error } }),
  ),
}));
vi.mock("~/server/providers/imap.server", () => ({ verifyImapCredentials: vi.fn() }));
vi.mock("~/server/rate-limit.server", () => ({ rateLimit: vi.fn() }));

const auth = vi.mocked(await import("~/server/auth.server"));
const imap = vi.mocked(await import("~/server/providers/imap.server"));
const limits = vi.mocked(await import("~/server/rate-limit.server"));
const { action } = await import("./connect.purelymail");

function post(fields: Record<string, string>) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  const request = new Request("https://mail.test/connect/purelymail", {
    method: "POST",
    body,
    headers: { "x-forwarded-for": "203.0.113.9" },
  });
  return action({ request } as Parameters<typeof action>[0]) as Promise<Response>;
}

const credentials = {
  user: "me@example.com",
  password: "secret",
  imap: { host: "imap.purelymail.com", port: 993, secure: true },
  smtp: { host: "smtp.purelymail.com", port: 465, secure: true },
};

beforeEach(() => {
  vi.resetAllMocks();
  auth.getUserId.mockResolvedValue("user-1");
  auth.connectAccount.mockResolvedValue(redirect("/mail/all/inbox"));
  auth.redirectWithError.mockImplementation(async (_session, to, error) => redirect(to, { headers: { "X-Error": error } }));
  limits.rateLimit.mockResolvedValue(true);
  imap.verifyImapCredentials.mockResolvedValue(undefined);
});

describe("connect/purelymail", () => {
  it("checks the password with Purelymail, then adds an IMAP account", async () => {
    const response = await post({ email: "Me@Example.com", password: "secret" });

    expect(imap.verifyImapCredentials).toHaveBeenCalledWith(credentials);
    expect(auth.connectAccount).toHaveBeenCalledWith(expect.anything(), {
      provider: "imap",
      email: "me@example.com",
      name: "",
      credentials,
    });
    expect(response.headers.get("Location")).toBe("/mail/all/inbox");
  });

  it("sends a browser with no workspace to /welcome and contacts no server", async () => {
    auth.getUserId.mockResolvedValue(null);
    const response = await post({ email: "me@example.com", password: "secret" });

    expect(response.headers.get("Location")).toBe("/welcome");
    expect(imap.verifyImapCredentials).not.toHaveBeenCalled();
    expect(auth.connectAccount).not.toHaveBeenCalled();
  });

  it("shows the error of a wrong password and adds no account", async () => {
    imap.verifyImapCredentials.mockRejectedValue(new Error("The IMAP server rejected the user name or password."));
    const response = await post({ email: "me@example.com", password: "wrong" });

    expect(response.headers.get("Location")).toBe("/accounts/add");
    expect(response.headers.get("X-Error")).toBe("Purelymail: The IMAP server rejected the user name or password.");
    expect(auth.connectAccount).not.toHaveBeenCalled();
  });

  it("rejects a bad address before it counts an attempt or contacts Purelymail", async () => {
    const response = await post({ email: "not-an-address", password: "secret" });

    expect(response.headers.get("Location")).toBe("/accounts/add");
    expect(limits.rateLimit).not.toHaveBeenCalled();
    expect(imap.verifyImapCredentials).not.toHaveBeenCalled();
  });

  it("limits the attempts for each IP address and each mailbox", async () => {
    limits.rateLimit.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const response = await post({ email: "me@example.com", password: "secret" });

    expect(limits.rateLimit).toHaveBeenCalledWith("purelymail-ip:203.0.113.9", 10, 900);
    expect(limits.rateLimit).toHaveBeenCalledWith("purelymail-mailbox:me@example.com", 5, 900);
    expect(response.headers.get("X-Error")).toMatch(/Too many attempts/);
    expect(imap.verifyImapCredentials).not.toHaveBeenCalled();
  });
});
