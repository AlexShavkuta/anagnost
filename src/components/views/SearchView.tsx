import { ChevronDown, ChevronUp, FileSearch, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { api, type SearchResults } from "@/lib/api";
import { useApp } from "@/lib/store";
import { cn } from "@/lib/utils";
import { EmptyState, IconButton, ViewHeader } from "../workbench/common";

function highlight(text: string, q: string) {
  const words = q.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return text;
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*")})`, "gi");
  return text.split(re).map((p, i) => (i % 2 ? <mark key={i} className="rounded-[2px] bg-primary/15 text-inherit">{p}</mark> : p));
}

export function SearchView() {
  const doc = useApp((s) => s.doc);
  const missing = useApp((s) => s.textStatus.missing.length);
  const focusSeq = useApp((s) => s.searchFocusSeq);
  const { setSearch, goToPage } = useApp.getState();
  const [q, setQ] = useState(() => useApp.getState().search.query);
  const [res, setRes] = useState<SearchResults | null>(null);
  const [cur, setCur] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focusSeq]);

  // Search the whole document as you type; mark every match in the PDF.
  useEffect(() => {
    const query = q.trim();
    setCur(null);
    if (!doc || !query) {
      setRes(null);
      setSearch("");
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      api.search(doc.id, query).then((r) => {
        if (!live) return;
        setRes(r);
        setSearch(query);
      });
    }, 180);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, doc]);

  // Leaving the Search view clears the marks in the PDF.
  useEffect(() => () => useApp.getState().setSearch(""), []);

  const show = (i: number) => {
    if (!res?.hits.length) return;
    const n = (i + res.hits.length) % res.hits.length;
    const h = res.hits[n];
    setCur(n);
    goToPage(h.page);
    setSearch(q.trim(), { page: h.page, index: h.index });
    list.current?.querySelector(`[data-hit="${n}"]`)?.scrollIntoView({ block: "nearest" });
  };

  const count = res
    ? res.total === 0
      ? null
      : cur !== null
        ? `${cur + 1} of ${res.total}`
        : `${res.total} ${res.total === 1 ? "match" : "matches"}`
    : null;

  return (
    <div className="flex h-full flex-col">
      <ViewHeader title="Search" />
      <div className="px-3 pb-2">
        <InputGroup className="text-[13px] sm:text-[13px]">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            ref={input}
            size="sm"
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                show(cur === null ? (e.shiftKey ? -1 : 0) : cur + (e.shiftKey ? -1 : 1));
              }
            }}
            placeholder={doc ? "Search the document" : "Open a PDF to search it"}
            aria-label="Search the document"
            disabled={!doc}
            spellCheck={false}
          />
          {count && (
            <InputGroupAddon align="inline-end" className="gap-0">
              <IconButton label="Previous match (⇧↵)" className="size-6" onClick={() => show(cur === null ? -1 : cur - 1)}>
                <ChevronUp />
              </IconButton>
              <IconButton label="Next match (↵)" className="size-6" onClick={() => show(cur === null ? 0 : cur + 1)}>
                <ChevronDown />
              </IconButton>
            </InputGroupAddon>
          )}
        </InputGroup>
        {res && res.total > 0 && (
          <p className="mt-1.5 text-[11px] text-muted-foreground tabular-nums" aria-live="polite">
            {count} on {res.pages === 1 ? "1 page" : `${res.pages} pages`}
            {res.total > res.hits.length && ` (listing the first ${res.hits.length})`}
          </p>
        )}
      </div>
      {res && res.total === 0 && (
        <EmptyState icon={<FileSearch />} title="No results">
          {missing ? `${missing} pages have no text yet. Recognize them from the Map view.` : `Nothing on any page matches “${q.trim()}”.`}
        </EmptyState>
      )}
      <ul ref={list} className="min-h-0 flex-1 overflow-auto pb-3">
        {res?.hits.map((h, i) => (
          <li key={`${h.page}-${h.index}`}>
            <button
              data-hit={i}
              onClick={() => show(i)}
              className={cn("block w-full px-4 py-1 text-left hover:bg-accent/70", cur === i && "bg-selected hover:bg-selected")}
            >
              <div className="text-[11px] text-muted-foreground tabular-nums">Page {h.page}</div>
              <div className="line-clamp-2 text-xs leading-snug">{highlight(h.snippet, q)}</div>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
