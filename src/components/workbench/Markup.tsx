// Drawing on the PDF: the floating action bar at the bottom of the editor, the pointer and
// keyboard handling for its tools, and the editor for handwritten text.
//
// Marks are painted by PageRenderer (an SVG layer per page, in page units); this file only turns
// pointer movement into marks and keeps the renderer's draft in sync while a drag is under way.

import { ChevronUp, Circle, Minus, MousePointer2, MoveUpRight, PenLine, Square, Trash2, Type, Undo2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Kbd } from "@/components/ui/kbd";
import { Toolbar, ToolbarButton, ToolbarSeparator } from "@/components/ui/toolbar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip";
import { INK_COLORS, INK_SIZES, SHAPE_KINDS, type InkColor, type InkSize, type MarkData, type ShapeKind } from "@/lib/api";
import { canUndoMarks, useApp, type Tool } from "@/lib/store";
import { cn } from "@/lib/utils";
import { HAND_FONT, TEXT_LINE, TEXT_SIZE, type DraftMark, type PageRenderer } from "@/lib/viewer";

const shapeInfo: Record<ShapeKind, { label: string; key: string; icon: ReactNode }> = {
  rect: { label: "Rectangle", key: "R", icon: <Square /> },
  ellipse: { label: "Ellipse", key: "O", icon: <Circle /> },
  line: { label: "Line", key: "L", icon: <Minus className="-rotate-45" /> },
  arrow: { label: "Arrow", key: "A", icon: <MoveUpRight /> },
};
const colorName: Record<InkColor, string> = { graphite: "Graphite", red: "Red", blue: "Blue", green: "Green" };
const sizeName: Record<InkSize, string> = { s: "Thin", m: "Medium", l: "Thick" };
/** Stroke preview heights for the size buttons, in px. */
const sizeBar: Record<InkSize, number> = { s: 1.5, m: 2.5, l: 4 };
const keyTool: Record<string, Tool> = { v: "select", p: "pen", r: "rect", o: "ellipse", l: "line", a: "arrow", t: "text" };

// ---------- the action bar ----------

