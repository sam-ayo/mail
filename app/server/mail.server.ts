import { createHash } from "node:crypto";
import type {
  AccountError,
  Folder,
  Message,
  RenderedMessage,
  RenderedThread,
  ThreadAction,
  ThreadCategory,
  ThreadSummary,
} from "~/lib/mail";
import { attachmentUrl, isEmail, threadKey, unsubscribeMethod } from "~/lib/mail";
import type { Account } from "./accounts.server";
import { getAccount, listAccounts } from "./accounts.server";
import { createDemoProvider } from "./providers/demo.server";
import { createGmailProvider } from "./providers/gmail.server";
import { createHostedProvider } from "./providers/hosted.server";
import { createImapProvider } from "./providers/imap.server";
import { createOutlookProvider } from "./providers/outlook.server";
import type { MailProvider, OutgoingAttachment, OutgoingMessage } from "./providers/types";
import { ProviderAuthError, ProviderError } from "./providers/types";
import { repairMojibake } from "./mojibake.server";
import { emailDocument, hasQuotedHtml, sanitizeEmailHtml } from "./sanitize.server";
import { aiSortingOn, categoriesFor } from "./triage.server";
import { errorMessage, parseAddresses } from "./util.server";
import { safeRequest } from "./safe-net.server";
import { rateLimit } from "./rate-limit.server";

/**
 * The most messages that a workspace can send in one hour, from all paths
 * together: the web app, the MCP tools, the upload URL, and unsubscribe
 * emails. It limits the damage of a stolen session or token, and of an agent
 * that an email tricks into a send loop.
 */
export const SENDS_PER_HOUR = 100;

/** Counts one send for the workspace. Throws a 429 error when the workspace sent too many in the last hour. */
async function countSend(userId: string) {
  if (!(await rateLimit(`send:${userId}`, SENDS_PER_HOUR, 60 * 60))) {
    throw new ProviderError("You sent too many messages in the last hour. Try again later.", 429);
  }
}

export function providerFor(account: Account): MailProvider {
  switch (account.provider) {
    case "google":
      return createGmailProvider(account);
    case "microsoft":
      return createOutlookProvider(account);
    case "imap":
      return createImapProvider(account);
    case "hosted":
      return createHostedProvider(account);
    case "demo":
      return createDemoProvider(account);
  }
}

export async function requireAccount(userId: string, accountId: string) {
  const account = await getAccount(userId, accountId);
  if (!account) throw new ProviderError("Account not found", 404);
  return account;
}

function toAccountError(account: Account, error: unknown): AccountError {
  return {
    accountId: account.id,
    email: account.email,
    message: errorMessage(error),
    reauth: error instanceof ProviderAuthError,
  };
}

// A cursor holds one provider cursor for each account that has more pages.
function encodeCursor(cursors: Record<string, string>) {
  return Object.keys(cursors).length
    ? Buffer.from(JSON.stringify(cursors)).toString("base64url")
    : undefined;
}

