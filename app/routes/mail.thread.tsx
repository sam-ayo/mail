import {
  Archive,
  ArrowBendDoubleUpLeft,
  ArrowBendUpLeft,
  ArrowBendUpRight,
  ArrowsInLineVertical,
  BellSlash,
  CaretDown,
  CaretLeft,
  CaretUp,
  Copy,
  DotsThree,
  DownloadSimple,
  EnvelopeSimple,
  PencilSimple,
  FileText,
  Info,
  ShieldWarning,
  SidebarSimple,
  Star,
  Trash,
  Tray,
} from "~/components/icons";
import { Collapsible } from "@base-ui/react/collapsible";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { data, isRouteErrorResponse, useOutletContext, useParams, useRevalidator, useRouteError } from "react-router";
import { toast } from "sonner";
import { AttachmentViewer, canPreview, type ViewedAttachment } from "~/components/attachment-viewer";
import { canShareFiles } from "~/lib/attachment-actions";
import { COMPOSE_SHEET, Composer, formatSize } from "~/components/composer";
import { useConfirm } from "~/components/confirm-dialog";
import { EmailFrame } from "~/components/email-frame";
import { setListCollapsed } from "~/components/list-panel";
import { LocalDate } from "~/components/local-date";
import { SINGLE_PANE, useMediaQuery, useThreadPager } from "~/components/touch";
import { UnsubscribeDialog, isUnsubscribed } from "~/components/unsubscribe-dialog";
import { useHotkeys } from "~/components/hotkeys";
import { applyPatch, replyRequest, useMail } from "~/components/mail-context";
import { ContextMenu, copyText, openContextMenuAt } from "~/components/menu";
import { AccountIcon, Avatar, Button, FileName, Hint, IconButton, cx } from "~/components/ui";
import type { ComposeDraft } from "~/lib/compose";
import { draftFor, draftFromMessage } from "~/lib/compose";
import type { AccountSummary, RenderedMessage, RenderedThread, ThreadSummary } from "~/lib/mail";
import { attachmentUrl, displayName, FOLDER_LABELS, PREFETCH_PARAM, formatAddress, formatCount, formatFullDate, formatListDate, threadKey, textOn, threadRefs } from "~/lib/mail";
import { userContext } from "~/server/context";
import { timed } from "~/server/timing.server";
import { loadThread } from "~/server/mail.server";
import { ProviderAuthError, ProviderError } from "~/server/providers/types";
import { errorMessage } from "~/server/util.server";
import type { Route } from "./+types/mail.thread";
import type { ListOutletContext } from "./mail.list";

export async function loader({ params, context }: Route.LoaderArgs) {
  const user = context.get(userContext)!;
  try {
    const thread = await timed(context, "thread", () =>
      loadThread(user.id, params.accountId, params.threadId, user.accounts),
    );
    return { thread };
  } catch (error) {
    if (error instanceof ProviderError && error.status === 404) {
      throw data("This conversation no longer exists. Someone may have deleted or moved it.", {
        status: 404,
      });
    }
    if (error instanceof ProviderAuthError) {
      throw data("This account needs you to sign in again.", { status: 401 });
    }
    throw data(`Could not load the conversation: ${errorMessage(error)}`, { status: 502 });
  }
}

type ThreadData = Awaited<ReturnType<typeof loader>>;
interface CacheEntry {
  data?: ThreadData;
  /** Time the data loaded. */
  at: number;
  pending?: Promise<ThreadData>;
}

// Conversations that loaded before. A conversation that you open again, or
// that loaded early on hover, shows with no wait for the server.
const threadCache = new Map<string, CacheEntry>();
const CACHE_LIMIT = 100;
/** Cached data older than this shows at once, then reloads in the background. */
const STALE_MS = 30_000;
/**
 * An early load skips cached data newer than this. The app reloads its data
 * each 20 seconds, and React Router then reloads each fetcher that loaded a
 * conversation. Each list row has such a fetcher, and each server load uses
 * provider quota and server time.
 */
const PREFETCH_FRESH_MS = 5 * 60_000;
/** The conversation on the screen. A reload of it always asks the server. */
let shownKey: string | null = null;

// The pages next to the open conversation show the cached data. They render
// again when a prefetch puts new data in the cache.
const cacheListeners = new Set<() => void>();
function subscribeCache(listener: () => void) {
  cacheListeners.add(listener);
  return () => cacheListeners.delete(listener);
}

/** The cached conversation, or undefined if it did not load yet. */
function useCachedThread(key: string | undefined) {
  return useSyncExternalStore(
    subscribeCache,
    () => (key ? threadCache.get(key)?.data?.thread : undefined),
    () => undefined,
  );
}

function fetchThread(key: string, serverLoader: () => Promise<ThreadData>) {
  const previous = threadCache.get(key);
  const pending: Promise<ThreadData> = serverLoader().then(
    (data) => {
      threadCache.delete(key);
      threadCache.set(key, { data, at: Date.now() });
      if (threadCache.size > CACHE_LIMIT) threadCache.delete(threadCache.keys().next().value!);
      for (const listener of cacheListeners) listener();
      return data;
    },
    (error) => {
      if (threadCache.get(key)?.pending === pending) {
        if (previous?.data) threadCache.set(key, { data: previous.data, at: previous.at });
        else threadCache.delete(key);
      }
      throw error;
    },
  );
  threadCache.set(key, { data: previous?.data, at: previous?.at ?? 0, pending });
  return pending;
}

const IMAGE_TYPES = /^image\/(png|jpe?g|gif|webp|svg\+xml)$/;

// Pictures that loaded early. The browser cache keeps them, so a conversation
// shows with its pictures when it opens.
const warmed = new Set<string>();
const WARMED_LIMIT = 500;

/** Starts a load of each picture in all the messages: body images, image attachments, and avatars. */
function warmImages(thread: RenderedThread) {
  const urls = new Set<string>();
  for (const message of thread.messages) {
    if (message.from.email.includes("@")) urls.add(`/api/avatar?email=${encodeURIComponent(message.from.email)}`);
    for (const attachment of message.attachments) {
      if (IMAGE_TYPES.test(attachment.mimeType)) urls.add(attachmentUrl(thread.accountId, message.id, attachment.id));
    }
    // A parsed document does not load its images. Only the Image objects below do.
    if (message.html) {
      const doc = new DOMParser().parseFromString(message.html, "text/html");
      doc.querySelectorAll("img[src]").forEach((img) => urls.add(img.getAttribute("src")!));
    }
  }
  for (const url of urls) {
    if (!url || url.startsWith("data:") || warmed.has(url)) continue;
    warmed.add(url);
    if (warmed.size > WARMED_LIMIT) warmed.delete(warmed.values().next().value!);
    const image = new Image();
    // The same policy as the email frame, so senders get no referrer.
    image.referrerPolicy = "no-referrer";
    image.src = url;
  }
}

