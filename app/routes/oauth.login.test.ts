import { expect, it, vi } from "vitest";

vi.mock("~/server/env.server", () => ({ env: { reviewPassword: "" }, oauthConfigured: {} }));
vi.mock("~/server/auth.server", () => ({ getUserId: vi.fn(async () => "user-1") }));
vi.mock("~/server/agent-auth.server", () => ({
  getAgentAuth: () => ({
    api: { workspaceSignIn: async () => ({ headers: new Headers({ "Set-Cookie": "agent-auth=1; Path=/" }) }) },
  }),
}));

const { loader } = await import("./oauth.login");

it("makes the browser load the authorize endpoint, which is not a page", async () => {
  const request = new Request("https://mail.test/oauth/login?client_id=c1&state=s1&sig=x&prompt=login");
  const response = (await loader({ request } as Parameters<typeof loader>[0])) as Response;
  expect(response.headers.get("Location")).toBe("/api/auth/oauth2/authorize?client_id=c1&state=s1");
  // Without this header, a redirect after the /review form shows an empty page.
  expect(response.headers.get("X-Remix-Reload-Document")).toBe("true");
  expect(response.headers.getSetCookie()).toEqual(["agent-auth=1; Path=/"]);
});
