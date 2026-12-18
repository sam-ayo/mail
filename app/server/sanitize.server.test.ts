import { describe, expect, it, vi } from "vitest";
import { withFrameOrigin } from "~/lib/mail";

vi.mock("./image-proxy.server", () => ({
  proxiedImageUrl: (url: string) => `/api/image?url=${encodeURIComponent(url)}&s=sig`,
}));

const { emailDocument, sanitizeEmailHtml } = await import("./sanitize.server");
const clean = (html: string) => sanitizeEmailHtml(html, { resolveCid: () => undefined });

describe("CSS image URLs", () => {
  it("removes image-set(), which loads a URL from a string that the proxy cannot change", () => {
    const html = clean(`<div style="background-image:image-set('/api/inbox-sort' 1x)">a</div>`);
    expect(html).not.toMatch(/image-set\(/i);
    expect(html).toContain("blocked-function(");
  });

  it("removes -webkit-image-set(), src(), and names with CSS escapes", () => {
    const html = clean(
      `<style>.a{background:-webkit-image-set("/logout" 1x)} .b{background:\\69mage-set("/x" 1x)} .c{background-image:src("/y")}</style>` +
        `<div style="background:IMAGE-SET('/z' 1x)">a</div>`,
    );
    expect(html).not.toMatch(/image-set\(|\\69mage-set\(|\bsrc\(/i);
  });

  it("removes a function name with a CSS escape, which a browser reads as url(", () => {
    const html = clean(`<style>.y{background:\\75 rl(/api/inbox-sort)} .z{background:u\\rl(/x)}</style>`);
    expect(html).not.toMatch(/\\75 rl\(|u\\rl\(/);
    // The browser does not know blocked-function(), so the path stays as inert text.
    expect(html).toContain("blocked-function(/api/inbox-sort)");
  });

  it("removes cross-fade()", () => {
    const html = clean(`<div style="background:cross-fade(url(/a), url(/b), 50%)">a</div>`);
    expect(html).not.toMatch(/cross-fade\(/i);
  });

  it("removes @import, also with an escaped name", () => {
    const html = clean(`<style>@import "/api/counts"; @\\69mport "/api/counts"; @media (max-width:600px){.a{color:red}}</style>`);
    expect(html).not.toMatch(/@import|@\\69mport/i);
    expect(html).toContain("@media (max-width:600px)");
  });

  it("does not change a name in a URL or in a string", () => {
    const html = clean(
      `<style>.a{background:url("https://cdn.example/image-set(1).png")} .b{background:url(https://cdn.example/@import.png)} .c{font-family:"image-set(x)"}</style>`,
    );
    expect(html).toContain("/api/image?url=https%3A%2F%2Fcdn.example%2Fimage-set(1).png");
    expect(html).toContain("/api/image?url=https%3A%2F%2Fcdn.example%2F%40import.png");
    expect(html).toContain('"image-set(x)"');
    expect(html).not.toContain("blocked-");
  });

  it("keeps a property named src and other functions", () => {
    const html = clean(`<style>.a{color:rgb(1,2,3)} @font-face{font-family:x;src:url(data:font/woff2;base64,AA)}</style>`);
    expect(html).toContain("rgb(1,2,3)");
    expect(html).toContain("src:url(");
  });

  it("empties a relative url() and proxies a remote one", () => {
    const html = clean(`<div style="background:url(/logout)">a</div><div style="background:url(https://cdn.example/a.png)">b</div>`);
    expect(html).toContain("url(&quot;&quot;)");
    expect(html).toContain("/api/image?url=https%3A%2F%2Fcdn.example%2Fa.png");
  });

  it("proxies a URL after an apostrophe in a comment", () => {
    const html = clean(`<style>/* don't */ .a{background:url(https://cdn.example/a.png)} /* it's */</style>`);
    expect(html).toContain("/api/image?url=https%3A%2F%2Fcdn.example%2Fa.png");
  });

  it.each([
    ["a line feed", "\n"],
    ["a carriage return", "\r"],
    ["a form feed", "\f"],
  ])("ends a string with no closing quote at %s", (_name, end) => {
    const html = clean(
      `<style>.a{content:"open${end}} .b{background:image-set("/api/counts" 1x)} .c{background:url(https://cdn.example/c.png)}</style>`,
    );
    expect(html).not.toMatch(/image-set\(/i);
    expect(html).toContain("/api/image?url=https%3A%2F%2Fcdn.example%2Fc.png");
  });

  it.each([
    ["a long name", "a\\61".repeat(50_000)],
    ["a long name of escapes with spaces", "\\61 ".repeat(50_000)],
    ["many strings with no end", '"\n'.repeat(50_000)],
    ["many comments with no end", "/*".repeat(50_000)],
    ["many url( with no end", 'url("'.repeat(50_000)],
  ])("checks %s in linear time", (_name, css) => {
    const start = performance.now();
    clean(`<style>.a{x:${css}}</style>`);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("frame CSP", () => {
  it("lets images load only from the image proxy and the attachment route", () => {
    const doc = withFrameOrigin(emailDocument("<p>Hi</p>"), "https://mail.example");
    expect(doc).toContain(
      "img-src https://mail.example/api/image https://mail.example/api/attachments/ data:;",
    );
    expect(doc).not.toContain("'self'");
  });

  it("changes only the CSP, not the same text in the email", () => {
    const doc = withFrameOrigin(emailDocument("<p>__FRAME_IMAGE_SOURCES__</p>"), "https://mail.example");
    expect(doc).toContain("<p>__FRAME_IMAGE_SOURCES__</p>");
  });
});