export async function clientLoader(args: Route.ClientLoaderArgs) {
  if (!new URL(args.request.url).searchParams.has(PREFETCH_PARAM)) return loadCached(args);
  // An error from a fetcher replaces the full page, so a failed prefetch
  // stays silent. The fetchers do not use the data. If you open the
  // conversation, the error shows in the conversation pane.
  return loadCached(args, true).then(
    (data) => {
      warmImages(data.thread);
      return data;
    },
    () => null as never,
  );
}

async function loadCached({ params, request, serverLoader }: Route.ClientLoaderArgs, prefetch = false) {
  const key = threadKey(params.accountId, params.threadId);
  const entry = threadCache.get(key);

  // The conversation on the screen reloads by itself, so an early load of it uses the cache.
  if (entry?.data && (key !== shownKey || prefetch)) {
    const refresh =
      Date.now() - entry.at > (prefetch ? PREFETCH_FRESH_MS : STALE_MS)
        ? (entry.pending ?? fetchThread(key, serverLoader)).then(
            (data) => ({ ...data, loadedAt: Date.now() }),
            () => null,
          )
        : undefined;
    return { ...entry.data, loadedAt: entry.at, refresh };
  }

  if (entry?.pending && key !== shownKey) {
    // A hover prefetch can stop before it completes. Then load again.
    try {
      return { ...(await entry.pending), loadedAt: Date.now() };
    } catch (error) {
      if (request.signal.aborted) throw error;
    }
  }

  return { ...(await fetchThread(key, serverLoader)), loadedAt: Date.now() };
}

export const meta: Route.MetaFunction = ({ loaderData }) => [
  { title: `${loaderData?.thread.subject ?? "Conversation"} · mail by samayo` },
];

type ReplyMode = "reply" | "replyAll" | "forward";

