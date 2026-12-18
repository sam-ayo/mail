import type { MessageStructureObject } from "imapflow";
import { describe, expect, it, vi } from "vitest";


const { previewFromPart, previewPart } = await import("./imap-preview.server");

// Body structures in the form that imapflow parses them from BODYSTRUCTURE.
const plain = (part?: string, extra: Partial<MessageStructureObject> = {}): MessageStructureObject =>
  ({ ...(part && { part }), type: "text/plain", parameters: { charset: "utf-8" }, encoding: "7bit", size: 100, ...extra }) as MessageStructureObject;
const html = (part?: string, extra: Partial<MessageStructureObject> = {}): MessageStructureObject =>
  ({ ...(part && { part }), type: "text/html", parameters: { charset: "utf-8" }, encoding: "quoted-printable", size: 9000, ...extra }) as MessageStructureObject;
const multipart = (type: string, childNodes: MessageStructureObject[], part?: string): MessageStructureObject =>
  ({ ...(part && { part }), type: `multipart/${type}`, childNodes }) as MessageStructureObject;
const pdf = (part: string): MessageStructureObject =>
  ({ part, type: "application/pdf", encoding: "base64", disposition: "attachment", dispositionParameters: { filename: "a.pdf" } }) as MessageStructureObject;

/** The preview of a part, as the list makes it from the fetched bytes. */
function preview(structure: MessageStructureObject, content: string | Buffer, decoded = false) {
  const part = previewPart(structure);
  if (!part) throw new Error("no preview part");
  return previewFromPart(Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"), part, decoded);
}

describe("previewPart", () => {
  it("uses section 1 for a message that is not multipart", () => {
    expect(previewPart(plain())).toMatchObject({ part: "1", html: false, maxLength: 4096 });
  });

  it("prefers text/plain in multipart/alternative", () => {
    expect(previewPart(multipart("alternative", [html("1"), plain("2")]))).toMatchObject({ part: "2", html: false });
  });

  it("finds the text in an alternative part inside multipart/mixed with an attachment", () => {
    const structure = multipart("mixed", [multipart("alternative", [plain("1.1"), html("1.2")], "1"), pdf("2")]);
    expect(previewPart(structure)).toMatchObject({ part: "1.1" });
  });

  it("uses text/html when the message has no text/plain part, and fetches more of it", () => {
    expect(previewPart(html())).toMatchObject({ part: "1", html: true, encoding: "quoted-printable", maxLength: 24576 });
  });

  it("gives no part for attachments only, a forwarded message, or no structure", () => {
    expect(previewPart(multipart("mixed", [pdf("1"), pdf("2")]))).toBeUndefined();
    expect(previewPart(plain(undefined, { disposition: "attachment" }))).toBeUndefined();
    expect(
      previewPart(multipart("mixed", [{ part: "1", type: "message/rfc822", childNodes: [plain("1")] } as MessageStructureObject])),
    ).toBeUndefined();
    expect(previewPart(undefined)).toBeUndefined();
  });

  it("skips a text file attachment and uses the body", () => {
    const structure = multipart("mixed", [plain("1", { disposition: "attachment", dispositionParameters: { filename: "log.txt" } }), html("2")]);
    expect(previewPart(structure)).toMatchObject({ part: "2", html: true });
  });
});

describe("previewFromPart", () => {
  it("collapses the white space of plain text", () => {
    expect(preview(plain(), "Hi team,\r\n\r\nThe   deploy is done.\r\n")).toBe("Hi team, The deploy is done.");
  });

  it("cuts the preview at 160 characters", () => {
    expect(preview(plain(), "word ".repeat(100))).toHaveLength(160);
  });

  it("decodes quoted-printable HTML and leaves out styles, scripts and tags", () => {
    const body = [
      "<html><head><style>body { color: red; }=0A.x{}</style><title>Newsletter</title></head>",
      '<body><div style=3D"display:none">Spring sale starts today</div><p>Hello Ada &amp; Grace,</p>=',
      "",
      "<script>alert(1)</script><p>Caf=C3=A9 opens at 9&nbsp;am &#8212; see you.</p></body></html>",
    ].join("\r\n");
    expect(preview(html(), body)).toBe("Spring sale starts today Hello Ada & Grace, Café opens at 9 am — see you.");
  });

  it("decodes base64 UTF-8 text, also when the partial fetch cuts it mid-character", () => {
    const encoded = Buffer.from("Grüße aus Köln — 東京にも").toString("base64").replace(/(.{20})/g, "$1\r\n");
    expect(preview(plain(undefined, { encoding: "base64" }), encoded)).toBe("Grüße aus Köln — 東京にも");
    // A fetch of 4 KB can end anywhere: in a base64 group, or after half of a multi-byte character.
    const cut = Buffer.from("Grüße aus Köln — 東京にも").toString("base64").slice(0, 38);
    expect(preview(plain(undefined, { encoding: "base64" }), cut)).toBe("Grüße aus Köln — 東");
  });

  it("decodes ISO-8859-1 quoted-printable text", () => {
    const part = plain(undefined, { encoding: "quoted-printable", parameters: { charset: "ISO-8859-1" } });
    expect(preview(part, "D=E9j=E0 vu: la r=E9union est d=E9plac=E9e =C0 lundi.=")).toBe("Déjà vu: la réunion est déplacée À lundi.");
  });

  it("decodes windows-1252 and falls back to UTF-8 for an unknown charset", () => {
    expect(preview(plain(undefined, { parameters: { charset: "windows-1252" } }), Buffer.from([0x93, 0x48, 0x69, 0x94]))).toBe("“Hi”");
    expect(preview(plain(undefined, { parameters: { charset: "x-unknown" } }), Buffer.from("naïve", "utf8"))).toBe("naïve");
  });

  it("drops an HTML tail that the partial fetch cut inside a tag or a style block", () => {
    expect(preview(html(undefined, { encoding: "7bit" }), "<p>Your order shipped.</p><a href=\"https://exa")).toBe("Your order shipped.");
    expect(preview(html(undefined, { encoding: "7bit" }), "<p>Receipt attached.</p><style>.a{color:red}.b{")).toBe("Receipt attached.");
  });

  it("gives an empty preview when the fetched HTML is only the head", () => {
    expect(preview(html(undefined, { encoding: "7bit" }), "<html><head><style>" + ".x{}".repeat(50))).toBe("");
  });

  it("removes the invisible filler that marketing mail puts after its preheader", () => {
    expect(preview(plain(), "Big news inside‌͏­‌͏­ and more")).toBe("Big news inside and more");
  });

  it("does not decode again a part that the server sent with FETCH BINARY", () => {
    const part = plain(undefined, { encoding: "base64" });
    expect(preview(part, Buffer.from("Already decoded text"), true)).toBe("Already decoded text");
  });
});
