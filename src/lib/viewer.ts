// Imperative pdf.js page rendering: a sized placeholder for every page; canvases and text
// layers are drawn by one scheduler, one page at a time, nearest to the reader's page first.
//
// Why a scheduler: pdf.js paints on the main thread. Starting a render for every page that
// comes near the viewport (or every page you click through quickly) makes them all compete,
// so the page you want waits behind ones you've already left, and the UI stutters.

import type { Highlight, InkSize, Mark } from "./api";
import { perf } from "./perf";
import { pdfjs, type PDFDocumentProxy } from "./pdf";

type State = { scale: number; canvas: boolean; text: boolean };
/** A mark as drawn: a saved one, or one being drawn or moved (with the id of the mark it replaces). */
export type DraftMark = Pick<Mark, "page" | "kind" | "color" | "data"> & { id?: number };

/** Marks are drawn in page units: the page is 1000 wide, so strokes and text scale with zoom. */
const UNITS = 1000;
export const STROKE: Record<InkSize, number> = { s: 1.6, m: 2.6, l: 4.2 };
export const TEXT_SIZE: Record<InkSize, number> = { s: 18, m: 24, l: 32 };
export const TEXT_LINE = 1.15;
export const HAND_FONT = "'Caveat Variable', 'Bradley Hand', cursive";
const SVG = "http://www.w3.org/2000/svg";

/** How far outside the viewport pages are drawn ahead, and how far before they're freed. */
const NEAR_MARGIN = "1000px 0px";
const KEEP_MARGIN = "3500px 0px";
/** Cap each canvas (in device pixels) so huge or zoomed pages stay quick to paint. */
const MAX_CANVAS_PIXELS = 12_000_000;
/** Selectable text waits until navigation settles: building it is slow on dense pages in WebKit. */
const TEXT_SETTLE_MS = 400;

export class PageRenderer {
  private pdf: PDFDocumentProxy | null = null;
  private scale = 1;
  private divs: HTMLElement[] = [];
  private states = new Map<number, State>();
  /** Pages in the drawing zone around the viewport. */
  private near = new Set<number>();
  /** The page the reader is on or jumping to; work closest to it goes first. */
  private focus = 1;
  private focusAt = 0;
  private settleTimer: number | undefined;
  private busy: { page: number; cancel(): void } | null = null;
  private nearObs: IntersectionObserver;
  /** Saved highlights by page, and the one being edited (outlined). */
  private highlights = new Map<number, Highlight[]>();
  private activeHighlight: number | null = null;
  /** The search being shown: matches per page (from the text layers built so far), and the
   *  current match, scrolled into view once its page's text exists. */
  private searchRegex: RegExp | null = null;
  private searchRanges = new Map<number, Range[]>();
  private searchCurrent: { page: number; index: number } | null = null;
  private revealCurrent = false;
  private farObs: IntersectionObserver;
  /** Marks by page; the selected one (outlined), one hidden while its text is edited, and the
   *  one being drawn or dragged. */
  private marks = new Map<number, Mark[]>();
  private selectedMark: number | null = null;
  private hiddenMark: number | null = null;
  private draft: DraftMark | null = null;

