// Types and helpers that the server and the browser share.

export type ProviderKind = "google" | "microsoft" | "imap" | "hosted" | "demo";

export type AccountStatus = "active" | "reauth_required";

export interface AccountSummary {
  id: string;
  provider: ProviderKind;
  email: string;
  name: string;
  color: string;
  status: AccountStatus;
  /** The provider that the app shows. A demo account can look like a Gmail or a custom domain account. */
  look?: ProviderKind;
  /** The account opens the workspace in a browser with no session. A shared mailbox must not. */
  canSignIn?: boolean;
}

/** The provider to show for an account. */
export function shownProvider(account: { provider: ProviderKind; look?: ProviderKind }) {
  return account.look ?? account.provider;
}

export const FOLDERS = [
  "inbox",
  "unread",
  "starred",
  "sent",
  "drafts",
  "archive",
  "spam",
  "trash",
] as const;

export type Folder = (typeof FOLDERS)[number];

/**
 * A folder on the mail server. "unread" is not one: it is the inbox with
 * only the unread conversations.
 */
export type MailboxFolder = Exclude<Folder, "unread">;

export const FOLDER_LABELS: Record<Folder, string> = {
  inbox: "Inbox",
  unread: "Unread",
  starred: "Starred",
  sent: "Sent",
  drafts: "Drafts",
  archive: "Archive",
  spam: "Spam",
  trash: "Trash",
};

/**
 * The folders that AI sorting splits into Important and Promotions. Sent mail
 * and drafts come from the person, and spam and trash are mail to ignore.
 */
export const SORTED_FOLDERS: readonly Folder[] = ["inbox", "unread", "starred", "archive"];

export function isSortedFolder(folder: string | undefined) {
  return (SORTED_FOLDERS as readonly (string | undefined)[]).includes(folder);
}

/** The progress of the full sort of the person's inboxes. */
export interface InboxSortStatus {
  /** An inbox is not sorted to the end yet. */
  sorting: boolean;
  /** A server sorts an inbox now. */
  running: boolean;
  /** The inbox conversations that the current sort checked. */
  checked: number;
}

export function isFolder(value: string | undefined): value is Folder {
  return !!value && (FOLDERS as readonly string[]).includes(value);
}

export interface Address {
  name?: string;
  email: string;
}

export interface ThreadSummary {
  accountId: string;
  id: string;
  subject: string;
  snippet: string;
  participants: Address[];
  date: string; // ISO 8601
  unread: boolean;
  starred: boolean;
  messageCount: number;
  hasAttachments: boolean;
  /** RFC 5322 Message-ID headers of the messages in the conversation, if the provider has them. */
  messageIds?: string[];
  /** The same conversation in other accounts. `mergeDuplicates` sets this. */
  copies?: { accountId: string; id: string }[];
  /** The category from AI sorting, or from the person. Only inbox lists have it. */
  category?: ThreadCategory;
}

/** The categories of AI sorting. A conversation with no category shows with the important mail. */
export const THREAD_CATEGORIES = ["important", "promotion"] as const;

export type ThreadCategory = (typeof THREAD_CATEGORIES)[number];

export interface Attachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  contentId?: string;
  inline: boolean;
}

export interface Message {
  id: string;
  threadId: string;
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  subject: string;
  date: string;
  snippet: string;
  html?: string;
  text?: string;
  unread: boolean;
  starred: boolean;
  attachments: Attachment[];
  messageIdHeader?: string;
  references?: string[];
  /** Set if the message is a draft that the app can change. The mail server gives the ID. */
  draftId?: string;
  /** Set if the message is from a mailing list that has a List-Unsubscribe header. */
  unsubscribe?: Unsubscribe;
}

/** The ways to leave a mailing list, from the List-Unsubscribe header (RFC 2369). */
export interface Unsubscribe {
  /** An HTTPS address. */
  url?: string;
  /** A `mailto:` address. */
  mailto?: string;
  /** The sender accepts a POST to `url` with no other step (RFC 8058). */
  oneClick: boolean;
}

/** The method that the app uses to unsubscribe. Only "website" needs the person to leave the app. */
export function unsubscribeMethod(unsubscribe: Unsubscribe): "oneClick" | "email" | "website" | null {
  if (unsubscribe.url && unsubscribe.oneClick) return "oneClick";
  if (unsubscribe.mailto) return "email";
  if (unsubscribe.url) return "website";
  return null;
}

