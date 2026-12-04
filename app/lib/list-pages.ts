import { threadKey, type ThreadSummary } from "./mail";

/** The pages that infinite scroll added to one list. */
export interface ExtraPages {
  /** The list key of the pages. */
  list: string;
  /**
   * Rows of an earlier first page that new mail pushed off the first page.
   * The extra pages start after the earlier first page, so these rows fill the gap.
   */
  carried: ThreadSummary[];
  /** The extra pages and the next cursor of each tab. */
  byTab: Partial<Record<string, { threads: ThreadSummary[]; cursor?: string }>>;
}

/**
 * Keeps the extra pages when the same list loads again. A first page of
 * another list resets them. When there are no extra pages, the new cursor
 * of the first page is correct, so no rows are carried.
 */
export function carryFirstPage(
  pages: ExtraPages,
  list: string,
  previous: { threads: ThreadSummary[] },
  next: { threads: ThreadSummary[] },
): ExtraPages {
  if (pages.list !== list) return { list, carried: [], byTab: {} };
  if (Object.keys(pages.byTab).length === 0) return pages.carried.length ? { ...pages, carried: [] } : pages;
  const shown = new Set(next.threads.map((t) => threadKey(t.accountId, t.id)));
  const oldest = next.threads.at(-1)?.date;
  // A row that is newer than the oldest row of the new first page and is not
  // on it went out of the folder, for example in an archive from another device.
  const dropped = previous.threads.filter(
    (t) => !shown.has(threadKey(t.accountId, t.id)) && (oldest === undefined || t.date <= oldest),
  );
  if (dropped.length === 0) return pages;
  const seen = new Set<string>();
  const carried = [...dropped, ...pages.carried].filter((t) => {
    const key = threadKey(t.accountId, t.id);
    if (seen.has(key) || shown.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ...pages, carried };
}