  constructor(
    private root: HTMLElement,
    private container: HTMLElement,
  ) {
    this.nearObs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const n = Number((e.target as HTMLElement).dataset.page);
          if (e.isIntersecting) this.near.add(n);
          else this.near.delete(n);
        }
        this.pump();
      },
      { root, rootMargin: NEAR_MARGIN },
    );
    this.farObs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (!e.isIntersecting) this.release(Number((e.target as HTMLElement).dataset.page));
      },
      { root, rootMargin: KEEP_MARGIN },
    );
  }

  async layout(pdf: PDFDocumentProxy, scale: number) {
    this.pdf = pdf;
    this.scale = scale;
    // Every page's real size up front, so nothing shifts when pages draw.
    const sizes = await Promise.all(
      Array.from({ length: pdf.numPages }, (_, i) => pdf.getPage(i + 1).then((p) => p.getViewport({ scale }))),
    );
    if (this.pdf !== pdf || this.scale !== scale) return;
    this.nearObs.disconnect();
    this.farObs.disconnect();
    this.busy?.cancel();
    this.busy = null;
    this.states.clear();
    this.near.clear();
    const frag = document.createDocumentFragment();
    this.divs = sizes.map((vp, i) => {
      const div = document.createElement("div");
      div.className = "page";
      div.dataset.page = String(i + 1);
      div.style.width = `${vp.width}px`;
      div.style.height = `${vp.height}px`;
      frag.appendChild(div);
      return div;
    });
    this.container.replaceChildren(frag);
    for (const div of this.divs) {
      this.nearObs.observe(div);
      this.farObs.observe(div);
    }
  }

  /** No document (an empty tab): stop all drawing and clear the pages. */
  clear() {
    this.pdf = null;
    this.busy?.cancel();
    this.busy = null;
    this.nearObs.disconnect();
    this.farObs.disconnect();
    this.states.clear();
    this.near.clear();
    this.divs = [];
    this.container.replaceChildren();
  }

    pageElement(n: number): HTMLElement | null {
    return this.divs[n - 1] ?? null;
  }

  /** Jump to a page without passing through the ones in between; it's drawn first. */
  show(n: number) {
    const div = this.pageElement(n);
    if (!div) return;
    this.near.add(n); // before the observer catches up
    this.root.scrollTop = div.offsetTop - 12;
    this.setFocus(n);
  }

  /** Called as the reader scrolls. */
  setFocus(n: number) {
    if (n !== this.focus) {
      this.focusAt = performance.now();
      perf.mark(`focus ${n}`);
    }
    this.focus = n;
    // Drop work for a page the reader has jumped away from.
    if (this.busy && Math.abs(this.busy.page - n) > 2) {
      this.busy.cancel();
      this.busy = null;
    }
    this.pump();
  }

  /** The page under the top third of the viewport (binary search; pages are in order). */
  visiblePage(): number | null {
    if (this.divs.length === 0) return null;
    const y = this.root.scrollTop + this.root.clientHeight / 3;
    let lo = 0;
    let hi = this.divs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.divs[mid].offsetTop <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  /** The next job: canvases nearest the focus first; then, once navigation has settled,
   *  text layers for the page in view and its neighbours. */
  private next(): { page: number; kind: "canvas" | "text" } | null {
    const settled = performance.now() - this.focusAt >= TEXT_SETTLE_MS;
    let best: { page: number; kind: "canvas" | "text"; cost: number } | null = null;
    let textWaiting = false;
    for (const n of this.near) {
      const st = this.states.get(n);
      const d = Math.abs(n - this.focus);
      let job: { kind: "canvas" | "text"; cost: number } | null = null;
      if (!st || st.scale !== this.scale || !st.canvas) job = { kind: "canvas", cost: d };
      else if (!st.text && d <= 1) {
        if (settled) job = { kind: "text", cost: 2.5 + d };
        else textWaiting = true;
      }
      if (job && (!best || job.cost < best.cost)) best = { page: n, ...job };
    }
    if (!best && textWaiting) {
      clearTimeout(this.settleTimer);
      this.settleTimer = window.setTimeout(() => this.pump(), TEXT_SETTLE_MS - (performance.now() - this.focusAt) + 10);
    }
    return best;
  }

  private pump() {
    if (this.busy || !this.pdf) return;
    const job = this.next();
    if (!job) return;
    const started = performance.now();
    const run = job.kind === "canvas" ? this.drawCanvas(job.page) : this.drawText(job.page);
    const mine = this.busy;
    run.finally(() => {
      perf.mark(`${job.kind} ${job.page} ${Math.round(performance.now() - started)}ms`);
      if (this.busy === mine) this.busy = null;
      // Yield a frame between pages so scrolling and clicks stay responsive.
      requestAnimationFrame(() => this.pump());
    });
  }

  private async drawCanvas(n: number) {
    const pdf = this.pdf!;
    const scale = this.scale;
    let cancelled = false;
    let task: { cancel(): void } | null = null;
    this.busy = { page: n, cancel: () => ((cancelled = true), task?.cancel()) };

    const page = await pdf.getPage(n);
    if (cancelled || pdf !== this.pdf) return;
    const vp = page.getViewport({ scale });
    const ratio = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / (vp.width * vp.height)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(vp.width * ratio);
    canvas.height = Math.floor(vp.height * ratio);
    canvas.style.width = `${vp.width}px`;
    canvas.style.height = `${vp.height}px`;
    const render = page.render({ canvas, viewport: vp, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined });
    task = render;
    try {
      await render.promise;
    } catch {
      canvas.width = canvas.height = 0;
      return; // cancelled: jumped elsewhere, zoomed, or a new document
    }
    if (cancelled || pdf !== this.pdf || scale !== this.scale) return;
    const div = this.pageElement(n)!;
    div.style.setProperty("--scale-factor", String(scale));
    const old = div.querySelector("canvas");
    if (old) old.width = old.height = 0;
    div.replaceChildren(canvas);
    this.paintHighlights(n);
    this.paintMarks(n);
    this.states.set(n, { scale, canvas: true, text: false });
  }

  private async drawText(n: number) {
    const pdf = this.pdf!;
    const scale = this.scale;
    let cancelled = false;
    let layer: { cancel(): void } | null = null;
    this.busy = { page: n, cancel: () => ((cancelled = true), layer?.cancel()) };
    const st = this.states.get(n);
    if (st) st.text = true; // don't retry a failed one in a loop
    const page = await pdf.getPage(n);
    const content = await page.getTextContent();
    if (cancelled || pdf !== this.pdf || scale !== this.scale) {
      if (st) st.text = false;
      return;
    }
    const div = this.pageElement(n)!;
    const textDiv = document.createElement("div");
    textDiv.className = "textLayer";
    const tl = new pdfjs.TextLayer({ textContentSource: content, container: textDiv, viewport: page.getViewport({ scale }) });
    layer = tl;
    try {
      await tl.render();
    } catch {
      if (st) st.text = false;
      return;
    }
    if (cancelled) {
      if (st) st.text = false;
      return;
    }
    div.querySelector(".textLayer")?.remove();
    // Under the marks, which are drawn over the text.
    div.insertBefore(textDiv, div.querySelector(".markLayer"));
    this.markSearch(n);
  }

  // ---------- highlights ----------

  setHighlights(list: Highlight[], active: number | null) {
    this.highlights.clear();
    for (const h of list) this.highlights.set(h.page, [...(this.highlights.get(h.page) ?? []), h]);
    this.activeHighlight = active;
    for (const [n, st] of this.states) if (st.canvas) this.paintHighlights(n);
  }

  private paintHighlights(n: number) {
    const div = this.pageElement(n);
    if (!div) return;
    div.querySelector(".hlLayer")?.remove();
    const list = this.highlights.get(n);
    if (!list?.length) return;
    const layer = document.createElement("div");
    layer.className = "hlLayer";
    for (const h of list) {
      for (const [x, y, w, hgt] of h.rects) {
        const r = document.createElement("div");
        r.dataset.color = h.color;
        if (h.id === this.activeHighlight) r.dataset.active = "";
        Object.assign(r.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${hgt * 100}%` });
        layer.appendChild(r);
      }
      const last = h.rects[h.rects.length - 1];
      if (h.note.trim() && last) {
        const dot = document.createElement("i");
        Object.assign(dot.style, { left: `${(last[0] + last[2]) * 100}%`, top: `${last[1] * 100}%` });
        layer.appendChild(dot);
      }
    }
    // Under the text layer, which comes after the canvas.
    div.insertBefore(layer, div.querySelector(".textLayer"));
  }

  /** Where a highlight's last line is on screen (the page's box is known even before it draws). */
  highlightBox(h: Highlight): { left: number; top: number; bottom: number } | null {
    const div = this.pageElement(h.page);
    const last = h.rects[h.rects.length - 1];
    if (!div || !last) return null;
    const b = div.getBoundingClientRect();
    const first = h.rects[0];
    return { left: b.left + first[0] * b.width, top: b.top + first[1] * b.height, bottom: b.top + (last[1] + last[3]) * b.height };
  }

  /** The highlight under a point on screen, if any. */
  highlightAt(x: number, y: number): Highlight | null {
    const page = this.pageAtPoint(x, y);
    if (!page) return null;
    const box = page.div.getBoundingClientRect();
    const fx = (x - box.left) / box.width;
    const fy = (y - box.top) / box.height;
    for (const h of this.highlights.get(page.n) ?? []) {
      if (h.rects.some(([rx, ry, rw, rh]) => fx >= rx && fx <= rx + rw && fy >= ry && fy <= ry + rh)) return h;
    }
    return null;
  }

  private pageAtPoint(x: number, y: number) {
    for (const n of this.near) {
      const div = this.pageElement(n);
      const b = div?.getBoundingClientRect();
      if (div && b && x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) return { n, div };
    }
    return null;
  }

  /** Turn the current text selection into highlight rectangles, one entry per page. Rectangles
   *  are merged per line and stored as fractions of the page, so they hold at any zoom. */
  selectionToHighlights(sel: Selection): { page: number; rects: Highlight["rects"]; text: string }[] {
    if (sel.rangeCount === 0 || sel.isCollapsed) return [];
    const range = sel.getRangeAt(0);
    const byPage = new Map<number, { div: HTMLElement; rects: DOMRect[] }>();
    for (const r of range.getClientRects()) {
      if (r.width < 1 || r.height < 1) continue;
      const page = this.pageAtPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!page) continue;
      const entry = byPage.get(page.n) ?? { div: page.div, rects: [] };
      entry.rects.push(r);
      byPage.set(page.n, entry);
    }
    const out: { page: number; rects: Highlight["rects"]; text: string }[] = [];
    for (const [n, { div, rects }] of [...byPage].sort((a, b) => a[0] - b[0])) {
      const box = div.getBoundingClientRect();
      const lines: { top: number; bottom: number; left: number; right: number }[] = [];
      for (const r of rects.sort((a, b) => a.top - b.top || a.left - b.left)) {
        const line = lines.find((l) => Math.abs((l.top + l.bottom) / 2 - (r.top + r.bottom) / 2) < r.height / 2 && r.left <= l.right + 6);
        if (line) {
          line.left = Math.min(line.left, r.left);
          line.right = Math.max(line.right, r.right);
          line.top = Math.min(line.top, r.top);
          line.bottom = Math.max(line.bottom, r.bottom);
        } else lines.push({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
      }
      const frac = lines.map(
        (l) => [(l.left - box.left) / box.width, (l.top - box.top) / box.height, (l.right - l.left) / box.width, (l.bottom - l.top) / box.height] as [number, number, number, number],
      );
      // The selected text on this page: the selection clipped to this page's text layer.
      let text = "";
      const layer = div.querySelector(".textLayer");
      if (layer) {
        const clip = document.createRange();
        clip.selectNodeContents(layer);
        if (range.compareBoundaryPoints(Range.START_TO_START, clip) > 0) clip.setStart(range.startContainer, range.startOffset);
        if (range.compareBoundaryPoints(Range.END_TO_END, clip) < 0) clip.setEnd(range.endContainer, range.endOffset);
        text = clip.toString();
      }
      out.push({ page: n, rects: frac, text: (text || sel.toString()).replace(/\s+/g, " ").trim() });
    }
    return out;
  }

  // ---------- marks ----------

  setMarks(list: Mark[], selected: number | null, hidden: number | null) {
    this.marks.clear();
    for (const m of list) this.marks.set(m.page, [...(this.marks.get(m.page) ?? []), m]);
    this.selectedMark = selected;
    this.hiddenMark = hidden;
    for (const [n, st] of this.states) if (st.canvas) this.paintMarks(n);
  }

  /** Show a mark being drawn or dragged (null to stop); only its page is repainted. */
  setDraft(d: DraftMark | null) {
    const pages = new Set([this.draft?.page, d?.page]);
    this.draft = d;
    for (const n of pages) if (n && this.states.get(n)?.canvas) this.paintMarks(n);
  }

  /** Page units for one page: [width, height]. */
  private units(n: number): [number, number] {
    const div = this.pageElement(n);
    const w = parseFloat(div?.style.width ?? "") || 1;
    const h = parseFloat(div?.style.height ?? "") || 1;
    return [UNITS, (UNITS * h) / w];
  }

  /** How many screen pixels one page unit is, on page n. */
  pxPerUnit(n: number) {
    const div = this.pageElement(n);
    return div ? div.getBoundingClientRect().width / UNITS : 1;
  }

  private paintMarks(n: number) {
    const div = this.pageElement(n);
    if (!div) return;
    div.querySelector(".markLayer")?.remove();
    const list: DraftMark[] = (this.marks.get(n) ?? []).filter((m) => m.id !== this.hiddenMark && m.id !== this.draft?.id);
    if (this.draft?.page === n) list.push(this.draft);
    if (!list.length) return;
    const [W, H] = this.units(n);
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("class", "markLayer");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("preserveAspectRatio", "none");
    div.appendChild(svg);
    for (const m of list) {
      const g = drawMark(m, W, H);
      svg.appendChild(g);
      if (m.id !== undefined && m.id === this.selectedMark) {
        const b = this.boxOf(g, m, W, H);
        const pad = 6;
        const r = el("rect", { x: b.x - pad, y: b.y - pad, width: b.w + pad * 2, height: b.h + pad * 2, rx: 3, class: "markSelection" });
        svg.appendChild(r);
      }
    }
  }

  /** A mark's box in page units. Text is measured as drawn, so it follows the font. */
  private boxOf(g: SVGGElement | null, m: DraftMark, W: number, H: number) {
    if (m.kind === "text" && g) {
      const b = (g as SVGGraphicsElement).getBBox();
      return { x: b.x, y: b.y, w: b.width, h: b.height };
    }
    const xs = m.data.points.map((p) => p[0] * W);
    const ys = m.data.points.map((p) => p[1] * H);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  }

  /** Where a point on screen falls on a page, as fractions of the page. */
  pagePoint(x: number, y: number): { page: number; point: [number, number] } | null {
    const page = this.pageAtPoint(x, y);
    if (!page) return null;
    const b = page.div.getBoundingClientRect();
    return { page: page.n, point: [(x - b.left) / b.width, (y - b.top) / b.height] };
  }

  /** The same, for a page already known, clamped to the page (drags may leave it). */
  pointOn(n: number, x: number, y: number): [number, number] {
    const b = this.pageElement(n)!.getBoundingClientRect();
    const c = (v: number) => Math.max(0, Math.min(1, v));
    return [c((x - b.left) / b.width), c((y - b.top) / b.height)];
  }

  /** The screen position of a point on a page. */
  screenPoint(n: number, p: [number, number]) {
    const b = this.pageElement(n)?.getBoundingClientRect();
    return b ? { x: b.left + p[0] * b.width, y: b.top + p[1] * b.height } : null;
  }

  /** The topmost mark under a point on screen: on a shape's line (not its inside), or anywhere on text. */
  markAt(x: number, y: number): Mark | null {
    const hit = this.pagePoint(x, y);
    if (!hit) return null;
    const [W, H] = this.units(hit.page);
    const px = hit.point[0] * W;
    const py = hit.point[1] * H;
    const slack = 6 / this.pxPerUnit(hit.page);
    const svg = this.pageElement(hit.page)?.querySelector(".markLayer");
    const list = this.marks.get(hit.page) ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m.kind === "text") {
        const g = svg?.querySelector(`[data-id="${m.id}"]`) as SVGGElement | null;
        const b = this.boxOf(g, m, W, H);
        if (px >= b.x - slack && px <= b.x + b.w + slack && py >= b.y - slack && py <= b.y + b.h + slack) return m;
        continue;
      }
      const line = outline(m, W, H);
      const tol = STROKE[m.data.size] / 2 + slack;
      for (let k = 1; k < line.length; k++) if (segDist(px, py, line[k - 1], line[k]) <= tol) return m;
      if (line.length === 1 && Math.hypot(px - line[0][0], py - line[0][1]) <= tol) return m;
    }
    return null;
  }

  // ---------- search ----------

  /** Mark every match of `query` on pages whose text exists; `current` gets its own color and is
   *  scrolled into view (now, or as soon as its page's text is built). */
  setSearch(query: string, current: { page: number; index: number } | null, reveal: boolean) {
    const words = query.trim().split(/\s+/).filter(Boolean);
    this.searchRegex = words.length ? new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*"), "gi") : null;
    this.searchCurrent = current;
    this.revealCurrent = reveal && !!current;
    this.searchRanges.clear();
    for (const [n, st] of this.states) if (st.text) this.findMatches(n);
    this.paintSearch();
  }

  private markSearch(n: number) {
    if (!this.searchRegex) return;
    this.findMatches(n);
    this.paintSearch();
  }

  private findMatches(n: number) {
    const layer = this.pageElement(n)?.querySelector(".textLayer");
    if (!layer || !this.searchRegex) return;
    // Concatenate the text nodes in order, remembering where each starts.
    const nodes: { node: Text; start: number }[] = [];
    let all = "";
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode() as Text | null; t; t = walker.nextNode() as Text | null) {
      nodes.push({ node: t, start: all.length });
      all += t.data;
    }
    const at = (i: number) => {
      let k = nodes.length - 1;
      while (k > 0 && nodes[k].start > i) k--;
      return { node: nodes[k].node, offset: Math.min(i - nodes[k].start, nodes[k].node.length) };
    };
    const ranges: Range[] = [];
    for (const m of all.matchAll(this.searchRegex)) {
      if (!m[0]) continue;
      const a = at(m.index!);
      const b = at(m.index! + m[0].length);
      const r = document.createRange();
      r.setStart(a.node, a.offset);
      r.setEnd(b.node, b.offset);
      ranges.push(r);
    }
    this.searchRanges.set(n, ranges);
  }

  private paintSearch() {
    const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
    const HighlightCtor = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
    if (!registry || !HighlightCtor) return; // older WebKit: no marks, navigation still works
    const cur = this.searchCurrent;
    const current = cur ? this.searchRanges.get(cur.page)?.[Math.min(cur.index, (this.searchRanges.get(cur.page)?.length ?? 1) - 1)] : undefined;
    const others = [...this.searchRanges.values()].flat().filter((r) => r !== current);
    if (others.length) registry.set("search", new HighlightCtor(...others));
    else registry.delete("search");
    if (current) registry.set("search-current", new HighlightCtor(current));
    else registry.delete("search-current");
    if (current && this.revealCurrent) {
      this.revealCurrent = false;
      const r = current.getBoundingClientRect();
      const box = this.root.getBoundingClientRect();
      if (r.top < box.top + 40 || r.bottom > box.bottom - 40) this.root.scrollTop += r.top - box.top - this.root.clientHeight / 3;
    }
  }

  /** Free a far-away page; it draws again when it comes back. */
  private release(n: number) {
    if (this.busy?.page === n) {
      this.busy.cancel();
      this.busy = null;
    }
    if (!this.states.delete(n)) return;
    if (this.searchRanges.delete(n)) this.paintSearch();
    const div = this.pageElement(n);
    const canvas = div?.querySelector("canvas");
    if (canvas) canvas.width = canvas.height = 0;
    div?.replaceChildren();
  }

  destroy() {
    clearTimeout(this.settleTimer);
    this.nearObs.disconnect();
    this.farObs.disconnect();
    this.busy?.cancel();
  }
}

// ---------- drawing marks ----------

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>) {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

/** One mark as SVG, in page units. */
function drawMark(m: DraftMark, W: number, H: number): SVGGElement {
  const g = el("g", { "data-color": m.color });
  if (m.id !== undefined) g.dataset.id = String(m.id);
  const pts = m.data.points.map(([x, y]) => [x * W, y * H] as [number, number]);
  const stroke = { "stroke-width": STROKE[m.data.size], fill: "none", "stroke-linecap": "round", "stroke-linejoin": "round" };
  const [a, b] = [pts[0], pts[pts.length - 1]];
  switch (m.kind) {
    case "pen":
      g.appendChild(el("path", { d: smoothPath(pts), ...stroke }));
      break;
    case "rect":
      g.appendChild(el("rect", { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), width: Math.abs(b[0] - a[0]), height: Math.abs(b[1] - a[1]), rx: 2, ...stroke }));
      break;
    case "ellipse":
      g.appendChild(el("ellipse", { cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2, rx: Math.abs(b[0] - a[0]) / 2, ry: Math.abs(b[1] - a[1]) / 2, ...stroke }));
      break;
    case "line":
      g.appendChild(el("line", { x1: a[0], y1: a[1], x2: b[0], y2: b[1], ...stroke }));
      break;
    case "arrow": {
      g.appendChild(el("line", { x1: a[0], y1: a[1], x2: b[0], y2: b[1], ...stroke }));
      const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
      const len = Math.min(10 + STROKE[m.data.size] * 3, Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.6);
      const wing = (d: number) => `${b[0] - len * Math.cos(ang + d)},${b[1] - len * Math.sin(ang + d)}`;
      g.appendChild(el("polyline", { points: `${wing(0.45)} ${b[0]},${b[1]} ${wing(-0.45)}`, ...stroke }));
      break;
    }
    case "text": {
      const size = TEXT_SIZE[m.data.size];
      const t = el("text", { x: a[0], y: a[1], "font-size": size, "font-family": HAND_FONT });
      (m.data.text ?? "").split("\n").forEach((line, i) => {
        // The first baseline sits about one size below the top, as in the editor's textarea.
        const span = el("tspan", { x: a[0], dy: i === 0 ? size * 0.92 : size * TEXT_LINE });
        span.textContent = line || "\u00a0";
        t.appendChild(span);
      });
      g.appendChild(t);
      break;
    }
  }
  return g;
}

/** A stroke through its points, smoothed with quadratic curves through the midpoints. */
function smoothPath(p: [number, number][]) {
  if (p.length === 1) return `M${p[0][0]},${p[0][1]}l0.01,0`;
  let d = `M${p[0][0]},${p[0][1]}`;
  for (let i = 1; i < p.length - 1; i++) {
    const mx = (p[i][0] + p[i + 1][0]) / 2;
    const my = (p[i][1] + p[i + 1][1]) / 2;
    d += `Q${p[i][0]},${p[i][1]} ${mx},${my}`;
  }
  const l = p[p.length - 1];
  return d + `L${l[0]},${l[1]}`;
}

/** The line a shape is drawn along, as a polyline in page units (for hit testing). */
function outline(m: Mark, W: number, H: number): [number, number][] {
  const pts = m.data.points.map(([x, y]) => [x * W, y * H] as [number, number]);
  const [a, b] = [pts[0], pts[pts.length - 1]];
  if (m.kind === "rect") return [a, [b[0], a[1]], b, [a[0], b[1]], a];
  if (m.kind === "ellipse") {
    const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2, rx = Math.abs(b[0] - a[0]) / 2, ry = Math.abs(b[1] - a[1]) / 2;
    return Array.from({ length: 49 }, (_, i) => [cx + rx * Math.cos((i / 48) * 2 * Math.PI), cy + ry * Math.sin((i / 48) * 2 * Math.PI)] as [number, number]);
  }
  if (m.kind === "line" || m.kind === "arrow") return [a, b];
  return pts;
}

function segDist(px: number, py: number, a: [number, number], b: [number, number]) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}
