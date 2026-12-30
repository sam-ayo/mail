import { parse, serialize } from "parse5";
import sanitizeHtml from "sanitize-html";
import { FRAME_IMAGE_SOURCES } from "~/lib/mail";
import { proxiedImageUrl } from "./image-proxy.server";

// Selectors for quoted replies from common mail clients. The reading pane
// hides them until the person asks to see them.
const QUOTE_SELECTORS = [
  ".gmail_quote",
  "blockquote[type=cite]",
  ".yahoo_quoted",
  "#divRplyFwdMsg",
  "#divRplyFwdMsg ~ *",
  "#appendonsend ~ *",
  "#mail-editor-reference-message-container",
];

const QUOTE_MARKERS = /class="[^"]*(gmail_quote|yahoo_quoted)|type="cite"|id="(divRplyFwdMsg|appendonsend|mail-editor-reference-message-container)"/;

// "max-width:100%" applies only to images outside tables. In a table cell,
// a browser calculates the minimum width of such an image as 0. Then the cell
// can become 0 px wide, and the image does not show. Wide tables scale down
// with the frame, see EmailFrame.
//
// In dark mode, the frame inverts the email and turns the hue back, so most
// colours keep their hue. The frame is transparent in both themes, so the email shows on the
// colour of the message card. Images and background images get a second inversion,
// so they show with their true colours. The parent sets the "dark" class.
// The body background must stay transparent, also over an inline style on the
// body. If not, the browser paints it on the canvas, outside the inversion,
// and the inverted light text shows on a white background.
// The frame always uses the light colour scheme. If the email also applied
// its own dark styles, the inversion would turn its light text dark again.
// The frame is as tall as the email, so its document must not scroll. A wide
// email gets a scale transform, but its layout keeps the full height. If the
// document could scroll, the wheel or the finger would scroll the email inside
// the frame, and the conversation would not move.
const BASE_STYLES = `
html,body{margin:0;padding:0;background:transparent;color:#18181b}
html,html:root{overflow:hidden !important}
html body,html:root{height:auto !important;min-height:0 !important}
body{font:14px/1.55 -apple-system,BlinkMacSystemFont,"Inter","Segoe UI",sans-serif;overflow-wrap:anywhere;padding:4px 2px}
img{height:auto}
img:not(table img){max-width:100%}
table{max-width:100%}
td,th{overflow-wrap:break-word}
pre{white-space:pre-wrap}
a{color:#4f46e5}
body.hide-quotes ${QUOTE_SELECTORS.join(", body.hide-quotes ")}{display:none !important}
html,html:root{color-scheme:light only !important}
html.dark{background:transparent}
html.dark body{background:transparent !important;filter:invert(1) hue-rotate(180deg)}
html.dark body :is(img,video,picture,svg,[background],[style*="background-image"]):not(:is([background],[style*="background-image"]) *){filter:invert(1) hue-rotate(180deg)}
`;

// The frame loads nothing from other servers. Remote images go through the
// app's image proxy, so senders do not get the reader's IP address. Remote
// stylesheets and fonts do not load, and the email shows with other fonts.
// Images load only from the image proxy and the attachment route. Other paths
// of the app would get the session cookie, so an email could start an action
// of the app when it opens. The browser fills in the sources (withFrameOrigin).
const CSP = `default-src 'none'; img-src ${FRAME_IMAGE_SOURCES} data:; style-src 'unsafe-inline'; font-src data:`;

