import { getAgentAuth } from "~/server/agent-auth.server";
import type { Route } from "./+types/api.auth";

// The OAuth endpoints for AI agents: authorize, token, register, JWKS, and the others.
export const loader = ({ request }: Route.LoaderArgs) => getAgentAuth().handler(request);

export async function action({ request }: Route.ActionArgs) {
  const isToken = new URL(request.url).pathname.endsWith("/oauth2/token");
  const copy = isToken ? request.clone() : null;
  const response = await getAgentAuth().handler(request);
  if (copy && response.status >= 400) await logTokenError(copy, response.clone());
  return response;
}

/**
 * Logs why an agent got no token. The agent gets the reason, but does not show it to the user.
 * The log has no code, token, assertion, or secret: only the names of the fields.
 */
async function logTokenError(request: Request, response: Response) {
  try {
    const form = new URLSearchParams(await request.text());
    const { error, error_description } = (await response.json()) as Record<string, string>;
    console.warn("OAuth token request failed", {
      status: response.status,
      error,
      error_description,
      client: form.get("client_id")?.slice(0, 200),
      grant: form.get("grant_type")?.slice(0, 60),
      fields: [...new Set(form.keys())].slice(0, 20).map((name) => name.slice(0, 40)),
      basic: request.headers.has("authorization"),
    });
  } catch {
    // The log must not change the answer.
  }
}
