import { type CimdOptions, createCimdClientDiscovery } from "@better-auth/cimd";
import { extendOAuthProvider } from "@better-auth/oauth-provider";
import type { BetterAuthPlugin } from "better-auth";

type Fetch = CimdOptions["fetchClientMetadataResource"];

/** The library refuses larger documents. */
const MAX_DOCUMENT_BYTES = 5 * 1024;
const MAX_CLIENTS = 1000;

/**
 * Client ID Metadata Documents, with support for clients that can use more
 * than one method at the token endpoint.
 *
 * ChatGPT publishes `token_endpoint_auth_method: "private_key_jwt"` and also
 * `token_endpoint_auth_methods_supported: ["none", "private_key_jwt"]`. It uses
 * either method. Better Auth reads only the first field, so it refused the
 * token requests that had no signature. OpenAI tells servers to accept each
 * method in the list: https://developers.openai.com/apps-sdk/build/auth
 *
 * A request with a signature is still fully checked. A request without one
 * passes only if the client's own document lists `none`. PKCE is then
 * mandatory, as for each public client.
 */
export function clientMetadataDocuments(options: CimdOptions) {
  /** The signing clients whose document also lists `none`. */
  const unsigned = new Set<string>();

  const discovery = createCimdClientDiscovery({
    ...options,
    fetchClientMetadataResource: readMethods(options.fetchClientMetadataResource, unsigned),
  });

  return {
    id: "cimd",
    init(ctx) {
      extendOAuthProvider(ctx, {
        clientDiscovery: {
          ...discovery,
          resolve: async (requestCtx, clientId, existing) => {
            const client = await discovery.resolve(requestCtx, clientId, existing);
            if (client?.tokenEndpointAuthMethod !== "private_key_jwt") return client;
            if (!unsigned.has(clientId) || hasCredentials(requestCtx)) return client;
            // A copy, so that the stored client keeps its registered method.
            return { ...client, tokenEndpointAuthMethod: "none" };
          },
        },
      });
    },
  } satisfies BetterAuthPlugin;
}

function hasCredentials(ctx: { body?: unknown; headers?: Headers; request?: Request }) {
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  return Boolean(
    body.client_assertion ||
      body.client_assertion_type ||
      body.client_secret ||
      (ctx.headers ?? ctx.request?.headers)?.has("authorization"),
  );
}

/** Notes the methods in each document while the library reads it. The bytes do not change. */
function readMethods(fetchResource: Fetch, unsigned: Set<string>): Fetch {
  return async (input, init) => {
    const response = await fetchResource(input, init);
    if (response.status !== 200 || !response.body) return response;
    const url = input instanceof Request ? input.url : String(input);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size <= MAX_DOCUMENT_BYTES) chunks.push(chunk);
          controller.enqueue(chunk);
        },
        flush() {
          unsigned.delete(url);
          if (size > MAX_DOCUMENT_BYTES || !listsNone(Buffer.concat(chunks).toString("utf8"), url)) return;
          if (unsigned.size >= MAX_CLIENTS) unsigned.delete(unsigned.values().next().value!);
          unsigned.add(url);
        },
      }),
    );
    return new Response(body, { status: response.status, headers: response.headers });
  };
}

function listsNone(text: string, url: string) {
  try {
    const document = JSON.parse(text);
    const methods = document?.token_endpoint_auth_methods_supported;
    return document?.client_id === url && Array.isArray(methods) && methods.includes("none");
  } catch {
    return false;
  }
}