export interface Thread {
  accountId: string;
  id: string;
  subject: string;
  messages: Message[];
  starred: boolean;
  unread: boolean;
}

export type ThreadAction =
  | "archive"
  | "inbox"
  | "trash"
  | "spam"
  | "star"
  | "unstar"
  | "read"
  | "unread";

export const THREAD_ACTIONS: readonly ThreadAction[] = [
  "archive",
  "inbox",
  "trash",
  "spam",
  "star",
  "unstar",
  "read",
  "unread",
];

/** Actions that take the thread out of the current folder view. */
export function removesFromFolder(action: ThreadAction, folder: Folder) {
  // A conversation stays in Unread after you read it, so it does not go away while you read it.
  switch (action) {
    case "archive":
      return folder !== "archive";
    case "trash":
      return folder !== "trash";
    case "spam":
      return folder !== "spam";
    case "inbox":
      return folder !== "inbox" && folder !== "unread";
    case "unstar":
      return folder === "starred";
    default:
      return false;
  }
}

export function threadKey(accountId: string, threadId: string) {
  return `${accountId}:${threadId}`;
}

/** The conversation and its copies in other accounts. Actions go to all of them. */
export function threadRefs(thread: ThreadSummary) {
  return [thread, ...(thread.copies ?? [])].map((t) => ({ accountId: t.accountId, threadId: t.id }));
}

/**
 * Shows a conversation one time when it is in two or more accounts, for example
 * a message to your Gmail and Outlook addresses. Two conversations are the same
 * if they have a Message-ID in common. The newest copy keeps its place in the list.
 */
export function mergeDuplicates(threads: ThreadSummary[]): ThreadSummary[] {
  const owner = new Map<string, number>();
  const parent = threads.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
  threads.forEach((thread, i) => {
    for (const id of thread.messageIds ?? []) {
      const first = owner.get(id);
      if (first === undefined) owner.set(id, i);
      // Copies in one account are separate conversations there, so do not merge them.
      else if (threads[first].accountId !== thread.accountId) {
        const [a, b] = [root(first), root(i)];
        if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
      }
    }
  });

  const groups = new Map<number, ThreadSummary[]>();
  threads.forEach((thread, i) => {
    const group = groups.get(root(i)) ?? [];
    group.push(thread);
    groups.set(root(i), group);
  });

  return [...groups.values()].map((group) => {
    if (group.length === 1) return group[0];
    const [primary, ...copies] = [...group].sort((a, b) => b.date.localeCompare(a.date));
    return {
      ...primary,
      unread: group.some((t) => t.unread),
      starred: group.some((t) => t.starred),
      hasAttachments: group.some((t) => t.hasAttachments),
      copies: copies.map((t) => ({ accountId: t.accountId, id: t.id })),
    };
  });
}

export function formatAddress(address: Address) {
  return address.name ? `${address.name} <${address.email}>` : address.email;
}

export function displayName(address: Address) {
  return address.name || address.email.split("@")[0];
}

/**
 * Reads the addresses in a recipient field. A name can have a comma, for
 * example "Doe, Jane <jane@example.com>". Thus a comma in
 * quotes or in angle brackets does not separate addresses, and a part with
 * no "@" and no angle bracket joins the part after it.
 */
export function parseAddressList(input: string): Address[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  let angled = false;
  for (const char of input) {
    if (char === '"') quoted = !quoted;
    else if (char === "<" && !quoted) angled = true;
    else if (char === ">" && !quoted) angled = false;
    if ((char === "," || char === ";") && !quoted && !angled) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current);

  const merged: string[] = [];
  let pending = "";
  for (const part of parts) {
    const text = pending ? `${pending},${part}` : part;
    if (!text.trim()) continue;
    if (text.includes("@") || text.includes("<")) {
      merged.push(text);
      pending = "";
    } else {
      pending = text;
    }
  }
  if (pending.trim()) merged.push(pending);

  return merged
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const match = part.match(/^(.*)<([^>]+)>[\s.,;:]*$/);
      if (match) {
        const name = match[1].trim().replace(/^"|"$/g, "");
        return { name: name || undefined, email: cleanEmail(match[2]) };
      }
      return { email: cleanEmail(part) };
    });
}

/**
 * Removes the characters that come with an address from a sentence, a link, or
 * a web page: a "mailto:" prefix, brackets, quotes, punctuation at the end, and
 * characters that do not show. The mail providers reject an address that has them.
 */
