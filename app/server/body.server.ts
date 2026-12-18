/**
 * Request bodies with a size limit. Node.js reads a body of any size, and
 * request.text() or request.formData() keep all of it in memory. A route that
 * an outsider can call must read at most a small number of bytes. Caddy also
 * stops a body larger than 32 MB (deploy/Caddyfile).
 */

/** Enough for each form of the app that a person can send with no session, such as a password form. */
export const SMALL_FORM_BYTES = 64 * 1024;

export class BodyTooLarge extends Error {
  constructor() {
    super("The request body is too large.");
  }
}

/**
 * Reads the body up to `maxBytes`. A larger Content-Length stops before the
 * read, and a request with no Content-Length (chunked) stops at the limit.
 * Throws BodyTooLarge.
 */
export async function readLimited(request: Request, maxBytes: number) {
  if (Number(request.headers.get("content-length")) > maxBytes) throw new BodyTooLarge();
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

/** request.formData() with a size limit. A larger body throws a 413 response. */
export async function limitedFormData(request: Request, maxBytes = SMALL_FORM_BYTES) {
  let body: Uint8Array<ArrayBuffer>;
  try {
    body = await readLimited(request, maxBytes);
  } catch (error) {
    if (error instanceof BodyTooLarge) throw new Response("The request is too large.", { status: 413 });
    throw error;
  }
  const headers = { "content-type": request.headers.get("content-type") ?? "" };
  return new Response(body, { headers }).formData().catch(() => {
    throw new Response("The form data is not valid.", { status: 400 });
  });
}