function decodeCursor(cursor: string | null): Record<string, string> | null {
  if (!cursor) return null;
  try {
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

// The list of all accounts waits for each account. One mail server that does
// not answer must not hold the mail of the other accounts.
/** The time that a list waits for one account. A normal answer takes less than one second. */
const LIST_TIMEOUT_MS = 8000;
/** The shorter wait for an account that was slow a short time ago. */
const SLOW_LIST_TIMEOUT_MS = 2000;
const SLOW_ACCOUNT_MS = 2 * 60_000;
/** The time until which each slow account gets the shorter wait. */
const slowAccounts = new Map<string, number>();

async function withListLimit<T>(account: Account, list: Promise<T>): Promise<T> {
  const slow = (slowAccounts.get(account.id) ?? 0) > Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      slowAccounts.set(account.id, Date.now() + SLOW_ACCOUNT_MS);
      reject(new ProviderError("The mail server did not answer in time. Try again later.", 504));
    }, slow ? SLOW_LIST_TIMEOUT_MS : LIST_TIMEOUT_MS);
  });
  // The list can fail after the limit. That error has no other listener.
  list.catch(() => {});
  try {
    const result = await Promise.race([list, limit]);
    slowAccounts.delete(account.id);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/** A list of one category lists this many times the usual number of conversations. */
const CATEGORY_LIST_FACTOR = 5;

export interface ThreadListResult {
  threads: ThreadSummary[];
  nextCursor?: string;
  errors: AccountError[];
}

/**
 * Lists threads for one account, or for all accounts when `scope` is "all".
 * The unified view asks each account in parallel and merges by date.
 */
export async function listThreads(
  userId: string,
  options: {
    scope: string;
    folder: Folder;
    query?: string;
    cursor: string | null;
    /**
     * List only the conversations of this category. Mail with no category is
     * important. Most mail can be in one category, so each account lists more.
     */
    category?: ThreadCategory;
  },
  /** The user's accounts, if the caller has them. Then no query is necessary. */
  userAccounts?: Account[],
): Promise<ThreadListResult> {
  const all = userAccounts ?? (await listAccounts(userId));
  const accounts = options.scope === "all" ? all : all.filter((a) => a.id === options.scope);
  if (options.scope !== "all" && accounts.length === 0) {
    throw new ProviderError("Account not found", 404);
  }

  const cursors = decodeCursor(options.cursor);
  // On a later page, skip accounts that have no more pages.
  const active = cursors ? accounts.filter((a) => cursors[a.id]) : accounts;
  const pageSize = accounts.length > 1 ? 20 : 30;
  const category = options.category;
  const limit = category ? pageSize * CATEGORY_LIST_FACTOR : pageSize;
  // A search from Inbox or Unread looks in all mail, as the search box says.
  const allMail = Boolean(options.query) && (options.folder === "inbox" || options.folder === "unread");
  const inCategory = (categories: Map<string, ThreadCategory>, accountId: string, id: string) =>
    (categories.get(threadKey(accountId, id)) ?? "important") === category;

  const results = await Promise.all(
    active.map(async (account) => {
      try {
        const page = await withListLimit(
          account,
          providerFor(account).listThreads({
            // Unread is the inbox with only the unread conversations.
            ...(allMail
              ? { folder: "inbox", allMail }
              : options.folder === "unread"
                ? { folder: "inbox", unread: true }
                : { folder: options.folder }),
            query: options.query || undefined,
            cursor: cursors?.[account.id],
            limit,
            // Gmail then gets the summaries of the conversations in the category only.
            skip: category
              ? async (ids) => {
                  const categories = await categoriesFor(ids.map((id) => ({ accountId: account.id, id })));
                  return new Set(ids.filter((id) => !inCategory(categories, account.id, id)));
                }
              : undefined,
          }),
        );
        if (category) {
          // Other providers ignore the skip option.
          const categories = await categoriesFor(page.threads);
          page.threads = page.threads.filter((t) => inCategory(categories, t.accountId, t.id));
        }
        return { account, page };
      } catch (error) {
        return { account, error: toAccountError(account, error) };
      }
    }),
  );

  const threads: ThreadSummary[] = [];
  const nextCursors: Record<string, string> = {};
  const errors: AccountError[] = [];
  for (const result of results) {
    if (result.error) {
      errors.push(result.error);
      continue;
    }
    for (const thread of result.page!.threads) {
      threads.push({ ...thread, subject: repairMojibake(thread.subject), snippet: repairMojibake(thread.snippet) });
    }
    if (result.page!.nextCursor) nextCursors[result.account.id] = result.page!.nextCursor;
  }
  threads.sort((a, b) => b.date.localeCompare(a.date));
  return { threads, nextCursor: encodeCursor(nextCursors), errors };
}

// Sanitized email bodies. The parse and the sanitizer use most of the CPU
// time of a conversation load, and the same messages load many times. The
// key is a hash of the raw HTML and the inline image URLs, so a changed
// message gets a new entry. The cache is in memory only, so no mail content
// stays on a disk.
const sanitizedCache = new Map<string, string>();
const SANITIZED_CACHE_CHARS = 32 * 1024 * 1024;
let sanitizedCacheChars = 0;

function sanitizeCached(html: string, byContentId: Map<string, string>) {
  const hash = createHash("sha256").update(html);
  for (const [cid, url] of byContentId) hash.update(`\0${cid}\0${url}`);
  const key = hash.digest("base64url");

  const cached = sanitizedCache.get(key);
  if (cached !== undefined) {
    // Move the entry to the end, so the oldest entries go first.
    sanitizedCache.delete(key);
    sanitizedCache.set(key, cached);
    return cached;
  }
  const clean = sanitizeEmailHtml(html, { resolveCid: (cid) => byContentId.get(cid) });
  if (clean.length > SANITIZED_CACHE_CHARS / 8) return clean;
  sanitizedCache.set(key, clean);
  sanitizedCacheChars += clean.length;
  for (const [oldKey, oldClean] of sanitizedCache) {
    if (sanitizedCacheChars <= SANITIZED_CACHE_CHARS) break;
    sanitizedCache.delete(oldKey);
    sanitizedCacheChars -= oldClean.length;
  }
  return clean;
}

function renderMessage(accountId: string, raw: Message): RenderedMessage {
  const message: Message = {
    ...raw,
    subject: repairMojibake(raw.subject),
    snippet: repairMojibake(raw.snippet),
    html: repairMojibake(raw.html),
    text: repairMojibake(raw.text),
  };
  const { html, ...rest } = message;
  if (!html) return { ...rest, hasQuote: false };
  const byContentId = new Map(
    message.attachments
      .filter((a) => a.contentId)
      .map((a) => [a.contentId!, attachmentUrl(accountId, message.id, a.id)]),
  );
  const clean = sanitizeCached(html, byContentId);
  return {
    ...rest,
    // Inline images show in the body, so do not list them as attachments too.
    attachments: message.attachments.filter(
      (a) => !(a.contentId && html.includes(`cid:${a.contentId}`)),
    ),
    html: emailDocument(clean),
    hasQuote: hasQuotedHtml(clean),
  };
}

export async function loadThread(
  userId: string,
  accountId: string,
  threadId: string,
  /** The user's accounts, if the caller has them. Then no query is necessary. */
  userAccounts?: Account[],
): Promise<RenderedThread> {
  const account = userAccounts
    ? userAccounts.find((a) => a.id === accountId)
    : await requireAccount(userId, accountId);
  if (!account) throw new ProviderError("Account not found", 404);
  const thread = await providerFor(account).getThread(threadId);
  return {
    ...thread,
    subject: repairMojibake(thread.subject),
    messages: thread.messages.map((m) => renderMessage(account.id, m)),
  };
}

export async function modifyThread(
  userId: string,
  accountId: string,
  threadId: string,
  action: ThreadAction,
) {
  const account = await requireAccount(userId, accountId);
  const result = await providerFor(account).modifyThread(threadId, action);
  return { threadId: result?.threadId ?? threadId };
}

/** With a draft ID, the provider also removes that draft from the mail server. */
export async function sendMessage(
  userId: string,
  accountId: string,
  message: OutgoingMessage,
  draftId?: string,
) {
  const account = await requireAccount(userId, accountId);
  await countSend(userId);
  await providerFor(account).send(message, { draftId });
}

/** Saves a draft on the mail server. Returns the draft ID, which can change with each save. */
export async function saveDraft(
  userId: string,
  accountId: string,
  message: OutgoingMessage,
  draftId?: string,
) {
  const provider = providerFor(await requireAccount(userId, accountId));
  if (!provider.saveDraft) throw new ProviderError("This account does not save drafts", 400);
  return provider.saveDraft(message, draftId);
}

export async function deleteDraft(userId: string, accountId: string, draftId: string) {
  const provider = providerFor(await requireAccount(userId, accountId));
  if (!provider.deleteDraft) throw new ProviderError("This account does not save drafts", 400);
  await provider.deleteDraft(draftId);
}

export async function getAttachment(
  userId: string,
  accountId: string,
  messageId: string,
  attachmentId: string,
) {
  const account = await requireAccount(userId, accountId);
  return providerFor(account).getAttachment(messageId, attachmentId);
}

/**
 * Gets the files of a forwarded message from the mail server, so a forward
 * sends them again. The account must be in the workspace.
 */
export async function forwardedAttachments(
  userId: string,
  forward: { accountId: string; messageId: string; attachmentIds: string[] },
): Promise<OutgoingAttachment[]> {
  const provider = providerFor(await requireAccount(userId, forward.accountId));
  return Promise.all(
    forward.attachmentIds.map(async (id) => {
      const file = await provider.getAttachment(forward.messageId, id);
      return {
        filename: file.filename,
        contentType: file.mimeType || "application/octet-stream",
        content: file.data,
      };
    }),
  );
}

export type UnsubscribeResult =
  | { method: "oneClick" | "email" }
  /** The sender accepts only a visit to its page. The person must open it. */
  | { method: "website"; url: string };

/**
 * Unsubscribes from the mailing list of one message. The server reads the
 * List-Unsubscribe header again from the provider. Thus the browser cannot make
 * the server send a request or an email to an address of its choice.
 */
export async function unsubscribe(
  userId: string,
  accountId: string,
  threadId: string,
  messageId: string,
): Promise<UnsubscribeResult> {
  const account = await requireAccount(userId, accountId);
  const provider = providerFor(account);
  const thread = await provider.getThread(threadId);
  const target = thread.messages.find((m) => m.id === messageId)?.unsubscribe;
  const method = target && unsubscribeMethod(target);
  if (!target || !method) throw new ProviderError("This message has no unsubscribe option", 404);
  if (method === "website") return { method, url: target.url! };
  // Demo mail has example addresses that do not exist.
  if (account.provider === "demo") return { method };

  if (method === "oneClick") {
    try {
      await postOneClick(target.url!);
      return { method };
    } catch (error) {
      if (!target.mailto) throw error;
    }
  }
  const email = unsubscribeEmail(target.mailto!);
  await countSend(userId);
  await provider.send(email);
  return { method: "email" };
}

/** Sends the RFC 8058 one-click request. */
async function postOneClick(url: string) {
  const target = new URL(url);
  if (target.protocol !== "https:") throw new ProviderError("The unsubscribe address is not valid", 400);
  // The header comes from the sender. The request connects only to public
  // addresses, also when a name resolves to an internal address, and does not
  // follow redirects.
  let status: number;
  try {
    const response = await safeRequest(target, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
      signal: AbortSignal.timeout(10_000),
    });
    response.resume();
    status = response.statusCode ?? 0;
  } catch {
    throw new ProviderError("The unsubscribe address is not valid", 400);
  }
  if (status >= 400) {
    throw new ProviderError(`The sender rejected the request (HTTP ${status})`, 502);
  }
}