function cleanEmail(text: string) {
  return text
    .replace(/[\u00AD\u200B-\u200F\u2060\uFEFF]/g, "")
    .trim()
    .replace(/^[<"'([]+/, "")
    .replace(/^mailto:/i, "")
    .replace(/[>"')\].,;:]+$/, "")
    .trim();
}

const EMAIL = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[^\s@<>()[\],;:".]+$/;

/** The address has the form that the mail providers accept. */
export function isEmail(email: string) {
  return EMAIL.test(email) && !email.includes("..");
}

export function formatListDate(iso: string, now = new Date()) {
  const date = new Date(iso);
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) {
    return date.toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
    });
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: sameYear ? undefined : "numeric",
  });
}

export function formatFullDate(iso: string) {
  return new Date(iso).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export const ACCOUNT_COLORS = [
  "#6366f1",
  "#ec4899",
  "#f59e0b",
  "#10b981",
  "#0ea5e9",
  "#8b5cf6",
  "#ef4444",
  "#14b8a6",
];

/** Returns the text color with the higher contrast on a hex background color. */
export function textOn(background: string) {
  const channel = (offset: number) => {
    const value = parseInt(background.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  // White has a luminance of 1. Zinc 900 (#18181b) has a luminance of about 0.01.
  return (1.05 / (luminance + 0.05)) >= ((luminance + 0.05) / 0.06) ? "#ffffff" : "#18181b";
}

/** A message as the reading pane gets it. `html` is a full, sanitized document. */
export interface RenderedMessage extends Omit<Message, "html"> {
  html?: string;
  hasQuote: boolean;
}

export interface RenderedThread extends Omit<Thread, "messages"> {
  messages: RenderedMessage[];
}

export interface AccountError {
  accountId: string;
  email: string;
  message: string;
  reauth: boolean;
}

/** The thread list adds this search parameter to the URLs that it loads early. */
export const PREFETCH_PARAM = "prefetch";

export function attachmentUrl(
  accountId: string,
  messageId: string,
  attachmentId: string,
  download = false,
) {
  const params = new URLSearchParams({ m: messageId, a: attachmentId });
  if (download) params.set("download", "1");
  return `/api/attachments/${accountId}?${params}`;
}

const countFormat = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

/** "7", "1,284" shows as "1.3K". Counts never need more precision in a badge. */
export function formatCount(value: number) {
  return value < 1000 ? String(value) : countFormat.format(value);
}

/**
 * Makes a pattern for the list of important senders from text that the person
 * typed: a full address, or a domain with or without "@". Other text gives undefined.
 */
export function importantSenderPattern(text: string) {
  const value = text.trim().toLowerCase().replace(/^mailto:/, "");
  const domain = /^@?([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/.exec(value)?.[1];
  if (domain) return value.length <= 254 ? `@${domain}` : undefined;
  return /^[^\s@<>()",;]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(value) && value.length <= 320 ? value : undefined;
}

/** The pattern matches the address. A domain pattern also matches its subdomains. */
export function senderMatches(pattern: string, sender: string) {
  if (!pattern.startsWith("@")) return sender === pattern;
  return sender.endsWith(pattern) || sender.endsWith(`.${pattern.slice(1)}`);
}

/** A sender from the person's mail, with the number of conversations from it. */
export interface KnownSender {
  email: string;
  count: number;
}

/**
 * Suggestions for the list of important senders: addresses and domains from
 * the person's mail that contain the text. Ones that start with the text come
 * first, then the ones with more conversations. Text that starts with "@" gives
 * only domains. Senders that the list already matches do not show. A full
 * address or domain in the text also shows, so the person can pick it.
 */
export function suggestImportantSenders(known: KnownSender[], listed: string[], text: string, limit = 8) {
  const value = text.trim().toLowerCase();
  const term = value.replace(/^@/, "");
  if (!term) return [];
  const counts = new Map<string, number>();
  for (const { email, count } of known) {
    if (listed.some((pattern) => senderMatches(pattern, email))) continue;
    if (!value.startsWith("@")) counts.set(email, (counts.get(email) ?? 0) + count);
    const domain = `@${email.split("@").pop()}`;
    counts.set(domain, (counts.get(domain) ?? 0) + count);
  }
  const starts = (pattern: string) => pattern.startsWith(term) || pattern.startsWith(`@${term}`);
  const shown = [...counts]
    .filter(([pattern]) => pattern.includes(term))
    .sort(
      ([a, countA], [b, countB]) =>
        Number(starts(b)) - Number(starts(a)) || countB - countA || a.localeCompare(b),
    )
    .map(([pattern]) => pattern)
    .slice(0, limit);
  // The typed text comes last while a suggestion starts with it, because the person can still type.
  const typed = importantSenderPattern(text);
  if (!typed || listed.includes(typed) || shown.includes(typed)) return shown;
  return shown.some((s) => s.startsWith(typed))
    ? [...shown.slice(0, limit - 1), typed]
    : [typed, ...shown.slice(0, limit - 1)];
}

/** A person from the person's mail, for the suggestions of the recipient fields. */
export interface Contact {
  email: string;
  name?: string;
  /** A larger value is a person that the person writes to more often. */
  count: number;
}

/**
 * The part of a recipient field after the last comma or semicolon: the address
 * that the person types now. A comma in quotes or in angle brackets is part of
 * an address, as in `parseAddressList`.
 */
export function lastRecipient(value: string) {
  let start = 0;
  let quoted = false;
  let angled = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char === '"') quoted = !quoted;
    else if (char === "<" && !quoted) angled = true;
    else if (char === ">" && !quoted) angled = false;
    else if ((char === "," || char === ";") && !quoted && !angled) start = index + 1;
  }
  return { start, text: value.slice(start).trim() };
}

/**
 * The text of a recipient field for the addresses. A comma and a space come
 * after each address. Text with no "@" gets angle brackets, so that
 * `parseAddressList` does not read it as part of the name of the next address.
 */
export function formatRecipients(addresses: Address[]) {
  return addresses
    .map((address) => {
      if (!address.name) return address.email.includes("@") ? `${address.email}, ` : `<${address.email}>, `;
      const name = address.name.replace(/["<>]/g, "").trim();
      return `${/[,;]/.test(name) ? `"${name}"` : name} <${address.email}>, `;
    })
    .join("");
}

/**
 * Puts a contact in place of the address that the person types now. A comma
 * and a space come after it, so the person can type the next address. The
 * field separates addresses at commas, so a name loses its commas.
 */
export function insertRecipient(value: string, contact: Contact) {
  const { start } = lastRecipient(value);
  const before = value.slice(0, start).trimEnd();
  const name = contact.name?.replace(/[",;<>]/g, "").trim();
  const address = name ? `${name} <${contact.email}>` : contact.email;
  return `${before}${before ? " " : ""}${address}, `;
}

/**
 * Suggestions for a recipient field: contacts whose address or name has a word
 * that starts with the text, then contacts whose address contains the text.
 * People that the person writes to more often come first in each group.
 * Addresses that the message already has do not show.
 */
export function suggestContacts(contacts: Contact[], text: string, exclude: string[], limit = 6) {
  const term = text.trim().toLowerCase().replace(/^["<]+/, "");
  if (!term) return [];
  const skip = new Set(exclude.map((e) => e.toLowerCase()));
  const words = (contact: Contact) =>
    [contact.email, ...contact.email.split(/[@._+-]/), ...(contact.name?.toLowerCase().split(/[\s.,'"()-]+/) ?? [])];
  const rank = (contact: Contact) => {
    if (skip.has(contact.email)) return 0;
    const name = contact.name?.toLowerCase() ?? "";
    if (contact.email.startsWith(term) || name.startsWith(term)) return 3;
    if (words(contact).some((w) => w.startsWith(term))) return 2;
    return contact.email.includes(term) || name.includes(term) ? 1 : 0;
  };
  return contacts
    .map((contact) => ({ contact, rank: rank(contact) }))
    .filter((c) => c.rank > 0)
    .sort((a, b) => b.rank - a.rank || b.contact.count - a.contact.count || a.contact.email.localeCompare(b.contact.email))
    .slice(0, limit)
    .map((c) => c.contact);
}

/**
 * The email frame lets images load only from the image proxy and the
 * attachment route, not from other paths of the app. A CSP source with a path
 * needs a full origin, and the app has more than one host (the demo host). So
 * the server writes this placeholder in the CSP, and the browser puts the
 * sources with its own origin in place of it.
 */
export const FRAME_IMAGE_SOURCES = "__FRAME_IMAGE_SOURCES__";

/** The email document for the frame, with the image sources of this origin in its CSP. */
export function withFrameOrigin(html: string, origin: string) {
  // The CSP is in the head, before the email, so the first match is the CSP.
  return html.replace(FRAME_IMAGE_SOURCES, () => `${origin}/api/image ${origin}/api/attachments/`);
}
