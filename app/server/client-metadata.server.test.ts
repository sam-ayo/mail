import { generateKeyPairSync, type KeyObject, randomUUID, sign } from "node:crypto";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getAuthTables } from "better-auth/db";
import { jwt } from "better-auth/plugins";
import { expect, it } from "vitest";
import { clientMetadataDocuments } from "./client-metadata.server";

const BASE = "https://mail.test/api/auth";
const BOTH = "https://chat.example.com/oauth/both/client.json";
const SIGNED_ONLY = "https://chat.example.com/oauth/signed/client.json";

const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = { keys: [{ ...key.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] };

const metadata = (client_id: string, methods?: string[]) => ({
  client_id,
  client_name: "Chat",
  redirect_uris: ["https://chat.example.com/callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "private_key_jwt",
  ...(methods && { token_endpoint_auth_methods_supported: methods }),
  jwks_uri: "https://chat.example.com/jwks.json",
});
const files: Record<string, unknown> = {
  [BOTH]: metadata(BOTH, ["none", "private_key_jwt"]),
  [SIGNED_ONLY]: metadata(SIGNED_ONLY),
  "https://chat.example.com/jwks.json": jwks,
};

function createAuth() {
  const options = {
    baseURL: "https://mail.test",
    basePath: "/api/auth",
    secret: "a-test-secret-that-is-long-enough-0123456789",
    rateLimit: { enabled: false },
    plugins: [
      jwt(),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: "https://mail.test/mcp",
        scopes: ["offline_access", "mail:read"],
        grantTypes: ["authorization_code", "refresh_token"],
      }),
      clientMetadataDocuments({
        metadataProfile: "mcp-2026-07-28",
        fetchClientMetadataResource: async (input) => {
          const url = input instanceof Request ? input.url : String(input);
          return files[url] ? Response.json(files[url]) : new Response(null, { status: 404 });
        },
      }),
    ],
  } satisfies Parameters<typeof betterAuth>[0];
  const db = Object.fromEntries(Object.keys(getAuthTables(options)).map((name) => [name, []]));
  return betterAuth({ ...options, database: memoryAdapter(db) });
}

async function token(auth: ReturnType<typeof createAuth>, client_id: string, extra: Record<string, string> = {}) {
  const response = await auth.handler(
    new Request(`${BASE}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: "unknown-code",
        code_verifier: "v".repeat(43),
        redirect_uri: "https://chat.example.com/callback",
        client_id,
        ...extra,
      }),
    }),
  );
  return { status: response.status, ...((await response.json()) as Record<string, string>) };
}

function assertion(client: string, privateKey: KeyObject) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = { iss: client, sub: client, aud: `${BASE}/oauth2/token`, jti: randomUUID(), iat: now, exp: now + 60 };
  const content = `${encode({ alg: "RS256", kid: "k1" })}.${encode(claims)}`;
  return {
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: `${content}.${sign("sha256", Buffer.from(content), privateKey).toString("base64url")}`,
  };
}

// Each request has an unknown code. The error shows if the client passed: a
// refused client gives `invalid_client`, an accepted client gives `invalid_grant`.
it("accepts a client with and without a signature if its document lists both", async () => {
  const auth = createAuth();
  expect(await token(auth, BOTH)).toMatchObject({ error: "invalid_grant" });
  expect(await token(auth, BOTH, assertion(BOTH, key.privateKey))).toMatchObject({ error: "invalid_grant" });
  expect(await token(auth, BOTH)).toMatchObject({ error: "invalid_grant" });
});

it("refuses a bad signature, also if the document lists none", async () => {
  const auth = createAuth();
  await token(auth, BOTH);
  expect(await token(auth, BOTH, assertion(BOTH, otherKey.privateKey))).toMatchObject({
    status: 401,
    error: "invalid_client",
  });
});

it("refuses an incomplete signature and a secret", async () => {
  const auth = createAuth();
  expect(await token(auth, BOTH, { client_assertion: "x" })).toMatchObject({ error: "invalid_client" });
  expect(await token(auth, BOTH, { client_secret: "x" })).toMatchObject({ error: "invalid_client" });
});

it("still demands a signature if the document does not list none", async () => {
  const auth = createAuth();
  expect(await token(auth, SIGNED_ONLY)).toMatchObject({ error: "invalid_client" });
  expect(await token(auth, SIGNED_ONLY, assertion(SIGNED_ONLY, key.privateKey))).toMatchObject({
    error: "invalid_grant",
  });
});
