import type { MessageStructureObject } from "imapflow";
import sanitizeHtml from "sanitize-html";
import { decodeEntities, snippetFromText } from "../util.server";

// The list preview of an IMAP message. The list fetch gets only the envelope
// and the body structure, so the preview needs the start of one text part.
// A partial fetch of that part (BODY.PEEK[part]<0.n>) keeps a page of the list
// small: the app never downloads attachments or whole messages for the list.

/** The bytes to fetch of a text/plain part. A preview needs about 160 characters. */
const PLAIN_BYTES = 4 * 1024;
/** An HTML part starts with styles and markup, so it needs more bytes for the same text. */
const HTML_BYTES = 24 * 1024;

export interface PreviewPart {
  /** The IMAP section number, for example "1" or "1.2". */
  part: string;
  html: boolean;
  /** The Content-Transfer-Encoding, lower case. */
  encoding: string;
  charset: string;
  /** The number of bytes to fetch. */
  maxLength: number;
}

const isAttachment = (node: MessageStructureObject) =>
  node.disposition === "attachment" || !!node.dispositionParameters?.filename || !!node.parameters?.name;

/**
 * The part whose text makes the preview: the first text/plain part that is not
 * an attachment, else the first such text/html part. A forwarded message
 * (message/rfc822) and attachments give no preview. Undefined means no part fits.
 */
export function previewPart(structure: MessageStructureObject | undefined): PreviewPart | undefined {
  if (!structure) return undefined;
  const candidates: { node: MessageStructureObject; part: string }[] = [];
  const walk = (node: MessageStructureObject) => {
    if (node.type === "message/rfc822") return;
    if (node.childNodes?.length) {
      node.childNodes.forEach(walk);
      return;
    }
    if (isAttachment(node)) return;
    // A message that is not multipart has one part, section 1.
    candidates.push({ node, part: node.part ?? "1" });
  };
  walk(structure);
  const found =
    candidates.find((c) => c.node.type === "text/plain") ?? candidates.find((c) => c.node.type === "text/html");
  if (!found) return undefined;
  const html = found.node.type === "text/html";
  return {
    part: found.part,
    html,
    encoding: (found.node.encoding ?? "7bit").toLowerCase(),
    charset: found.node.parameters?.charset ?? "utf-8",
    maxLength: html ? HTML_BYTES : PLAIN_BYTES,
  };
}

/** Decodes quoted-printable. A cut "=X" at the end of a partial fetch is dropped. */
function decodeQuotedPrintable(input: Buffer) {
  const text = input.toString("latin1").replace(/=(\r?\n|$)/g, "").replace(/=[0-9A-Fa-f]?$/, "");
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const hex = text[i] === "=" ? text.slice(i + 1, i + 3) : "";
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else bytes.push(text.charCodeAt(i) & 0xff);
  }
  return Buffer.from(bytes);
}

/** Decodes base64. A partial fetch can end inside a group of 4 characters, so the rest is dropped. */
function decodeBase64(input: Buffer) {
  const clean = input.toString("latin1").replace(/[^A-Za-z0-9+/=]/g, "");
  return Buffer.from(clean.slice(0, clean.length - (clean.length % 4)), "base64");
}

function decodeCharset(bytes: Buffer, charset: string) {
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset.trim().toLowerCase());
  } catch {
    // An unknown charset label. Most mail is ASCII or UTF-8.
    decoder = new TextDecoder("utf-8");
  }
  // A partial fetch can cut a multi-byte character, which decodes to U+FFFD at the end.
  return decoder.decode(bytes).replace(/�+$/, "");
}

/**
 * The text of an HTML part. sanitize-html, not sanitize.server, so the IMAP
 * provider does not load the image proxy and its environment.
 */
function htmlToText(html: string) {
  const text = sanitizeHtml(html.replace(/<(br|\/p|\/div|\/tr|\/li|\/h\d)[^>]*>/gi, "$& "), {
    allowedTags: [],
    allowedAttributes: {},
    nonTextTags: ["style", "script", "head", "title", "noscript"],
  });
  // sanitize-html escapes the text, so decode it once.
  return decodeEntities(text);
}

/** Text that mail apps hide, which marketing mail puts after its preheader. */
const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠎​-‏‪-‮⁠-⁤⁪-⁯ㅤ﻿ﾠ]/g;

/**
 * The preview text of the start of a part. `decoded` is true when the server
 * sent the part with FETCH BINARY, so it has no transfer encoding.
 */
export function previewFromPart(content: Buffer, part: PreviewPart, decoded = false) {
  let bytes = content;
  if (!decoded && part.encoding === "base64") bytes = decodeBase64(content);
  else if (!decoded && part.encoding === "quoted-printable") bytes = decodeQuotedPrintable(content);
  let text = decodeCharset(bytes, part.charset);
  if (part.html) {
    // The fetch can end inside a tag or a style block. Drop that cut end.
    text = text.replace(/<(style|script|head|title)\b(?![\s\S]*<\/\1>)[\s\S]*$/i, "").replace(/<[^>]*$/, "");
    text = htmlToText(text);
  }
  return snippetFromText(text.replace(INVISIBLE, ""));
}
