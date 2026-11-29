// Highlighting in the PDF: a small toolbar over selected text, and an editor for a highlight's
// color and note. Both float over the viewer and follow it as it scrolls.

import { NotebookPen, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Textarea } from "@/components/ui/textarea";
import { HIGHLIGHT_COLORS, type HighlightColor } from "@/lib/api";
import { useApp } from "@/lib/store";
import { cn } from "@/lib/utils";
import type { PageRenderer } from "@/lib/viewer";
import { IconButton } from "./common";

const colorName: Record<HighlightColor, string> = { yellow: "Yellow", green: "Green", blue: "Blue", pink: "Pink" };

function Swatch({ color, active, onClick, label }: { color: HighlightColor; active?: boolean; onClick(): void; label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      title={label}
      onMouseDown={(e) => e.preventDefault() /* keep the text selection */}
      onClick={onClick}
      className={cn(
        "grid size-6 place-items-center rounded-md transition-colors hover:bg-accent",
        active && "bg-accent",
      )}
    >
      <span className="size-3.5 rounded-full border border-black/10" style={{ background: `var(--hl-${color})` }} />
    </button>
  );
}

const WORD = /[\p{L}\p{N}\p{M}'’-]/u;

/** Widen a text selection to whole words at both ends, as reading apps do, so a drag that stops
 *  mid-word still selects (and highlights) the word. Works within the text node at each end;
 *  pdf.js puts a word in one span. */
function snapToWords(sel: Selection) {
  const r = sel.getRangeAt(0).cloneRange();
  const { startContainer: sc, endContainer: ec } = r;
  let { startOffset: so, endOffset: eo } = r;
  if (sc.nodeType === Node.TEXT_NODE) {
    const t = (sc as Text).data;
    // Skip spaces at the start, then back up to the start of the word.
    const limit = sc === ec ? eo : t.length;
    while (so < limit && /\s/.test(t[so])) so++;
    if (so < t.length && WORD.test(t[so] ?? "")) while (so > 0 && WORD.test(t[so - 1])) so--;
  }
  if (ec.nodeType === Node.TEXT_NODE) {
    const t = (ec as Text).data;
    // Drop spaces at the end, then run on to the end of the word.
    const limit = sc === ec ? so : 0;
    while (eo > limit && /\s/.test(t[eo - 1])) eo--;
    if (eo > 0 && WORD.test(t[eo - 1] ?? "")) while (eo < t.length && WORD.test(t[eo])) eo++;
  }
  if (sc === ec && so >= eo) return;
  if (so === r.startOffset && eo === r.endOffset) return;
  // Keep the direction the user dragged in.
  const backward = sel.anchorNode === ec && sel.anchorOffset === r.endOffset && !(sc === ec && r.startOffset === r.endOffset);
  if (backward) sel.setBaseAndExtent(ec, eo, sc, so);
  else sel.setBaseAndExtent(sc, so, ec, eo);
}

/** Keep a floating element inside the window. */
function clampTo(x: number, y: number, w: number, h: number) {
  return { left: Math.max(8, Math.min(x, window.innerWidth - w - 8)), top: Math.max(8, Math.min(y, window.innerHeight - h - 8)) };
}

export function SelectionToolbar({ renderer, root }: { renderer: RefObject<PageRenderer | null>; root: RefObject<HTMLDivElement | null> }) {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const { addHighlight, editHighlight } = useApp.getState();

  useEffect(() => {
    const el = root.current!;
    const check = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return setPos(null);
      snapToWords(sel);
      const box = sel.getRangeAt(0).getBoundingClientRect();
      if (!box.width) return setPos(null);
      setPos(clampTo(box.left + box.width / 2 - 110, box.top - 44, 220, 36));
    };
    // After the mouse or keyboard finishes a selection, not on every change while dragging.
    // The toolbar and the editor live inside the viewer; their own clicks and typing don't count.
    const floating = (e: Event) => !!(e.target as Element | null)?.closest?.("[data-floating]");
    const later = (e: Event) => !floating(e) && setTimeout(check, 0);
    const onKey = (e: KeyboardEvent) => e.shiftKey && later(e);
    const onClick = (e: MouseEvent) => {
      if (floating(e)) return;
      // A plain click on highlighted text opens that highlight.
      if (!window.getSelection()?.isCollapsed) return;
      // Marks drawn over the text come first; drawing tools don't open highlights.
      if (useApp.getState().tool !== "select" || renderer.current?.markAt(e.clientX, e.clientY)) return;
      const h = renderer.current?.highlightAt(e.clientX, e.clientY);
      if (h) editHighlight(h.id);
    };
    const hide = () => setPos(null);
    el.addEventListener("mouseup", later);
    el.addEventListener("click", onClick);
    el.addEventListener("keyup", onKey);
    el.addEventListener("scroll", hide, { passive: true });
    const onSel = () => window.getSelection()?.isCollapsed && setPos(null);
    document.addEventListener("selectionchange", onSel);
    return () => {
      el.removeEventListener("mouseup", later);
      el.removeEventListener("click", onClick);
      el.removeEventListener("keyup", onKey);
      el.removeEventListener("scroll", hide);
      document.removeEventListener("selectionchange", onSel);
    };
  }, []);

  if (!pos) return null;
  const create = async (color: HighlightColor, withNote = false) => {
    const sel = window.getSelection();
    const parts = sel && renderer.current ? renderer.current.selectionToHighlights(sel) : [];
    sel?.removeAllRanges();
    setPos(null);
    for (const [i, p] of parts.entries()) await addHighlight(p.page, p.rects, p.text, color, withNote && i === parts.length - 1);
  };

  return (
    <div
      data-floating
      role="toolbar"
      aria-label="Highlight the selected text"
      className="fixed z-50 flex items-center gap-0.5 rounded-lg border bg-popover p-1 shadow-lg/10 duration-150 animate-in fade-in"
      style={pos}
    >
      {HIGHLIGHT_COLORS.map((c) => (
        <Swatch key={c} color={c} label={`Highlight ${colorName[c].toLowerCase()}`} onClick={() => create(c)} />
      ))}
      <span className="mx-1 h-4 w-px bg-border" />
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => create("yellow", true)}
        className="flex h-6 items-center gap-1.5 rounded-md px-2 text-xs transition-colors hover:bg-accent"
      >
        <NotebookPen className="size-3.5" />
        Add note
      </button>
    </div>
  );
}

