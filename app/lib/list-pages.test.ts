import { describe, expect, it } from "vitest";
import { carryFirstPage, type ExtraPages } from "./list-pages";
import type { ThreadSummary } from "./mail";

const row = (id: string, day: number): ThreadSummary => ({
  accountId: "a",
  id,
  subject: id,
  snippet: "",
  participants: [],
  date: `2026-12-${String(day).padStart(2, "0")}T00:00:00Z`,
  unread: false,
  starred: false,
  messageCount: 1,
  hasAttachments: false,
});

const scrolled: ExtraPages = {
  list: "all/inbox?",
  carried: [],
  byTab: { important: { threads: [row("e1", 1)], cursor: "next" } },
};

describe("carryFirstPage", () => {
  it("keeps the extra pages and carries the rows that new mail pushed off the first page", () => {
    const previous = { threads: [row("c", 10), row("b", 9), row("a", 8)] };
    const next = { threads: [row("new", 11), row("c", 10), row("b", 9)] };
    const pages = carryFirstPage(scrolled, "all/inbox?", previous, next);
    expect(pages.byTab).toBe(scrolled.byTab);
    expect(pages.carried.map((t) => t.id)).toEqual(["a"]);
  });

  it("does not carry a row that went out of the folder", () => {
    const previous = { threads: [row("c", 10), row("gone", 9), row("a", 8)] };
    const next = { threads: [row("c", 10), row("a", 8)] };
    expect(carryFirstPage(scrolled, "all/inbox?", previous, next).carried).toEqual([]);
  });

  it("resets the pages for another list", () => {
    const pages = carryFirstPage(scrolled, "all/archive?", { threads: [] }, { threads: [] });
    expect(pages).toEqual({ list: "all/archive?", carried: [], byTab: {} });
  });

  it("carries no rows when no extra pages loaded", () => {
    const empty: ExtraPages = { list: "all/inbox?", carried: [], byTab: {} };
    const previous = { threads: [row("b", 9), row("a", 8)] };
    const next = { threads: [row("new", 11), row("b", 9)] };
    expect(carryFirstPage(empty, "all/inbox?", previous, next).carried).toEqual([]);
  });
});