/** The longest subject from a `mailto:` unsubscribe address that the email keeps. */
const MAX_UNSUBSCRIBE_SUBJECT = 100;

/**
 * Makes the email for a `mailto:` unsubscribe address. The sender of the
 * mailing list writes the header, so the email goes to one address only, with
 * a fixed body. Thus a click on Unsubscribe cannot send the text of a spammer
 * to many people from the account of the user. Some lists need their subject
 * (for example a list ID), so the email keeps a short subject on one line.
 */
export function unsubscribeEmail(mailto: string): OutgoingMessage {
  const [address, query = ""] = mailto.replace(/^mailto:/i, "").split("?");
  const fields = new Map<string, string>();
  for (const pair of query.split("&").filter(Boolean)) {
    const [key, value = ""] = pair.split("=");
    try {
      fields.set(decodeURIComponent(key).toLowerCase(), decodeURIComponent(value));
    } catch {
      // A field that does not decode is not used.
    }
  }
  let to: ReturnType<typeof parseAddresses> = [];
  try {
    to = parseAddresses(decodeURIComponent(address));
  } catch {
    // The error below.
  }
  // The `to` field of a mailto URL can add more recipients, as can a list in the address part.
  if (to.length !== 1 || !isEmail(to[0].email) || fields.has("to") || fields.has("cc") || fields.has("bcc")) {
    throw new ProviderError("The unsubscribe address is not valid", 400);
  }
  const given = fields.get("subject")?.trim() ?? "";
  const subject = given && given.length <= MAX_UNSUBSCRIBE_SUBJECT && !/[\u0000-\u001f\u007f]/.test(given) ? given : "Unsubscribe";
  return {
    to: [{ email: to[0].email }],
    cc: [],
    bcc: [],
    subject,
    text: "Unsubscribe",
    html: "<p>Unsubscribe</p>",
    attachments: [],
  };
}