export default function ThreadView({ loaderData }: Route.ComponentProps) {
  const { account, patches, runAction, compose, openCompose, discardDraft, serverDraftId, unreadCounts } = useMail();
  const list = useOutletContext<ListOutletContext>();
  const revalidator = useRevalidator();
  const confirm = useConfirm();

  // Cached data shows first. Newer data from the server replaces it when it arrives.
  const [fresh, setFresh] = useState<{ from: typeof loaderData; thread: RenderedThread; loadedAt: number }>();
  useEffect(() => {
    if (!("refresh" in loaderData) || !loaderData.refresh) return;
    let live = true;
    loaderData.refresh.then((result) => {
      if (live && result) setFresh({ from: loaderData, thread: result.thread, loadedAt: result.loadedAt });
    });
    return () => {
      live = false;
    };
  }, [loaderData]);
  const current = fresh?.from === loaderData ? fresh : null;
  const data = current?.thread ?? loaderData.thread;

  const key = threadKey(data.accountId, data.id);
  const owner = account(data.accountId);
  const firstRender = useMemo(() => Date.now(), [loaderData]);
  const loadedAt = current?.loadedAt ?? ("loadedAt" in loaderData ? loaderData.loadedAt : firstRender);
  const thread = applyPatch(data, patches[key], loadedAt);

  useEffect(() => {
    shownKey = key;
    return () => {
      if (shownKey === key) shownKey = null;
    };
  }, [key]);

  // Mark the conversation as read when it opens, in every account that has a copy.
  useEffect(() => {
    const row = list.threads.find((t) => threadKey(t.accountId, t.id) === key);
    if (data.unread || row?.unread) {
      runAction(row ? threadRefs(row) : [{ accountId: data.accountId, threadId: data.id }], "read", {
        quiet: true,
        // The unread counts are for the mail in Important. The server count
        // corrects the count of mail with no category later.
        counted: (list.folder === "inbox" || list.folder === "unread") && row?.category === "important",
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const initialExpanded = () => defaultExpanded(data.messages);
  const [expanded, setExpanded] = useState<Set<string>>(initialExpanded);
  const [expandedFor, setExpandedFor] = useState(key);
  const [knownIds, setKnownIds] = useState(() => data.messages.map((m) => m.id).join());
  const messageIds = data.messages.map((m) => m.id).join();
  if (expandedFor !== key) {
    setExpandedFor(key);
    setExpanded(initialExpanded());
    setKnownIds(messageIds);
  } else if (knownIds !== messageIds) {
    // Expand messages that arrive while the conversation is open.
    const known = new Set(knownIds.split(","));
    setKnownIds(messageIds);
    setExpanded((current) => new Set([...current, ...data.messages.filter((m) => !known.has(m.id)).map((m) => m.id)]));
  }

  const replyStorageKey = `relay:reply:${key}`;
  const [draft, setDraft] = useState<ComposeDraft | null>(null);
  useEffect(() => {
    const saved = localStorage.getItem(replyStorageKey);
    setDraft(saved ? JSON.parse(saved) : null);
  }, [replyStorageKey]);

  function saveDraft(next: ComposeDraft | null) {
    setDraft(next);
    if (next) localStorage.setItem(replyStorageKey, JSON.stringify(next));
    else localStorage.removeItem(replyStorageKey);
  }

  function startReply(mode: ReplyMode, message?: RenderedMessage) {
    if (!owner) return;
    // A draft is not a message that a person can answer.
    const target = message ?? data.messages.filter((m) => !m.draftId).at(-1) ?? data.messages[data.messages.length - 1];
    if (!target) return;
    showDraft(draftFor(mode, target, owner));
  }

  // On a phone, an inline reply stays behind the keyboard. Thus the reply opens
  // in the compose sheet, as in iOS Mail. The sheet stays above the keyboard.
  function showDraft(next: ComposeDraft) {
    if (window.matchMedia(COMPOSE_SHEET).matches) {
      openCompose(next);
      return;
    }
    saveDraft(next);
    showComposer();
  }

  function showComposer() {
    requestAnimationFrame(() =>
      document.getElementById("reply-composer")?.scrollIntoView({ behavior: "smooth", block: "end" }),
    );
  }

  // A draft with no other message in the conversation is a new message, so it opens in the compose window.
  const alone = (message: RenderedMessage) => !data.messages.some((m) => m.id !== message.id && !m.draftId);

  /** Opens a draft from the mail server in a composer. */
  async function editDraft(message: RenderedMessage) {
    if (compose && serverDraftId(compose.id) === message.draftId) return list.closeThread();
    let latest: RenderedMessage;
    try {
      // The conversation on the screen can be older than the draft on the mail server.
      const params = new URLSearchParams({ accountId: data.accountId, threadId: data.id, draftId: message.draftId! });
      const response = await fetch(`/api/drafts?${params}`);
      const result = (await response.json()) as { message?: RenderedMessage; error?: string };
      if (!response.ok || !result.message) throw new Error(result.error ?? "The draft did not open");
      latest = result.message;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The draft did not open");
      revalidator.revalidate();
      return;
    }
    const next = draftFromMessage(latest, data.accountId);
    if (alone(message)) {
      openCompose(next);
      list.closeThread();
    } else {
      showDraft(next);
    }
  }

  async function discardServerDraft(message: RenderedMessage) {
    if (!(await confirm({ title: "Discard this draft?", confirmLabel: "Discard", danger: true }))) return;
    const standalone = alone(message);
    await discardDraft(draftFromMessage(message, data.accountId));
    if (standalone) list.closeThread();
    revalidator.revalidate();
  }

  // The reply composer shows the draft that it edits, so the draft does not also show as a message.
  const editedDraftId = draft ? (serverDraftId(draft.id) ?? draft.draftId) : undefined;

  // A reply that started from the list menu before the conversation opened.
  useEffect(() => {
    if (replyRequest.current?.key !== key) return;
    const { mode } = replyRequest.current;
    replyRequest.current = null;
    startReply(mode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // The shortcuts open and close all messages at once, many times a day.
  // They change the messages with no animation. A click animates.
  const [instant, setInstant] = useState(false);
  useHotkeys({
    ";": () => {
      setInstant(true);
      setExpanded(new Set(data.messages.map((m) => m.id)));
    },
    ":": () => {
      setInstant(true);
      setExpanded(new Set());
    },
  });

  // Shortcuts r, a, and f in the list route send this event.
  useEffect(() => {
    const onReply = (event: Event) => startReply((event as CustomEvent<ReplyMode>).detail);
    window.addEventListener("mail:reply", onReply);
    return () => window.removeEventListener("mail:reply", onReply);
  });

  // The server counts unread inbox mail that is not a promotion, for each account.
  const { scope } = useParams();
  const importantUnread =
    scope === "all"
      ? Object.values(unreadCounts).reduce<number>((sum, n) => sum + (n ?? 0), 0)
      : (unreadCounts[scope ?? ""] ?? 0);

  const removalActions =
    list.folder === "archive" || list.folder === "trash" || list.folder === "spam";
  const index = list.threads.findIndex((t) => threadKey(t.accountId, t.id) === key);

  // On a phone or a tablet, a swipe to the side opens the next or the previous
  // conversation. A reply in progress stops it, so a swipe does not close the reply.
  const singlePane = useMediaQuery(SINGLE_PANE);
  const paging = singlePane && !draft;
  const previousThread = paging && index > 0 ? list.threads[index - 1] : undefined;
  const nextThread = paging && index >= 0 ? list.threads[index + 1] : undefined;
  const previousKey = previousThread && threadKey(previousThread.accountId, previousThread.id);
  const nextKey = nextThread && threadKey(nextThread.accountId, nextThread.id);
  // The list prefetches these conversations. Their pages show the real
  // messages during a swipe, and keep their email frames when they open.
  const previousData = useCachedThread(previousKey);
  const nextData = useCachedThread(nextKey);
  const pager = useThreadPager({
    enabled: paging,
    current: key,
    hasPrevious: Boolean(previousThread),
    onPage: list.openRelative,
  });

  // A new conversation starts at the top.
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [key]);

  // The iOS keyboard covers the page and does not make it smaller. The reply is
  // at the end of the conversation, thus it stays behind the keyboard. To prevent
  // this, the conversation gets space for the keyboard below the reply.
  const replying = Boolean(draft) && singlePane;
  const [keyboard, setKeyboard] = useState(0);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!replying || !viewport) {
      setKeyboard(0);
      return;
    }
    // iOS can also move the page up to show the field. The keyboard height stays the same.
    const measure = () => setKeyboard(Math.max(0, Math.round(window.innerHeight - viewport.height)));
    measure();
    viewport.addEventListener("resize", measure);
    viewport.addEventListener("scroll", measure);
    return () => {
      viewport.removeEventListener("resize", measure);
      viewport.removeEventListener("scroll", measure);
      setKeyboard(0);
    };
  }, [replying]);

  // When the keyboard opens, and while the reply grows, the reply moves above the keyboard.
  useLayoutEffect(() => {
    if (keyboard) revealReply(scroller.current, false);
  }, [keyboard]);
  useLayoutEffect(() => {
    if (keyboard) revealReply(scroller.current, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft?.body]);

  // On a phone, the older closed messages fold into one row above the first
  // open message. A fold of one message saves no space.
  const [showEarlier, setShowEarlier] = useState(false);
  const [showEarlierFor, setShowEarlierFor] = useState(key);
  if (showEarlierFor !== key) {
    setShowEarlierFor(key);
    setShowEarlier(false);
  }
  const folded = showEarlier ? 0 : foldedCount(data.messages, expanded);

  // On a phone, these actions move from the header to the More menu.
  const moreMenu = () => [
    list.folder !== "spam" && {
      label: "Mark as spam",
      icon: ShieldWarning,
      onSelect: () => list.actOnOpenThread("spam"),
    },
    { label: "Mark as unread", icon: EnvelopeSimple, onSelect: () => list.actOnOpenThread("unread") },
    {
      label: thread.starred ? "Remove star" : "Star",
      icon: Star,
      onSelect: () => list.actOnOpenThread(thread.starred ? "unstar" : "star"),
    },
    "separator" as const,
    {
      label: "Previous conversation",
      icon: CaretUp,
      disabled: index <= 0,
      onSelect: () => list.openRelative(-1),
    },
    {
      label: "Next conversation",
      icon: CaretDown,
      disabled: index < 0 || index >= list.threads.length - 1,
      onSelect: () => list.openRelative(1),
    },
  ];

  /** The page of a conversation next to the open one. It shows the real messages after the prefetch. */
  function neighbor(pageKey: string, summary: ThreadSummary, cached: RenderedThread | undefined) {
    if (!cached) return <NeighborPage key={pageKey} thread={summary} />;
    return (
      <ThreadPage
        key={pageKey}
        active={false}
        subject={cached.subject}
        owner={account(cached.accountId)}
        accountId={cached.accountId}
        threadId={cached.id}
        messages={cached.messages}
        expanded={defaultExpanded(cached.messages)}
        folded={foldedCount(cached.messages, defaultExpanded(cached.messages))}
        instant
        onShowEarlier={noop}
        onToggle={noop}
        onReply={noop}
        onEditDraft={noop}
        onDiscardDraft={noop}
      />
    );
  }

  return (
    <article className="relative flex min-w-0 flex-1 flex-col bg-white dark:bg-zinc-950">
      {/* Below lg, or with the list collapsed, the thread fills the main area.
          With the sidebar collapsed, the header then moves away from the
          sidebar button. */}
      <header className="flex items-center gap-1 border-b border-zinc-200 px-3 py-2 max-md:px-1 max-md:py-0.5 transition-[padding] duration-(--sidebar-duration) ease-spring motion-reduce:transition-none dark:border-zinc-800 md:max-lg:in-[.sidebar-collapsed]:pl-14 lg:in-[.list-collapsed]:in-[.sidebar-collapsed]:pl-14">
        <IconButton
          label="Show message list"
          className="max-lg:hidden [:root:not(.list-collapsed)_&]:hidden"
          onClick={() => setListCollapsed(false)}
        >
          <SidebarSimple className="size-4" />
        </IconButton>
        <div className="mx-1 h-5 w-px bg-zinc-200 max-lg:hidden dark:bg-zinc-800 [:root:not(.list-collapsed)_&]:hidden" />
        {/* Below lg the list is under the conversation. The back button and
            a swipe from the left edge go back to it, as in iOS. */}
        <button
          type="button"
          onClick={list.closeThread}
          className="press -ml-1 flex min-w-0 shrink items-center rounded-lg py-1.5 pr-2 text-accent-600 lg:hidden dark:text-accent-400"
        >
          <CaretLeft className="size-6 shrink-0" />
          <span className="truncate text-[17px]">{FOLDER_LABELS[list.folder]}</span>
          {/* During a swipe through the inbox, the count of unread important
              mail shows how much mail is left to read. */}
          {list.folder === "inbox" && importantUnread > 0 && (
            <span className="ml-1.5 shrink-0 rounded-full bg-accent-600 px-1.5 py-px text-xs leading-4 font-semibold text-white tabular-nums dark:bg-accent-500"
            >
              {formatCount(importantUnread)}
              <span className="sr-only"> unread important</span>
            </span>
          )}
        </button>
        <div className="mx-1 h-5 w-px bg-zinc-200 max-md:hidden lg:hidden dark:bg-zinc-800" />
        <div className="flex-1 md:hidden" />
        {removalActions ? (
          <IconButton label="Move to Inbox" className="max-md:size-11" onClick={() => list.actOnOpenThread("inbox")}>
            <Tray className="size-5 md:size-4" />
          </IconButton>
        ) : (
          <IconButton label="Archive" shortcut="E" className="max-md:size-11" onClick={() => list.actOnOpenThread("archive")}>
            <Archive className="size-5 md:size-4" />
          </IconButton>
        )}
        {list.folder !== "trash" && (
          <IconButton label="Move to Trash" shortcut="#" className="max-md:size-11" onClick={() => list.actOnOpenThread("trash")}>
            <Trash className="size-5 md:size-4" />
          </IconButton>
        )}
        {list.folder !== "spam" && (
          <IconButton label="Mark as spam" shortcut="!" className="max-md:hidden" onClick={() => list.actOnOpenThread("spam")}>
            <ShieldWarning className="size-4" />
          </IconButton>
        )}
        <IconButton label="Mark as unread" shortcut="U" className="max-md:hidden" onClick={() => list.actOnOpenThread("unread")}>
          <EnvelopeSimple className="size-4" />
        </IconButton>
        <IconButton
          label={thread.starred ? "Remove star" : "Star"}
          shortcut="S"
          className="max-md:hidden"
          onClick={() => list.actOnOpenThread(thread.starred ? "unstar" : "star")}
        >
          <Star weight={thread.starred ? "fill" : "regular"} className={cx("size-4", thread.starred && "text-amber-400")} />
        </IconButton>
        <div className="flex-1 max-md:hidden" />
        {index >= 0 && (
          <span className="mr-1 text-xs text-zinc-400 tabular-nums max-md:hidden">
            {index + 1} of {list.threads.length}
          </span>
        )}
        <IconButton
          label="Previous conversation"
          shortcut="K"
          className="max-md:hidden"
          disabled={index <= 0}
          onClick={() => list.openRelative(-1)}
        >
          <CaretUp className="size-4" />
        </IconButton>
        <IconButton
          label="Next conversation"
          shortcut="J"
          className="max-md:hidden"
          disabled={index < 0 || index >= list.threads.length - 1}
          onClick={() => list.openRelative(1)}
        >
          <CaretDown className="size-4" />
        </IconButton>
        <ContextMenu items={moreMenu}>
          <button
            type="button"
            aria-label="More actions"
            onClick={(event) => openContextMenuAt(event.currentTarget)}
            className="press grid size-11 shrink-0 place-items-center rounded-lg text-zinc-500 md:hidden dark:text-zinc-400"
          >
            <DotsThree className="size-5" />
          </button>
        </ContextMenu>
      </header>

      {/* Below lg, the pages of the next and the previous conversations are at
          the sides. A native scroll moves them, so a swipe works over an email too. */}
      <div
        ref={pager}
        className="flex min-h-0 flex-1 overflow-x-hidden max-lg:overflow-x-auto max-lg:snap-x max-lg:snap-mandatory max-lg:overscroll-x-contain"
      >
        {previousThread && neighbor(previousKey!, previousThread, previousData)}
        {/* On a phone, the messages are edge-to-edge cards on a gray page. */}
        <ThreadPage
          key={key}
          active
          scrollerRef={scroller}
          subject={thread.subject}
          owner={owner}
          accountId={data.accountId}
          threadId={data.id}
          messages={data.messages}
          expanded={expanded}
          folded={folded}
          instant={instant}
          editedDraftId={editedDraftId}
          onShowEarlier={() => setShowEarlier(true)}
          onToggle={(id) => {
            setInstant(false);
            setExpanded((current) => {
              const next = new Set(current);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            });
          }}
          onReply={(mode, message) => startReply(mode, message)}
          onArchive={removalActions ? undefined : () => list.actOnOpenThread("archive")}
          onEditDraft={editDraft}
          onDiscardDraft={discardServerDraft}
          bottomInset={keyboard && keyboard + SAFARI_FORM_BAR}
        >
          <div id="reply-composer" className="mt-6">
            {draft ? (
              <div className="overflow-hidden rounded-xl border border-zinc-200 shadow-sm dark:border-zinc-800">
                <div
                  className={cx(
                    "flex items-center gap-2 px-4 py-2 text-xs",
                    !owner && "border-b border-zinc-100 bg-zinc-50 text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900",
                  )}
                  // The account color shows which address sends the reply.
                  style={owner ? { background: owner.color, color: textOn(owner.color) } : undefined}
                >
                  {draft.reply?.kind === "forward" ? (
                    <ArrowBendUpRight className="size-3.5 shrink-0" />
                  ) : (
                    <ArrowBendUpLeft className="size-3.5 shrink-0" />
                  )}
                  <span className="shrink-0 opacity-75">{draft.reply?.kind === "forward" ? "Forward" : "Reply"} from</span>
                  <span className="min-w-0 truncate font-medium">{owner?.email}</span>
                </div>
                <Composer
                  key={draft.id}
                  draft={draft}
                  onChange={saveDraft}
                  onDiscard={() => {
                    discardDraft(draft).then(() => revalidator.revalidate());
                    saveDraft(null);
                  }}
                  onSent={() => saveDraft(null)}
                  variant="inline"
                  autoFocus={draft.reply?.kind === "forward" ? "to" : "body"}
                />
              </div>
            ) : (
              <div className="flex flex-wrap justify-end gap-2 max-md:hidden">
                <ReplyButton onClick={() => startReply("reply")} shortcut="R">
                  <ArrowBendUpLeft className="size-4" /> Reply
                </ReplyButton>
                <ReplyButton onClick={() => startReply("replyAll")} shortcut="A">
                  <ArrowBendDoubleUpLeft className="size-4" /> Reply all
                </ReplyButton>
                <ReplyButton onClick={() => startReply("forward")} shortcut="F">
                  <ArrowBendUpRight className="size-4" /> Forward
                </ReplyButton>
              </div>
            )}
          </div>
        </ThreadPage>
        {nextThread && neighbor(nextKey!, nextThread, nextData)}
      </div>

      {/* On a phone, the reply actions float at the bottom, near the thumb. */}
      {!draft && (
        <div className="absolute right-4 bottom-[calc(1rem+env(safe-area-inset-bottom,0px))] flex items-center gap-2.5 md:hidden">
          <FloatingButton label="Forward" onClick={() => startReply("forward")}>
            <ArrowBendUpRight className="size-5" />
          </FloatingButton>
          <FloatingButton label="Reply all" onClick={() => startReply("replyAll")}>
            <ArrowBendDoubleUpLeft className="size-5" />
          </FloatingButton>
          <button
            type="button"
            onClick={() => startReply("reply")}
            className="press inline-flex h-12 items-center gap-2 rounded-full bg-accent-600 px-5 text-sm font-semibold text-white shadow-lg shadow-accent-600/30"
          >
            <ArrowBendUpLeft className="size-5" /> Reply
          </button>
        </div>
      )}
    </article>
  );
}

function FloatingButton({ label, onClick, children }: { label: string; onClick(): void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="press grid size-11 place-items-center rounded-full bg-white text-zinc-700 shadow-md ring-1 ring-zinc-950/5 dark:bg-zinc-800 dark:text-zinc-200 dark:ring-white/10"
    >
      {children}
    </button>
  );
}

const noop = () => {};

/**
 * The height of the bar with the arrow and Done buttons above the iOS keyboard,
 * with a margin. When the Safari toolbar is small, this bar is in the visual
 * viewport, over the page.
 */
const SAFARI_FORM_BAR = 64;

/**
 * Scrolls the conversation so the reply shows above the keyboard. The reply
 * moves only when the focus is in it, so a person can scroll up to read while
 * the keyboard is open. The Safari bars over the keyboard are translucent,
 * and a tap on them does not go to the page, so the reply must end above them.
 */
function revealReply(scroller: HTMLDivElement | null, typing: boolean) {
  const reply = document.getElementById("reply-composer");
  const viewport = window.visualViewport;
  const focused = document.activeElement;
  if (!scroller || !reply || !viewport || !(focused instanceof HTMLElement) || !reply.contains(focused)) return;
  const margin = 12;
  const top = Math.max(scroller.getBoundingClientRect().top, viewport.offsetTop) + margin;
  const bottom = viewport.offsetTop + viewport.height - SAFARI_FORM_BAR;
  const box = reply.getBoundingClientRect();
  const caretAtEnd = focused instanceof HTMLTextAreaElement && focused.selectionEnd === focused.value.length;
  if (box.height <= bottom - top || caretAtEnd) {
    // The end of the reply shows, with the Send button and the text that a person types.
    const distance = box.bottom - bottom;
    if (distance > 0) scroller.scrollTop += distance;
    return;
  }
  // A long reply: a change in the middle of the text does not move the page.
  if (typing) return;
  // Thus the focused field shows, from its top.
  const field = focused.getBoundingClientRect();
  if (field.top < top || field.top > bottom - 40) scroller.scrollTop += field.top - top;
}

/** Unread messages and the newest message show open. The others show closed. */
function defaultExpanded(messages: RenderedMessage[]) {
  return new Set([...messages.filter((m) => m.unread).map((m) => m.id), messages[messages.length - 1]?.id]);
}

/** On a phone, the closed messages above the first open message fold into one row. A fold of one message saves no space. */
function foldedCount(messages: RenderedMessage[], expanded: Set<string>) {
  const firstOpen = messages.findIndex((m) => expanded.has(m.id));
  return firstOpen >= 2 ? firstOpen : 0;
}

/**
 * One page of the pager: the subject and the messages of a conversation.
 * The open conversation and the conversations next to it use this same
 * component with the same key. Thus, when a page next to the open one opens,
 * React keeps its elements, and its email frames do not load again.
 */
function ThreadPage({
  active,
  scrollerRef,
  subject,
  owner,
  accountId,
  threadId,
  messages,
  expanded,
  folded,
  instant,
  editedDraftId,
  onShowEarlier,
  onToggle,
  onReply,
  onArchive,
  onEditDraft,
  onDiscardDraft,
  bottomInset = 0,
  children,
}: {
  /** The open conversation. The other pages only show during a swipe. */
  active: boolean;
  scrollerRef?: React.Ref<HTMLDivElement>;
  subject: string;
  owner: AccountSummary | undefined;
  accountId: string;
  threadId: string;
  messages: RenderedMessage[];
  expanded: Set<string>;
  folded: number;
  instant: boolean;
  editedDraftId?: string;
  onShowEarlier(): void;
  onToggle(messageId: string): void;
  onReply(mode: ReplyMode, message: RenderedMessage): void;
  onArchive?(): void;
  onEditDraft(message: RenderedMessage): void;
  onDiscardDraft(message: RenderedMessage): void;
  /** The height that the keyboard and its bar cover at the bottom of the page, in px. */
  bottomInset?: number;
  children?: React.ReactNode;
}) {
  return (
    <div
      ref={active ? scrollerRef : undefined}
      aria-hidden={active ? undefined : true}
      inert={!active}
      className={cx(
        "w-full shrink-0 snap-start snap-always overscroll-contain max-md:bg-zinc-100 max-md:dark:bg-zinc-900",
        active ? "overflow-y-auto" : "overflow-hidden",
      )}
    >
      <div
        className="mx-auto max-w-6xl px-6 py-6 max-md:px-0 max-md:pt-4 max-md:pb-28"
        style={bottomInset ? { paddingBottom: bottomInset + 24 } : undefined}
      >
        {/* The subject gets the full width. A long subject must not wrap into
            a narrow column next to the account badge. */}
        <div className="mb-6 space-y-2 max-md:mb-4 max-md:px-4">
          <h1 dir="auto" className="text-xl font-semibold tracking-tight text-balance [overflow-wrap:anywhere]">
            {subject}
          </h1>
          {owner && (
            <span
              title={owner.email}
              className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full bg-zinc-100 px-2.5 py-0.5 text-xs text-zinc-600 max-md:bg-white dark:bg-zinc-800 dark:text-zinc-300 max-md:dark:bg-zinc-950"
            >
              <AccountIcon account={owner} className="size-3.5" />
              <span className="min-w-0 truncate">{owner.email}</span>
            </span>
          )}
        </div>

        <div className="space-y-3 max-md:space-y-1.5">
          {folded > 0 && <EarlierMessages messages={messages.slice(0, folded)} onOpen={onShowEarlier} />}
          {messages.map((message, i) =>
            message.draftId && message.draftId === editedDraftId ? null : (
              <MessageCard
                key={message.id}
                folded={i < folded}
                onEditDraft={message.draftId ? () => onEditDraft(message) : undefined}
                onDiscardDraft={message.draftId ? () => onDiscardDraft(message) : undefined}
                accountId={accountId}
                accountEmail={owner?.email}
                threadId={threadId}
                onArchive={onArchive}
                message={message}
                expanded={expanded.has(message.id)}
                instant={instant}
                onToggle={() => onToggle(message.id)}
                onReply={(mode) => onReply(mode, message)}
              />
            ),
          )}
        </div>

        {children}
      </div>
    </div>
  );
}

/**
 * The page of a conversation next to the open one, at the side of the pager.
 * The list row gives the subject, the sender, and the snippet. The page
 * shows until the prefetch of the conversation completes.
 */
function NeighborPage({ thread }: { thread: ThreadSummary }) {
  const sender = thread.participants[0];
  const owner = useMail().account(thread.accountId);
  return (
    <div
      aria-hidden
      inert
      className="w-full shrink-0 snap-start snap-always overflow-hidden max-md:bg-zinc-100 max-md:dark:bg-zinc-900"
    >
      <div className="mx-auto max-w-6xl px-6 py-6 max-md:px-0 max-md:pt-4">
        {/* The same header as the conversation, so the pages line up during a swipe. */}
        <div className="mb-6 space-y-2 max-md:mb-4 max-md:px-4">
          <h1 dir="auto" className="text-xl font-semibold tracking-tight text-balance [overflow-wrap:anywhere]">
            {thread.subject}
          </h1>
          {owner && (
            <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full bg-zinc-100 px-2.5 py-0.5 text-xs text-zinc-600 max-md:bg-white dark:bg-zinc-800 dark:text-zinc-300 max-md:dark:bg-zinc-950">
              <AccountIcon account={owner} className="size-3.5" />
              <span className="min-w-0 truncate">{owner.email}</span>
            </span>
          )}
        </div>
        <div className="flex items-start gap-3 rounded-xl border border-zinc-200 bg-white px-4 py-3 max-md:rounded-none max-md:border-0 dark:border-zinc-800 dark:bg-zinc-950">
          {sender && <Avatar name={sender.name} email={sender.email} />}
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2">
              <span className="min-w-0 flex-1 truncate text-sm font-semibold">{sender ? displayName(sender) : ""}</span>
              <span className="shrink-0 text-xs text-zinc-500">
                <LocalDate iso={thread.date} format={formatListDate} />
              </span>
            </div>
            <p dir="auto" className="mt-1 line-clamp-3 text-sm text-zinc-500 [overflow-wrap:anywhere]">
              {thread.snippet}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

/** The older closed messages of a conversation as one row, on a phone. A tap shows them. */
function EarlierMessages({ messages, onOpen }: { messages: RenderedMessage[]; onOpen(): void }) {
  const senders = [...new Map(messages.map((m) => [m.from.email.toLowerCase(), m.from])).values()];
  const first = messages[0];
  const last = messages[messages.length - 1];
  return (
    <button
      type="button"
      onClick={onOpen}
      className="press relative isolate mb-4! flex w-full items-center gap-3 bg-white px-4 py-3 text-left md:hidden dark:bg-zinc-950"
    >
      {/* Two edges under the row show that it holds more than one message. */}
      <span className="absolute inset-x-2 -bottom-1 -z-10 h-2 rounded-b-lg bg-white/70 dark:bg-zinc-950/70" />
      <span className="absolute inset-x-4 -bottom-2 -z-20 h-2 rounded-b-lg bg-white/40 dark:bg-zinc-950/40" />
      <span className="flex shrink-0">
        {senders.slice(0, 3).map((sender, i) => (
          <span key={sender.email} className={cx("rounded-full ring-2 ring-white dark:ring-zinc-950", i > 0 && "-ml-1.5")}>
            <Avatar name={sender.name} email={sender.email} size="sm" />
          </span>
        ))}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{messages.length} earlier messages</span>
        <span className="block truncate text-xs text-zinc-500">
          {senders.map(displayName).join(", ")} ·{" "}
          <LocalDate
            iso={first.date}
            format={(iso) => {
              const from = formatListDate(iso);
              const to = formatListDate(last.date);
              return from === to ? from : `${from} – ${to}`;
            }}
          />
        </span>
      </span>
      <CaretDown className="size-4 shrink-0 text-zinc-400" />
    </button>
  );
}

function ReplyButton({
  onClick,
  shortcut,
  children,
}: {
  onClick(): void;
  shortcut: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center gap-2 rounded-xl border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 press hover:bg-zinc-50 dark:border-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-900"
    >
      {children}
      <kbd>{shortcut}</kbd>
    </button>
  );
}

function MessageCard({
  accountId,
  accountEmail,
  threadId,
  message,
  expanded,
  folded,
  instant,
  onToggle,
  onReply,
  onArchive,
  onEditDraft,
  onDiscardDraft,
}: {
  accountId: string;
  accountEmail?: string;
  threadId: string;
  message: RenderedMessage;
  expanded: boolean;
  /** On a phone, the message is in the "earlier messages" row and does not show. */
  folded: boolean;
  /** Open or close with no animation. */
  instant: boolean;
  onToggle(): void;
  onReply(mode: ReplyMode): void;
  onArchive?(): void;
  /** Set for a draft. The draft opens in a composer. */
  onEditDraft?(): void;
  onDiscardDraft?(): void;
}) {
  const [showQuotes, setShowQuotes] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [unsubscribeOpen, setUnsubscribeOpen] = useState(false);
  const [viewed, setViewed] = useState<ViewedAttachment | null>(null);
  const [left, setLeft] = useState(() => isUnsubscribed(accountId, message.from));
  const canUnsubscribe = !!message.unsubscribe && !left;
  const recipients = [...message.to, ...message.cc];

  const menu = () => [
    onEditDraft && { label: "Edit draft", icon: PencilSimple, onSelect: onEditDraft },
    onDiscardDraft && { label: "Discard draft", icon: Trash, onSelect: onDiscardDraft },
    onEditDraft && ("separator" as const),
    { label: "Reply", icon: ArrowBendUpLeft, onSelect: () => onReply("reply") },
    { label: "Reply all", icon: ArrowBendDoubleUpLeft, onSelect: () => onReply("replyAll") },
    { label: "Forward", icon: ArrowBendUpRight, onSelect: () => onReply("forward") },
    "separator" as const,
    { label: expanded ? "Collapse" : "Expand", icon: ArrowsInLineVertical, onSelect: onToggle },
    expanded && {
      label: showDetails ? "Hide details" : "Show details",
      icon: Info,
      onSelect: () => setShowDetails((value) => !value),
    },
    "separator" as const,
    canUnsubscribe && { label: "Unsubscribe", icon: BellSlash, onSelect: () => setUnsubscribeOpen(true) },
    { label: "Copy sender address", icon: Copy, onSelect: () => copyText(message.from.email, "the address") },
    !message.html && {
      label: "Copy message text",
      icon: Copy,
      onSelect: () => copyText(message.text ?? message.snippet, "the message text"),
    },
  ];

  const text = message.html ? null : splitQuoted(message.text ?? message.snippet);

  // One card for both states. The header keeps its size, so only the body
  // moves when the message opens or closes.
  return (
    <Collapsible.Root
      open={expanded}
      render={
        <section
          className={cx(
            "rounded-xl border border-zinc-200 dark:border-zinc-800",
            "max-md:rounded-none max-md:border-0 max-md:bg-white max-md:dark:bg-zinc-950",
            folded && "max-md:hidden",
          )}
        />
      }
    >
      <ContextMenu items={menu}>
        <div
          onClick={(event) => {
            // A drag that starts on the address and ends at a different element
            // sends its click to this header. That click must not close the message.
            const selection = window.getSelection();
            if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return;
            onToggle();
          }}
          className={cx(
            "flex cursor-pointer items-start gap-3 rounded-xl px-4 py-3 transition-colors max-md:rounded-none",
            !expanded && "hover:bg-zinc-50 dark:hover:bg-zinc-900",
          )}
        >
          <Avatar name={message.from.name} email={message.from.email} />
          <div className="min-w-0 flex-1">
            {/* The click goes up to the header, which opens or closes the message. */}
            <div className="flex items-baseline gap-2">
              <button type="button" aria-expanded={expanded} className="flex max-w-[60%] min-w-0 shrink-0 items-baseline gap-2 text-left">
                <span dir="auto" className={cx("min-w-0 truncate text-sm", expanded ? "font-semibold" : "font-medium")}>
                  {displayName(message.from)}
                </span>
                {message.draftId && (
                  <span className="shrink-0 rounded-md bg-amber-100 px-1.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                    Draft
                  </span>
                )}
              </button>
              {/* The empty space after the address stays a part of the header, so a click there opens or closes the message. */}
              <span className="flex min-w-0 flex-1 max-md:hidden">
                {/* Not a button element, because some browsers do not let a person select the text of a button.
                    The important flag is necessary, because app.css stops text selection on each button role. */}
                {expanded && (
                  <span
                    role="button"
                    tabIndex={0}
                    title="Copy address"
                    aria-label={`Copy address ${message.from.email}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      // A drag across the address selects it. Only a plain click copies.
                      if (window.getSelection()?.isCollapsed === false) return;
                      copyText(message.from.email, "the address");
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      event.stopPropagation();
                      copyText(message.from.email, "the address");
                    }}
                    className="min-w-0 cursor-text truncate rounded-sm text-xs text-zinc-500 select-text! hover:text-zinc-900 dark:hover:text-zinc-100"
                  >
                    {message.from.email}
                  </span>
                )}
              </span>
              {expanded && canUnsubscribe && (
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setUnsubscribeOpen(true);
                  }}
                  className="shrink-0 text-xs font-medium text-zinc-500 underline decoration-zinc-300 max-md:hidden underline-offset-2 hover:text-zinc-900 dark:decoration-zinc-600 dark:hover:text-zinc-100"
                >
                  Unsubscribe
                </button>
              )}
            </div>
            {expanded ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  setShowDetails((value) => !value);
                }}
                className="flex max-w-full items-center gap-1 text-xs text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200"
              >
                <span className="truncate">to {recipients.map(displayName).join(", ") || "undisclosed recipients"}</span>
                <CaretDown className={cx("size-3 shrink-0 transition-[rotate] duration-200 ease-out", showDetails && "rotate-180")} />
              </button>
            ) : (
              <p className="truncate text-xs text-zinc-500">{message.snippet}</p>
            )}
          </div>
          <LocalDate iso={message.date} format={formatFullDate} className="shrink-0 pt-0.5 text-xs text-zinc-400 max-md:hidden" />
          <LocalDate iso={message.date} format={formatListDate} className="shrink-0 pt-0.5 text-xs text-zinc-400 md:hidden" />
          {/* On a phone, the reply buttons float at the bottom of the screen.
              This button opens the message menu. */}
          {expanded && (
            <button
              type="button"
              aria-label="Message actions"
              onClick={(event) => {
                event.stopPropagation();
                openContextMenuAt(event.currentTarget);
              }}
              className="press -my-2 -mr-3 grid size-11 shrink-0 place-items-center rounded-lg text-zinc-500 md:hidden dark:text-zinc-400"
            >
              <DotsThree className="size-5" />
            </button>
          )}
          {/* The buttons keep their space when the message closes, so the date does not move. */}
          <div
            onClick={(event) => event.stopPropagation()}
            inert={!expanded}
            className={cx(
              "-mt-1 -mr-2 flex shrink-0 transition-opacity duration-200 ease-out max-md:hidden",
              !expanded && "opacity-0",
            )}
          >
            <IconButton label="Reply" onClick={() => onReply("reply")}>
              <ArrowBendUpLeft className="size-4" />
            </IconButton>
            <IconButton label="Forward" onClick={() => onReply("forward")}>
              <ArrowBendUpRight className="size-4" />
            </IconButton>
          </div>
        </div>
      </ContextMenu>

      {message.unsubscribe && (
        <UnsubscribeDialog
          open={unsubscribeOpen}
          onOpenChange={setUnsubscribeOpen}
          accountId={accountId}
          accountEmail={accountEmail}
          threadId={threadId}
          messageId={message.id}
          from={message.from}
          unsubscribe={message.unsubscribe}
          onDone={() => setLeft(true)}
          onArchive={onArchive}
        />
      )}

      {/* Height and opacity, 200 ms. Base UI measures the body height. With
          reduced motion, the body only fades. */}
      <Collapsible.Panel
        className={cx(
          "h-(--collapsible-panel-height) overflow-hidden transition-[height,opacity] duration-200 ease-out data-ending-style:h-0 data-ending-style:opacity-0 data-starting-style:h-0 data-starting-style:opacity-0 motion-reduce:transition-opacity",
          instant && "duration-0",
        )}
      >
        {showDetails && (
          <dl className="mx-4 mb-3 grid grid-cols-[4rem_1fr] gap-x-3 gap-y-1 rounded-lg bg-zinc-50 p-3 text-xs dark:bg-zinc-900">
            <DetailRow label="From" value={formatAddress(message.from)} />
            {message.to.length > 0 && <DetailRow label="To" value={message.to.map(formatAddress).join(", ")} />}
            {message.cc.length > 0 && <DetailRow label="Cc" value={message.cc.map(formatAddress).join(", ")} />}
            {message.bcc.length > 0 && <DetailRow label="Bcc" value={message.bcc.map(formatAddress).join(", ")} />}
            {message.replyTo.length > 0 && (
              <DetailRow label="Reply to" value={message.replyTo.map(formatAddress).join(", ")} />
            )}
            <DetailRow label="Date" value={formatFullDate(message.date)} />
          </dl>
        )}

        {onEditDraft && (
          <div className="flex gap-2 px-4 pb-3">
            <Button onClick={onEditDraft} className="h-8">
              <PencilSimple className="size-3.5" /> Edit draft
            </Button>
            {onDiscardDraft && (
              <Button variant="ghost" onClick={onDiscardDraft} className="h-8">
                <Trash className="size-3.5" /> Discard
              </Button>
            )}
          </div>
        )}

        <div className="px-4 pb-4">
          {message.html ? (
            <EmailFrame html={message.html} showQuotes={showQuotes} title={message.subject} />
          ) : (
            <div dir="auto" className="text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
              <Linkified text={text!.body} />
              {showQuotes && text!.quoted && (
                <div className="mt-3 border-l-2 border-zinc-200 pl-3 text-zinc-500 dark:border-zinc-700">
                  <Linkified text={text!.quoted} />
                </div>
              )}
            </div>
          )}

          {(message.hasQuote || text?.quoted) && (
            <Hint label={showQuotes ? "Hide quoted text" : "Show quoted text"}>
              <button
                type="button"
                aria-label={showQuotes ? "Hide quoted text" : "Show quoted text"}
                aria-expanded={showQuotes}
                onClick={() => setShowQuotes((value) => !value)}
                className="press mt-2 rounded-md bg-zinc-100 px-2 py-0.5 text-zinc-500 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700"
              >
                <DotsThree className="size-4" />
              </button>
            </Hint>
          )}

          {message.attachments.length > 0 && (
            <ul className="mt-4 grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-2">
              {message.attachments.map((attachment) => {
                const preview = attachmentUrl(accountId, message.id, attachment.id);
                const download = attachmentUrl(accountId, message.id, attachment.id, true);
                const isImage = IMAGE_TYPES.test(attachment.mimeType);
                const canView = canPreview(attachment.mimeType);
                return (
                  <li key={attachment.id}>
                    <a
                      href={canView ? preview : download}
                      // Before the page is interactive, a new tab is the fallback. A new tab has its own way back.
                      target="_blank"
                      rel="noreferrer"
                      onClick={(event) => {
                        if (event.metaKey || event.ctrlKey || event.shiftKey) return;
                        // On a phone, a file that the app cannot show opens in the viewer, so the user can share it.
                        // On a computer, the click downloads the file as before.
                        const touch = window.matchMedia("(pointer: coarse)").matches;
                        if (!canView && !(touch && canShareFiles())) return;
                        event.preventDefault();
                        setViewed({ filename: attachment.filename, mimeType: attachment.mimeType, preview, download });
                      }}
                      className="group flex flex-col overflow-hidden rounded-lg border border-zinc-200 transition-[border-color,box-shadow] hover:border-zinc-300 hover:shadow-sm dark:border-zinc-800 dark:hover:border-zinc-700"
                    >
                      {isImage && (
                        <img src={preview} alt="" loading="lazy" className="h-28 w-full bg-zinc-50 object-cover dark:bg-zinc-900" />
                      )}
                      <span className="flex items-center gap-2 px-3 py-2">
                        <FileText className="size-4 shrink-0 text-zinc-400" />
                        <span className="min-w-0 flex-1">
                          <FileName name={attachment.filename} className="text-xs font-medium" />
                          <span className="block text-[11px] text-zinc-400">{formatSize(attachment.size)}</span>
                        </span>
                        <DownloadSimple
                          className="size-3.5 text-zinc-400 opacity-0 transition-opacity group-hover:opacity-100"
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            window.location.href = download;
                          }}
                        />
                      </span>
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
          <AttachmentViewer attachment={viewed} onClose={() => setViewed(null)} />
        </div>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-zinc-400">{label}</dt>
      <dd className="break-words text-zinc-700 dark:text-zinc-300">{value}</dd>
    </>
  );
}

/** Splits a plain-text message into the new text and the quoted reply chain. */
function splitQuoted(text: string) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex(
    (line, i) =>
      /^On .+wrote:\s*$/.test(line.trim()) ||
      /^-{2,}\s*(Original|Forwarded) Message\s*-{2,}/i.test(line.trim()) ||
      (line.startsWith(">") && lines.slice(i).every((l) => l.startsWith(">") || !l.trim())),
  );
  if (start <= 0) return { body: text.trimEnd(), quoted: "" };
  return { body: lines.slice(0, start).join("\n").trimEnd(), quoted: lines.slice(start).join("\n") };
}

const URL_PATTERN = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g;

function Linkified({ text }: { text: string }) {
  const parts = text.split(URL_PATTERN);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <a key={i} href={part} target="_blank" rel="noopener noreferrer" className="text-accent-600 hover:underline">
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();
  const list = useOutletContext<ListOutletContext | undefined>();
  const message = isRouteErrorResponse(error)
    ? String(error.data)
    : "Something went wrong while the conversation loaded.";
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-white p-8 text-center dark:bg-zinc-950">
      <p className="max-w-sm text-sm text-zinc-500">{message}</p>
      {list && (
        <button type="button" onClick={list.closeThread} className="text-sm font-medium text-accent-600 hover:underline">
          Back to the list
        </button>
      )}
    </div>
  );
}