function Tip({ label, shortcut, children }: { label: string; shortcut?: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger render={children as React.ReactElement} />
      <TooltipPopup side="top">
        <span className="flex items-center gap-2">
          {label}
          {shortcut && <Kbd className="h-4 text-[10px]">{shortcut}</Kbd>}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}

const barButton =
  "grid size-7 place-items-center rounded-md text-muted-foreground transition-[background-color,color,scale] duration-150 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4";
const barButtonOn = "bg-selected text-primary hover:bg-selected hover:text-primary";

function ToolToggle({ tool, label, shortcut, children }: { tool: Tool; label: string; shortcut: string; children: ReactNode }) {
  const on = useApp((s) => s.tool === tool);
  return (
    <Tip label={label} shortcut={shortcut}>
      <ToolbarButton aria-label={label} aria-pressed={on} onClick={() => useApp.getState().setTool(tool)} className={cn(barButton, on && barButtonOn)}>
        {children}
      </ToolbarButton>
    </Tip>
  );
}

/** One button for the four shapes: it draws the last shape used; the chevron picks another. */
function ShapeTool() {
  const tool = useApp((s) => s.tool);
  const shape = useApp((s) => s.shape);
  const on = (SHAPE_KINDS as string[]).includes(tool);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && (e.stopPropagation(), setOpen(false));
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc, true);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc, true);
    };
  }, [open]);
  const info = shapeInfo[shape];
  return (
    <div ref={box} className="relative flex items-center">
      <Tip label={info.label} shortcut={info.key}>
        <ToolbarButton
          aria-label={info.label}
          aria-pressed={on}
          onClick={() => useApp.getState().setTool(shape)}
          className={cn(barButton, "rounded-r-none", on && barButtonOn)}
        >
          {info.icon}
        </ToolbarButton>
      </Tip>
      <ToolbarButton
        aria-label="Choose a shape"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen(!open)}
        className={cn(barButton, "w-3.5 rounded-l-none [&_svg]:size-3", on && barButtonOn, open && "text-foreground")}
      >
        <ChevronUp />
      </ToolbarButton>
      {open && (
        <div
          role="menu"
          aria-label="Shapes"
          className="absolute bottom-full left-1/2 mb-2.5 flex -translate-x-1/2 flex-col gap-0.5 rounded-lg border bg-popover p-1 shadow-lg/10 duration-150 animate-in fade-in slide-in-from-bottom-1"
        >
          {SHAPE_KINDS.map((k) => (
            <button
              key={k}
              role="menuitemradio"
              aria-checked={shape === k}
              autoFocus={shape === k}
              onClick={() => {
                useApp.getState().setTool(k);
                setOpen(false);
              }}
              className={cn(
                "flex h-7 items-center gap-2.5 rounded-md pr-2 pl-1.5 text-xs whitespace-nowrap outline-none hover:bg-accent focus-visible:bg-accent [&_svg]:size-4",
                shape === k && "text-primary",
              )}
            >
              {shapeInfo[k].icon}
              <span className="flex-1 text-left text-foreground">{shapeInfo[k].label}</span>
              <Kbd className="h-4 text-[10px]">{shapeInfo[k].key}</Kbd>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ActionBar() {
  const color = useApp((s) => s.inkColor);
  const size = useApp((s) => s.inkSize);
  const selected = useApp((s) => s.selectedMark);
  const docId = useApp((s) => s.doc?.id);
  useApp((s) => s.marks); // every mark change can change what undo would do
  const { setInkColor, setInkSize, undoMark, deleteMark } = useApp.getState();
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-2">
      <Toolbar
        aria-label="Draw on the page"
        className="pointer-events-auto items-center gap-0.5 rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg/10"
      >
        <ToolToggle tool="select" label="Select" shortcut="V">
          <MousePointer2 />
        </ToolToggle>
        <ToolToggle tool="pen" label="Pen" shortcut="P">
          <PenLine />
        </ToolToggle>
        <ShapeTool />
        <ToolToggle tool="text" label="Handwritten text" shortcut="T">
          <Type />
        </ToolToggle>

        <ToolbarSeparator orientation="vertical" className="mx-1 h-4" />

        <div role="radiogroup" aria-label="Ink color" className="flex items-center">
          {INK_COLORS.map((c) => (
            <Tip key={c} label={colorName[c]}>
              <ToolbarButton
                role="radio"
                aria-label={colorName[c]}
                aria-checked={color === c}
                onMouseDown={(e) => e.preventDefault() /* keep the text being typed focused */}
                onClick={() => setInkColor(c)}
                className={cn(barButton, "size-6")}
              >
                <span
                  className={cn("size-3.5 rounded-full", color === c && "ring-2 ring-ring ring-offset-2 ring-offset-popover")}
                  style={{ background: `var(--ink-${c})` }}
                />
              </ToolbarButton>
            </Tip>
          ))}
        </div>

        <ToolbarSeparator orientation="vertical" className="mx-1 hidden h-4 @[26rem]/editor:block" />

        <div role="radiogroup" aria-label="Stroke and text size" className="hidden items-center @[26rem]/editor:flex">
          {INK_SIZES.map((z) => (
            <Tip key={z} label={sizeName[z]}>
              <ToolbarButton
                role="radio"
                aria-label={sizeName[z]}
                aria-checked={size === z}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setInkSize(z)}
                className={cn(barButton, "size-6", size === z && barButtonOn)}
              >
                <span className="w-3.5 rounded-full bg-current" style={{ height: sizeBar[z] }} />
              </ToolbarButton>
            </Tip>
          ))}
        </div>

        <ToolbarSeparator orientation="vertical" className="mx-1 h-4" />

        <Tip label="Undo" shortcut="⌘Z">
          <ToolbarButton aria-label="Undo" disabled={!docId || !canUndoMarks(docId)} onClick={() => undoMark()} className={barButton}>
            <Undo2 />
          </ToolbarButton>
        </Tip>
        {selected !== null && (
          <Tip label="Delete" shortcut="⌫">
            <ToolbarButton aria-label="Delete the selected mark" onClick={() => deleteMark(selected)} className={cn(barButton, "hover:text-destructive-foreground")}>
              <Trash2 />
            </ToolbarButton>
          </Tip>
        )}
      </Toolbar>
    </div>
  );
}

// ---------- pointer and keyboard ----------

const typing = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
};

/** Snap a shape drag with ⇧: lines to 45°, rectangles and ellipses to squares and circles. */
function constrain(kind: ShapeKind, a: [number, number], b: [number, number], aspect: number): [number, number] {
  // Work in screen-proportional units: y is scaled by the page's height/width.
  const dx = b[0] - a[0];
  const dy = (b[1] - a[1]) * aspect;
  if (kind === "line" || kind === "arrow") {
    const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    const len = Math.hypot(dx, dy);
    return [a[0] + len * Math.cos(ang), a[1] + (len * Math.sin(ang)) / aspect];
  }
  const side = Math.max(Math.abs(dx), Math.abs(dy));
  return [a[0] + Math.sign(dx || 1) * side, a[1] + (Math.sign(dy || 1) * side) / aspect];
}

/** Turns pointer and key input on the viewer into marks. Renders the handwritten-text editor. */
export function Markup({ renderer, root }: { renderer: RefObject<PageRenderer | null>; root: RefObject<HTMLDivElement | null> }) {
  useEffect(() => {
    const el = root.current!;
    let drag: { stop(): void } | null = null;

    const onDown = (e: PointerEvent) => {
      const r = renderer.current;
      if (!r || e.button !== 0 || (e.target as Element).closest?.("[data-floating]")) return;
      const app = useApp.getState();
      const { tool } = app;

      if (tool === "select") {
        const m = r.markAt(e.clientX, e.clientY);
        if (!m) {
          if (app.selectedMark !== null) app.selectMark(null);
          return; // let text selection happen
        }
        e.preventDefault(); // no text selection: this drag moves the mark
        window.getSelection()?.removeAllRanges();
        app.selectMark(m.id);
        const start = r.pointOn(m.page, e.clientX, e.clientY);
        const x0 = e.clientX;
        const y0 = e.clientY;
        let moved: MarkData | null = null;
        drag = follow(el, e, (ev) => {
          if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 3) return;
          // Not clamped: a mark can be dragged partly off its page, as with shapes in Preview.
          const b = r.pageElement(m.page)!.getBoundingClientRect();
          const dx = (ev.clientX - b.left) / b.width - start[0];
          const dy = (ev.clientY - b.top) / b.height - start[1];
          moved = { ...m.data, points: m.data.points.map(([x, y]) => [x + dx, y + dy] as [number, number]) };
          r.setDraft({ ...m, data: moved });
        }, () => {
          r.setDraft(null);
          if (moved) void useApp.getState().updateMark(m.id, { data: moved });
        });
        return;
      }

      const hit = r.pagePoint(e.clientX, e.clientY);
      if (!hit) return;
      e.preventDefault();

      if (tool === "text") {
        // A click on existing text edits it; anywhere else starts new text there.
        (document.activeElement as HTMLElement | null)?.blur?.(); // saves text being typed
        const m = r.markAt(e.clientX, e.clientY);
        if (m?.kind === "text") app.startText({ id: m.id });
        else app.startText(hit);
        return;
      }

      const { page } = hit;
      const color = app.inkColor;
      const size = app.inkSize;
      const b = r.pageElement(page)!.getBoundingClientRect();
      const aspect = b.height / b.width;
      const pts: [number, number][] = [hit.point];
      let last = { x: e.clientX, y: e.clientY };
      const draft = (points: [number, number][]): DraftMark => ({ page, kind: tool, color, data: { points, size } });
      r.setDraft(draft(pts));
      drag = follow(el, e, (ev) => {
        const p = r.pointOn(page, ev.clientX, ev.clientY);
        if (tool === "pen") {
          // Skip points closer than a pixel or so: they add weight, not shape.
          if (Math.hypot(ev.clientX - last.x, ev.clientY - last.y) < 1.5) return;
          last = { x: ev.clientX, y: ev.clientY };
          pts.push(p);
          r.setDraft(draft(pts));
        } else {
          pts[1] = ev.shiftKey ? constrain(tool, pts[0], p, aspect) : p;
          r.setDraft(draft([pts[0], pts[1]]));
        }
      }, (cancelled) => {
        r.setDraft(null);
        if (cancelled) return;
        if (tool !== "pen") {
          // A click, not a drag: nothing to draw.
          if (!pts[1] || Math.hypot((pts[1][0] - pts[0][0]) * b.width, (pts[1][1] - pts[0][1]) * b.height) < 4) return;
        }
        const round = (v: number) => Math.round(v * 10000) / 10000;
        void useApp.getState().addMark(page, tool, { points: pts.map(([x, y]) => [round(x), round(y)]), size });
      });
    };

    const onDouble = (e: MouseEvent) => {
      const app = useApp.getState();
      if (app.tool !== "select") return;
      const m = renderer.current?.markAt(e.clientX, e.clientY);
      if (m?.kind === "text") {
        e.preventDefault();
        window.getSelection()?.removeAllRanges();
        app.startText({ id: m.id });
      }
    };

    // A move cursor over marks the select tool can pick up.
    let frame = 0;
    const onHover = (e: PointerEvent) => {
      if (frame || drag || e.buttons) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const over = useApp.getState().tool === "select" && !!renderer.current?.markAt(e.clientX, e.clientY);
        el.toggleAttribute("data-over-mark", over);
      });
    };

    const onKey = (e: KeyboardEvent) => {
      const app = useApp.getState();
      if (!app.doc || app.settingsOpen || app.paletteOpen || typing(e.target)) return;
      if (e.key === "Escape" && drag) {
        drag.stop();
        drag = null;
        return;
      }
      if (e.metaKey || e.ctrlKey) {
        if (e.key.toLowerCase() === "z" && !e.shiftKey && !e.altKey && canUndoMarks(app.doc.id)) {
          e.preventDefault();
          void app.undoMark();
        }
        return;
      }
      if (e.altKey) return;
      if (e.key === "Escape") {
        if (app.selectedMark !== null) app.selectMark(null);
        else if (app.tool !== "select") app.setTool("select");
        else return;
        e.preventDefault();
        return;
      }
      if ((e.key === "Backspace" || e.key === "Delete") && app.selectedMark !== null) {
        e.preventDefault();
        void app.deleteMark(app.selectedMark);
        return;
      }
      if (e.key === "Enter" && app.selectedMark !== null && app.marks.find((m) => m.id === app.selectedMark)?.kind === "text") {
        e.preventDefault();
        app.startText({ id: app.selectedMark });
        return;
      }
      const t = keyTool[e.key.toLowerCase()];
      if (t && !e.shiftKey) {
        e.preventDefault();
        app.setTool(t);
      }
    };

    el.addEventListener("pointerdown", onDown);
    el.addEventListener("dblclick", onDouble);
    el.addEventListener("pointermove", onHover, { passive: true });
    document.addEventListener("keydown", onKey);
    return () => {
      drag?.stop();
      cancelAnimationFrame(frame);
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("dblclick", onDouble);
      el.removeEventListener("pointermove", onHover);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  return <TextEditor renderer={renderer} root={root} />;
}

/** Follow a drag that started with `down`, until the button comes up (or `stop()` cancels it). */
function follow(el: HTMLElement, down: PointerEvent, move: (e: PointerEvent) => void, end: (cancelled: boolean) => void) {
  const id = down.pointerId;
  try {
    el.setPointerCapture(id);
  } catch {
    /* the pointer is already gone */
  }
  const onMove = (e: PointerEvent) => e.pointerId === id && move(e);
  const finish = (cancelled: boolean) => {
    el.removeEventListener("pointermove", onMove);
    el.removeEventListener("pointerup", onUp);
    el.removeEventListener("pointercancel", onCancel);
    if (el.hasPointerCapture(id)) el.releasePointerCapture(id);
    end(cancelled);
  };
  const onUp = (e: PointerEvent) => e.pointerId === id && finish(false);
  const onCancel = (e: PointerEvent) => e.pointerId === id && finish(true);
  el.addEventListener("pointermove", onMove);
  el.addEventListener("pointerup", onUp);
  el.addEventListener("pointercancel", onCancel);
  return { stop: () => finish(true) };
}

// ---------- handwritten text ----------

let measurer: CanvasRenderingContext2D | null = null;
function textWidth(line: string, px: number) {
  measurer ??= document.createElement("canvas").getContext("2d");
  if (!measurer) return line.length * px * 0.45;
  measurer.font = `${px}px ${HAND_FONT}`;
  return measurer.measureText(line).width;
}

/** A borderless textarea in the handwriting font, laid exactly over where the text will be drawn. */
function TextEditor({ renderer, root }: { renderer: RefObject<PageRenderer | null>; root: RefObject<HTMLDivElement | null> }) {
  const draft = useApp((s) => s.textDraft);
  const [text, setText] = useState("");
  const [place, setPlace] = useState<{ left: number; top: number; px: number } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const key = draft ? `${draft.id ?? "new"}:${draft.page}:${draft.point.join(",")}` : "";

  useEffect(() => setText(draft?.text ?? ""), [key]);

  useLayoutEffect(() => {
    if (!draft) return setPlace(null);
    const update = () => {
      const r = renderer.current;
      const p = r?.screenPoint(draft.page, draft.point);
      if (!r || !p) return;
      setPlace({ left: p.x, top: p.y, px: TEXT_SIZE[draft.size] * r.pxPerUnit(draft.page) });
    };
    update();
    const el = root.current!;
    el.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    // Zoom re-lays out the pages without a scroll event.
    const ro = new ResizeObserver(update);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      ro.disconnect();
    };
  }, [key, draft?.size]);

  useEffect(() => {
    if (!draft || !place) return;
    const t = area.current;
    if (t && document.activeElement !== t) {
      t.focus();
      t.setSelectionRange(t.value.length, t.value.length);
    }
  }, [key, !!place]);

  if (!draft || !place) return null;
  const lines = (text || " ").split("\n");
  const width = Math.max(...lines.map((l) => textWidth(l, place.px))) + place.px * 0.8;
  const height = lines.length * place.px * TEXT_LINE;
  const commit = () => useApp.getState().commitText(area.current?.value ?? text);
  return (
    <textarea
      ref={area}
      data-floating
      aria-label="Handwritten text"
      value={text}
      wrap="off"
      spellCheck={false}
      placeholder="Write…"
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
          e.preventDefault();
          e.stopPropagation();
          area.current?.blur();
        }
      }}
      className="fixed z-30 m-0 resize-none overflow-hidden rounded-[3px] border-0 bg-transparent p-0 whitespace-pre outline-1 outline-offset-4 outline-primary outline-dashed placeholder:text-muted-foreground/60"
      style={{
        left: place.left,
        // The textarea's first line box is centered on its line height; the SVG's first baseline is
        // set to match it (TEXT_LINE and 0.92 in viewer.ts).
        top: place.top,
        width,
        height,
        fontFamily: HAND_FONT,
        fontSize: place.px,
        lineHeight: TEXT_LINE,
        color: `var(--ink-${draft.color})`,
      }}
    />
  );
}
