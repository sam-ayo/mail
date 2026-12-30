import { createHash } from "node:crypto";
import type { MCPServer } from "mcp-use";

// An agent host such as ChatGPT keeps the tool list of a connection, also after a deploy. The
// list has the URI of each view, and the URI has the ID of the build. mcp-use makes a random ID
// for each build and knows only the newest one, so the view did not open after a deploy.

const VIEW_URI = /^ui:\/\/views\/(.+?)(?:-[0-9a-f]{16})?\.html$/;
/** A request to read a view is small. Do not parse the large ones, such as an email with a file. */
const MAX_READ_BYTES = 16_384;

/**
 * Makes the build ID from the content of the views, so that a deploy with the
 * same views keeps their URIs. A read of an older URI gets the current view.
 * Call it before the build primes the views of the server.
 */
export function keepViewUris(server: Pick<MCPServer, "__primeViews" | "fetch">) {
  const prime = server.__primeViews.bind(server);
  const fetch = server.fetch.bind(server);
  const current = new Map<string, string>();

  server.__primeViews = (views, options) => {
    if (options?.dev) return prime(views, options);
    const buildId = createHash("sha256").update(JSON.stringify(views)).digest("hex").slice(0, 16);
    for (const name of Object.keys(views)) current.set(name, `ui://views/${name}-${buildId}.html`);
    return prime(views, { ...options, buildId });
  };

  const fetchAnyVersion: typeof server.fetch = async (request, ...rest) => {
    const uri = await readUri(request);
    const newest = uri && current.get(VIEW_URI.exec(uri)?.[1] ?? "");
    if (!uri || !newest || uri === newest) return fetch(request, ...rest);

    const headers = new Headers(request.headers);
    headers.delete("content-length");
    // The 2026-07-28 protocol repeats the URI in this header, and the two must be the same.
    if (headers.has("mcp-name")) headers.set("mcp-name", newest);
    const body = (await request.text()).replaceAll(uri, newest);
    const newestRequest = new Request(request.url, { method: "POST", headers, body, signal: request.signal });
    const response = await fetch(newestRequest, ...rest);
    // The host asked for the older URI, so the answer has that one.
    const answer = (await response.text()).replaceAll(newest, uri);
    const answerHeaders = new Headers(response.headers);
    answerHeaders.delete("content-length");
    return new Response(answer, { status: response.status, headers: answerHeaders });
  };
  Object.assign(server, { fetch: fetchAnyVersion });
}

/** The URI that a resources/read request asks for. */
async function readUri(request: Request) {
  if (request.method !== "POST" || Number(request.headers.get("content-length") ?? 0) > MAX_READ_BYTES) return;
  try {
    const body = await request.clone().json();
    if (body?.method === "resources/read" && typeof body.params?.uri === "string") return body.params.uri as string;
  } catch {
    // mcp-use answers a request that is not JSON.
  }
}