export function HighlightEditor({ renderer, root }: { renderer: RefObject<PageRenderer | null>; root: RefObject<HTMLDivElement | null> }) {
  const id = useApp((s) => s.editingHighlight);
  const h = useApp((s) => s.highlights.find((x) => x.id === s.editingHighlight));
  const { updateHighlight, deleteHighlight, editHighlight } = useApp.getState();
  const [note, setNote] = useState("");
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const saved = useRef("");

  useEffect(() => {
    setNote(h?.note ?? "");
    saved.current = h?.note ?? "";
  }, [id]);

  // Sit just below the highlight, and follow it while the viewer scrolls.
  useLayoutEffect(() => {
    if (!h) return setPos(null);
    const place = () => {
      const b = renderer.current?.highlightBox(h);
      if (!b) return;
      const height = card.current?.offsetHeight ?? 180;
      const below = b.bottom + 8;
      const top = below + height > window.innerHeight - 8 ? b.top - height - 8 : below;
      setPos(clampTo(b.left, top, 300, height));
    };
    place();
    const el = root.current!;
    el.addEventListener("scroll", place, { passive: true });
    window.addEventListener("resize", place);
    return () => {
      el.removeEventListener("scroll", place);
      window.removeEventListener("resize", place);
    };
  }, [id, h?.page]);

  // Save the note as you type (debounced), and when the editor closes.
  useEffect(() => {
    if (!id || note === saved.current) return;
    const t = setTimeout(() => {
      saved.current = note;
      updateHighlight(id, { note });
    }, 500);
    return () => clearTimeout(t);
  }, [note, id]);

  const close = () => {
    if (id && note !== saved.current) updateHighlight(id, { note });
    editHighlight(null);
  };

  useEffect(() => {
    if (!id) return;
    const onDown = (e: MouseEvent) => {
      if (card.current && !card.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    // Let the click that opened the editor finish first.
    const t = setTimeout(() => document.addEventListener("mousedown", onDown), 0);
    document.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [id, note]);

  if (!h) return null;
  return (
    <div
      ref={card}
      data-floating
      role="dialog"
      aria-label={`Highlight on page ${h.page}`}
      className="fixed z-50 w-[300px] rounded-lg border bg-popover p-3 text-popover-foreground shadow-lg/10 duration-150 animate-in fade-in"
      style={pos ?? { left: -9999, top: 0 }}
    >
      <p className="mb-2 line-clamp-3 border-l-2 pl-2 text-xs leading-relaxed text-muted-foreground" style={{ borderColor: `var(--hl-${h.color})` }}>
        {h.text}
      </p>
      <Textarea
        autoFocus
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && e.metaKey && close()}
        placeholder="Add a note…"
        className="text-[13px] sm:text-[13px] [&_textarea]:min-h-16 [&_textarea]:resize-none"
      />
      <div className="mt-2 flex items-center gap-0.5">
        {HIGHLIGHT_COLORS.map((c) => (
          <Swatch key={c} color={c} active={h.color === c} label={colorName[c]} onClick={() => updateHighlight(h.id, { color: c })} />
        ))}
        <span className="ml-auto text-[11px] text-muted-foreground tabular-nums">p. {h.page}</span>
        <IconButton label="Delete highlight" className="size-6" onClick={() => deleteHighlight(h.id)}>
          <Trash2 className="size-3.5" />
        </IconButton>
      </div>
    </div>
  );
}