/** The unread conversations of each account that the count looks at for their categories. */
const UNREAD_SCAN = 500;

/**
 * Inbox unread counts of the important mail. With AI sorting on, only mail in
 * Important counts. Mail that AI sorting did not sort yet does not count. With
 * AI sorting off, all unread inbox mail counts, except mail in Promotions. A
 * slow or failed account gets `null`, not an error.
 */
export async function unreadCounts(userId: string): Promise<Record<string, number | null>> {
  const [accounts, sorting] = await Promise.all([
    listAccounts(userId).then((all) => all.filter((a) => a.status === "active")),
    aiSortingOn(userId).catch(() => false),
  ]);
  const entries = await Promise.all(
    accounts.map(async (account) => {
      const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000));
      const count = providerFor(account)
        .inboxUnread(UNREAD_SCAN)
        .then(async ({ total, threads }) => {
          const categories = await categoriesFor(threads.map(({ id }) => ({ accountId: account.id, id }))).catch(
            () => new Map<string, ThreadCategory>(),
          );
          const categoryOf = ({ id, category }: { id: string; category?: ThreadCategory }) =>
            categories.get(threadKey(account.id, id)) ?? category;
          if (sorting) return threads.filter((thread) => categoryOf(thread) === "important").length;
          const promotions = threads.filter((thread) => categoryOf(thread) === "promotion").length;
          return Math.max(0, total - promotions);
        })
        .catch(() => null);
      return [account.id, await Promise.race([count, timeout])] as const;
    }),
  );
  return Object.fromEntries(entries);
}
