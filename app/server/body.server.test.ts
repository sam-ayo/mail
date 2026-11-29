import { describe, expect, it } from "vitest";
import { BodyTooLarge, limitedFormData, readLimited } from "./body.server";

/** A request with a streamed body and no Content-Length, as with chunked encoding. */
function chunked(parts: string[], headers: Record<string, string> = {}) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });
  return new Request("https://app.test/", { method: "POST", body, headers, duplex: "half" } as RequestInit);
}

describe("readLimited", () => {
  it("reads a body below the limit", async () => {
    expect(new TextDecoder().decode(await readLimited(chunked(["ab", "cd"]), 4))).toBe("abcd");
  });

  it("stops a chunked body at the limit", async () => {
    await expect(readLimited(chunked(["abc", "de"]), 4)).rejects.toBeInstanceOf(BodyTooLarge);
  });

  it("stops a large Content-Length before the read", async () => {
    const request = new Request("https://app.test/", { method: "POST", body: "x", headers: { "content-length": "999" } });
    await expect(readLimited(request, 10)).rejects.toBeInstanceOf(BodyTooLarge);
  });
});

describe("limitedFormData", () => {
  it("reads a small form", async () => {
    const request = chunked(["password=abc"], { "content-type": "application/x-www-form-urlencoded" });
    expect((await limitedFormData(request)).get("password")).toBe("abc");
  });

  it("answers 413 for a large form", async () => {
    const request = chunked(["password=", "x".repeat(70 * 1024)], { "content-type": "application/x-www-form-urlencoded" });
    await expect(limitedFormData(request)).rejects.toMatchObject({ status: 413 });
  });
});
