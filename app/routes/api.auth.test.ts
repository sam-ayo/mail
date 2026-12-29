import { expect, it, vi } from "vitest";

const handler = vi.fn(async (request: Request) => {
  // The real handler reads the body, so the log must use its own copy.
  await request.text();
  return Response.json({ error: "invalid_client", error_description: "no" }, { status: 400 });
});
vi.mock("~/server/agent-auth.server", () => ({ getAgentAuth: () => ({ handler }) }));
const { action } = await import("./api.auth");

it("logs why a token request failed, with no secret, and keeps the answer", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const request = new Request("https://mail.test/api/auth/oauth2/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: "c1", code: "SECRET-CODE", client_assertion: "SECRET-JWT" }),
  });
  const response = await action({ request } as Parameters<typeof action>[0]);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "invalid_client", error_description: "no" });
  const logged = JSON.stringify(warn.mock.calls);
  expect(logged).toContain("client_assertion");
  expect(logged).toContain("invalid_client");
  expect(logged).not.toContain("SECRET");
});