// A url() in CSS: in double quotes, in single quotes, or with no quotes. A
// quoted URL can have parentheses. A URL with no quotes can have them only
// with a backslash escape, as in "url(a\(1\).png)". Each character can match
// only one branch, so a long bad url() in an email cannot make the match slow.
const CSS_URL = /url\(\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|((?:[^"'()\\\s]|\\(?:[0-9a-f]{6}|[0-9a-f]{1,5}(?![0-9a-f]))\s?|\\[^0-9a-f\n])*))\s*\)/gi;
const CSS_ESCAPE = /\\(?:([0-9a-f]{1,6})\s?|(.))/gi;

/** Removes the CSS escapes from a URL, so "\)" gives ")" and "\20 " gives a space. */
function unescapeCss(value: string) {
  return value.replace(CSS_ESCAPE, (_match, hex: string | undefined, char: string | undefined) => {
    if (char !== undefined) return char;
    const code = parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
  });
}

// A CSS name, which can have escapes, as in "\69mage-set". Each character can
// match only one branch, so a long name in an email cannot make the match slow.
const CSS_NAME = String.raw`(?:[\w-]|\\(?:[0-9a-f]{1,6}(?![0-9a-f])\s?|[^0-9a-f\n]))+`;
// A quoted CSS string. Its text is not CSS, so the scan skips it. A browser
// ends a string with no closing quote at a line break (LF, CR, or form
// feed), and so does this.
const CSS_STRING = String.raw`"(?:[^"\\\n\r\f]|\\[\s\S])*(?:"|(?=[\n\r\f])|$)|'(?:[^'\\\n\r\f]|\\[\s\S])*(?:'|(?=[\n\r\f])|$)`;
// A CSS comment. A comment with no end goes to the end of the CSS, as in a browser.
const CSS_COMMENT = String.raw`/\*[\s\S]*?(?:\*/|$)`;
/**
 * One scan from left to right: a url() (groups 1 to 3), a comment or a
 * string (4), an at-rule name (5), or a name, with the "(" of a function
 * (6 and 7). A url(), a comment, or a string is one token, so a name or an
 * apostrophe in it does not count. Each branch always matches to the end of
 * its token, so the scan does not read the same text again, and a long
 * name or string in an email cannot make it slow.
 */
const CSS_TOKEN = new RegExp(
  `${CSS_URL.source}|(${CSS_COMMENT}|${CSS_STRING})|@(${CSS_NAME})|(${CSS_NAME})(\\()?`,
  "gi",
);
// Functions that load an image from a URL in a string, with no url(), or
// that contain such images. The proxy cannot change those URLs, so the
// functions go. src() is the newer name of url().
const STRING_URL_FUNCTIONS = /^(?:-webkit-)?(?:image-set|cross-fade)$|^src$/i;

/**
 * Changes the remote URLs in CSS to proxy URLs, and removes the CSS that
 * could load a URL past the proxy: the functions that load a URL from a
 * string, @import, and function and at-rule names with escapes. A browser
 * reads "\75 rl(" as "url(", but CSS_URL finds only the plain name.
 */
function proxyCssUrls(css: string) {
  return css.replace(
    CSS_TOKEN,
    (
      match,
      double: string | undefined,
      single: string | undefined,
      bare: string | undefined,
      skipped: string | undefined,
      atRule: string | undefined,
      name: string | undefined,
      call: string | undefined,
    ) => {
      if (skipped !== undefined) return match;
      if (atRule !== undefined) return atRule.includes("\\") || /^import$/i.test(atRule) ? "@blocked-rule" : match;
      if (name !== undefined) {
        const blocked = call && (name.includes("\\") || STRING_URL_FUNCTIONS.test(name));
        return blocked ? "blocked-function(" : match;
      }
      const url = unescapeCss(double ?? single ?? bare ?? "");
      const safe = emailImageUrl(url);
      // A proxy URL has no double quote, backslash, or line break, so it needs no escape here.
      return safe === url ? match : `url("${safe}")`;
    },
  );
}

/**
 * The URL of an image in an email: a remote URL goes through the proxy, and a
 * data: image stays. Other URLs go. A relative URL would load from this app
 * with the session cookie of the reader, so the sender could make a request
 * to the app when the reader opens the email.
 */
function emailImageUrl(src: string) {
  const url = src.trim();
  if (/^(https?:)?\/\//i.test(url)) return proxiedImageUrl(url);
  if (/^data:image\//i.test(url)) return url;
  return "";
}

// sanitize-html gives the text of a <style> tag as it is, with no filter.
// The HTML parser also ends a <style> tag at the first "</style".
const STYLE_TAG = /(<style\b[^>]*>)([\s\S]*?)(<\/style)/gi;

interface Options {
  /** Maps a Content-ID to a URL, for inline images. */
  resolveCid: (contentId: string) => string | undefined;
}

/** The size in pixels from the attribute or from the style, or undefined. */
function imageSize(attribs: Record<string, string>, name: "width" | "height") {
  const fromStyle = attribs.style?.match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*(\\d+(?:\\.\\d+)?)(px)?\\s*(?:!important)?\\s*(?:;|$)`, "i"));
  const value = fromStyle ? Number(fromStyle[1]) : attribs[name] !== undefined ? Number(attribs[name]) : NaN;
  return Number.isNaN(value) ? undefined : value;
}

/**
 * An image that the reader cannot see tells the sender when the email opens.
 * The size can be in the attributes or in the style.
 */
function isTrackingPixel(attribs: Record<string, string>) {
  const width = imageSize(attribs, "width");
  const height = imageSize(attribs, "height");
  if (width === 0 || height === 0) return true;
  if (/(?:^|;)\s*display\s*:\s*none/i.test(attribs.style ?? "")) return true;
  return width !== undefined && height !== undefined && width <= 1 && height <= 1;
}

/** Proxies the remote URLs in the style and background of each element. */
function proxyAttributeUrls(tagName: string, attribs: Record<string, string>) {
  const next = { ...attribs };
  if (next.style) next.style = proxyCssUrls(next.style);
  if (next.background) next.background = emailImageUrl(next.background);
  return { tagName, attribs: next };
}

export function sanitizeEmailHtml(html: string, { resolveCid }: Options) {
  // Parse the HTML as a browser does, then serialize it again. Many emails
  // have tag errors, such as an extra "</tr>". A browser ignores it, but the
  // parser of sanitize-html closes the parent table, and the layout breaks.
  html = serialize(parse(html));
  html = html.replace(STYLE_TAG, (_match, open: string, css: string, close: string) => open + proxyCssUrls(css) + close);
  return sanitizeHtml(html, {
    allowedTags: [
      ...sanitizeHtml.defaults.allowedTags,
      // The frame parser moves the attributes of this <body> tag, such as a
      // maximum width, to the body of the frame. A browser does the same with
      // the original email. A wrapper element would break CSS such as "body > p".
      "body",
      "img",
      "style",
      "center",
      "font",
      "h1",
      "h2",
      "span",
      "u",
      "s",
      "strike",
      "big",
      "small",
      "col",
      "colgroup",
    ],
    nonTextTags: ["script", "style", "textarea", "option", "noscript", "title"],
    allowVulnerableTags: true,
    allowedAttributes: {
      "*": [
        "style",
        "class",
        "id",
        "align",
        "valign",
        "width",
        "height",
        "bgcolor",
        "border",
        "color",
        "dir",
        "lang",
        "title",
        "type",
      ],
      a: ["href", "name", "target", "rel"],
      img: ["src", "alt"],
      font: ["face", "size"],
      body: ["background"],
      table: ["cellpadding", "cellspacing", "background"],
      td: ["colspan", "rowspan", "nowrap", "background"],
      th: ["colspan", "rowspan", "nowrap", "background"],
      col: ["span"],
      colgroup: ["span"],
    },
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowedSchemesByTag: { img: ["http", "https", "data"] },
    allowProtocolRelative: false,
    transformTags: {
      a: (tagName, attribs) => ({
        tagName,
        attribs: { ...attribs, target: "_blank", rel: "noopener noreferrer" },
      }),
      img: (tagName, attribs) => {
        if (attribs.src?.startsWith("cid:")) {
          const url = resolveCid(attribs.src.slice(4));
          return { tagName, attribs: { ...attribs, src: url ?? "" } };
        }
        return { tagName, attribs: attribs.src ? { ...attribs, src: emailImageUrl(attribs.src) } : attribs };
      },
      "*": proxyAttributeUrls,
    },
    exclusiveFilter: (frame) => frame.tag === "img" && isTrackingPixel(frame.attribs),
  });
}

/** Wraps sanitized HTML in a document for a sandboxed iframe. */
export function emailDocument(body: string) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="${CSP}"><base target="_blank"><style>${BASE_STYLES}</style></head><body class="hide-quotes">${body}</body></html>`;
}

export function hasQuotedHtml(html: string) {
  return QUOTE_MARKERS.test(html);
}

/** The text of an email body, for an AI agent. */
export function htmlToText(html: string) {
  return sanitizeHtml(html.replace(/<(br|\/p|\/div|\/tr|\/li|\/h\d)[^>]*>/gi, "$&\n"), {
    allowedTags: [],
    allowedAttributes: {},
    nonTextTags: ["style", "script", "head", "title", "noscript"],
  })
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
