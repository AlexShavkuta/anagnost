// App state (zustand). Components read slices; actions talk to the backend.

import { create } from "zustand";
import { Channel } from "@tauri-apps/api/core";
import { ask, message, open as openDialog } from "@tauri-apps/plugin-dialog";
import { toastManager } from "@/components/ui/toast";
import { api, providerProblem, type ChatMsg, type Doc, type Highlight, type HighlightColor, type InkColor, type InkSize, type Mark, type MarkData, type MarkKind, type ShapeKind, type Note, type OcrStatus, type Section, type Settings, type TextStatus, type UpdateCheck, type UpdateStatus, type Usage, dollars, modelName, tokens, usageTotal } from "./api";
import { extractOutline, extractText, loadPdf, pageImage, pdfTitle, releasePdf, type PDFDocumentProxy } from "./pdf";
import { load, save } from "./persist";
import { perf } from "./perf";

export type View = "map" | "search" | "notes" | "library";

interface Task {
  text: string;
  done?: boolean;
}

/** A tab in the editor. Its document state lives in the store's top-level fields while it is the
 *  active tab, and in a snapshot while it isn't. */
export interface Tab {
  id: number;
  /** The PDF it shows, or null for a new, empty tab. */
  path: string | null;
  title: string;
}

/** The parts of the state that belong to one tab. */
const TAB_KEYS = [
  "pdf", "doc", "sections", "notes", "highlights", "editingHighlight", "marks", "selectedMark", "textDraft", "search", "textStatus",
  "currentPage", "selection", "chat", "streaming", "chatError", "expanded",
] as const;
type TabState = Pick<State, (typeof TAB_KEYS)[number]>;

interface State {
  tabs: Tab[];
  activeTab: number;
  pdf: PDFDocumentProxy | null;
  doc: Doc | null;
  sections: Section[];
  notes: Note[];
  highlights: Highlight[];
  /** The highlight whose note editor is open. */
  editingHighlight: number | null;
  marks: Mark[];
  /** The mark picked with the select tool: outlined, recolored by the bar, deleted by ⌫. */
  selectedMark: number | null;
  /** Handwritten text being typed: a new one (id null) or an existing mark being edited. */
  textDraft: TextDraft | null;
  /** The action bar's tool, and the shape the shape tool draws. Not per tab. */
  tool: Tool;
  shape: ShapeKind;
  inkColor: InkColor;
  inkSize: InkSize;
  /** What the Search view is looking for, so the viewer can mark it; `current` is the match
   *  the reader is on (its page and its index on that page). */
  search: { query: string; current: { page: number; index: number } | null; seq: number };
  recent: Doc[];
  textStatus: TextStatus;
  settings: Settings | null;

  currentPage: number;
  /** Bumped to ask the viewer to scroll; the viewer reports back through setCurrentPage. */
  scrollTo: { page: number; smooth: boolean; seq: number } | null;
  selection: string;

  view: View;
  leftOpen: boolean;
  rightOpen: boolean;
  settingsOpen: boolean;
  settingsFocus: string | null;
  paletteOpen: boolean;
  searchFocusSeq: number;
  chatFocusSeq: number;

  chat: ChatMsg[];
  streaming: string | null;
  chatError: string;

  task: Task | null;
  mapRun: { done: number; total: number; tokens: number | null; cost: number | null; stopping: boolean } | null;
  ocrRun: { done: number; total: number; cancelled: boolean } | null;
  ocrServer: OcrStatus;
  /** `dismissed`: the version whose popup the reader closed this session. */
  update: { check: UpdateCheck | null; checking: boolean; checkError: string; status: UpdateStatus; dismissed: string | null };
  expanded: Set<number>;
}

interface Actions {
  init(): Promise<void>;
  choosePdf(): Promise<void>;
  /** Open a PDF: focus the tab that already shows it, else load it into the empty active tab or
   *  a new one. `quiet`: reopening at launch, so a missing file just falls back to the welcome screen. */
  openPath(path: string, quiet?: boolean): Promise<void>;
  newTab(): void;
  /** Open the active tab's PDF again in a new tab, at the same page. */
  duplicateTab(): void;
  closeTab(id?: number): void;
  activateTab(id: number): void;
  cycleTab(step: number): void;
  refreshMap(): Promise<void>;
  refreshNotes(): Promise<void>;
  refreshHighlights(): Promise<void>;
  addHighlight(page: number, rects: Highlight["rects"], text: string, color: HighlightColor, withNote?: boolean): Promise<void>;
  updateHighlight(id: number, change: { color?: HighlightColor; note?: string }): Promise<void>;
  deleteHighlight(id: number): Promise<void>;
  editHighlight(id: number | null): void;
  refreshMarks(): Promise<void>;
  setTool(tool: Tool): void;
  setInkColor(color: InkColor): void;
  setInkSize(size: InkSize): void;
  addMark(page: number, kind: MarkKind, data: MarkData): Promise<void>;
  /** Change a mark; `record: false` for changes undo shouldn't see (its own undo, for one). */
  updateMark(id: number, change: { color?: InkColor; data?: MarkData }, record?: boolean): Promise<void>;
  deleteMark(id: number): Promise<void>;
  selectMark(id: number | null): void;
  /** Start typing handwritten text: at a point on a page, or into an existing text mark. */
  startText(at: { page: number; point: [number, number] } | { id: number }): void;
  /** Save the text being typed (removing the mark if it's now empty) and close the editor. */
  commitText(text: string): Promise<void>;
  /** Undo the last mark added, changed or deleted in this document. */
  undoMark(): Promise<void>;
  setSearch(query: string, current?: { page: number; index: number } | null): void;
  refreshTextStatus(): Promise<void>;
  refreshRecent(): Promise<void>;
  loadSettings(): Promise<void>;
  goToPage(n: number, smooth?: boolean): void;
  setCurrentPage(n: number): void;
  setSelection(text: string): void;
  showView(v: View, toggle?: boolean): void;
  setLeftOpen(open: boolean): void;
  setRightOpen(open: boolean): void;
  openSettings(focus?: string): void;
  closeSettings(): void;
  setPaletteOpen(open: boolean): void;
  focusChat(): void;
  toggleExpanded(id: number): void;
  collapseAll(): void;
  toggleStudied(id: number): Promise<void>;
  buildMap(): Promise<void>;
  recognize(): Promise<void>;
  stopOcr(): void;
  sendChat(text: string, sectionId?: number): Promise<void>;
  clearChat(): void;
  addNote(text: string, source?: string): Promise<void>;
  deleteNote(id: number): Promise<void>;
  setOcrServer(s: OcrStatus): void;
  /** Ask GitHub for new commits; `quiet` keeps errors out of the UI (the launch check). */
  checkForUpdates(quiet?: boolean, force?: boolean): Promise<void>;
  startUpdate(): Promise<void>;
  dismissUpdate(): void;
  setUpdateStatus(s: UpdateStatus): void;
  setMapProgress(p: { done: number; total: number; current: string; usage: Usage | null; cost: number | null }): void;
  stopMap(): void;
  flash(text: string): void;
}

export function currentSection(sections: Section[], page: number): Section | null {
  let best: Section | null = null;
  for (const s of sections) {
    if (s.start_page <= page && page <= s.end_page && (!best || s.depth > best.depth)) best = s;
  }
  return best;
}

export function ancestors(sections: Section[], s: Section | null): Section[] {
  const out: Section[] = [];
  while (s) {
    out.unshift(s);
    const pid: number | null = s.parent_id;
    s = pid === null ? null : (sections.find((x) => x.id === pid) ?? null);
  }
  return out;
}

export type Tool = "select" | "pen" | ShapeKind | "text";
export interface TextDraft {
  id: number | null;
  page: number;
  point: [number, number];
  text: string;
  color: InkColor;
  size: InkSize;
}

/** Undo history of marks, per document (shared by the tabs that show it). */
type MarkOp = { op: "add"; mark: Mark } | { op: "delete"; mark: Mark } | { op: "update"; id: number; before: { color: InkColor; data: MarkData } };
const markHistory = new Map<string, MarkOp[]>();
function remember(docId: string, op: MarkOp) {
  const list = markHistory.get(docId) ?? [];
  list.push(op);
  if (list.length > 200) list.shift();
  markHistory.set(docId, list);
}
export const canUndoMarks = (docId: string) => (markHistory.get(docId)?.length ?? 0) > 0;
const byPage = (a: Mark, b: Mark) => a.page - b.page || a.id - b.id;

function emptyTab(): TabState {
  return {
    pdf: null, doc: null, sections: [], notes: [], highlights: [], editingHighlight: null, marks: [], selectedMark: null, textDraft: null,
    search: { query: "", current: null, seq: ++searchSeq }, textStatus: { missing: [], recognized: [] },
    currentPage: 1, selection: "", chat: [], streaming: null, chatError: "", expanded: new Set(),
  };
}

/** Snapshots of the tabs that aren't active. */
const snapshots = new Map<number, TabState>();
let tabSeq = 1;
let searchSeq = 0;
let persistTimer: number | undefined;

function titleFromPath(path: string) {
  return path.split("/").pop()!.replace(/\.pdf$/i, "");
}

let flashTimer: number | undefined;
let lastUpdateCheck = 0;
let viewTimer: number | undefined;
let scrollSeq = 0;

export const useApp = create<State & Actions>()((set, get) => {
  /** Read one tab's state, active or not. */
  const tabState = (id: number): TabState => {
    if (id === get().activeTab) {
      const st = get();
      return Object.fromEntries(TAB_KEYS.map((k) => [k, st[k]])) as TabState;
    }
    return snapshots.get(id) ?? emptyTab();
  };
  /** Update one tab's state, active or not (e.g. a reply streaming into a background tab). */
  const patchTab = (id: number, change: Partial<TabState>) => {
    if (!get().tabs.some((t) => t.id === id)) return;
    if (id === get().activeTab) set(change);
    else snapshots.set(id, { ...tabState(id), ...change });
  };
  /** Remember the open tabs (paths and pages) for the next launch. */
  const persistTabs = () => {
    clearTimeout(persistTimer);
    persistTimer = window.setTimeout(() => {
      const { tabs, activeTab } = get();
      const list = tabs.filter((t) => t.path).map((t) => ({ path: t.path!, page: tabState(t.id).currentPage }));
      const active = tabs.filter((t) => t.path).findIndex((t) => t.id === activeTab);
      save("tabs", { list, active });
    }, 300);
  };
  /** Load `path` into tab `id` (the active tab when it starts). */
  const loadInto = async (id: number, path: string, quiet: boolean, page?: number) => {
    try {
      if (id === get().activeTab) set({ task: { text: "Opening…" } });
      const opened = await api.openDocument(path);
      // Another tab already showing this PDF lends its parsed copy.
      const shared = get().tabs.map((t) => (t.id !== id && t.path === path ? tabState(t.id).pdf : null)).find(Boolean) ?? null;
      const pdf = shared ?? (await loadPdf(await api.readFile(path)));
      let doc = opened.document;
      if (!doc) {
        const title = await pdfTitle(pdf, path);
        const pages = await extractText(pdf, (i) => id === get().activeTab && set({ task: { text: `Reading text ${i}/${pdf.numPages}` } }));
        if (id === get().activeTab) set({ task: { text: "Reading bookmarks…" } });
        const outline = await extractOutline(pdf);
        doc = await api.ingestDocument({ id: opened.id, path, title, pages, outline });
      }
      if (!get().tabs.some((t) => t.id === id)) return; // closed while loading
      const start = Math.min(Math.max(1, page ?? (doc.last_page || 1)), pdf.numPages);
      set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, path, title: doc!.title } : t)) }));
      patchTab(id, { ...emptyTab(), pdf, doc, currentPage: start, chat: tabState(id).chat });
      if (id === get().activeTab) {
        get().goToPage(start, false);
        await Promise.all([get().refreshMap(), get().refreshNotes(), get().refreshHighlights(), get().refreshMarks(), get().refreshTextStatus()]);
        set({ task: null });
        reportView();
      }
      get().refreshRecent();
      persistTabs();
    } catch (e) {
      if (id === get().activeTab) set({ task: null });
      if (quiet) {
        // Reopening at launch: the file was moved or deleted. The tab becomes a new, empty one.
        set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, path: null, title: "New tab" } : t)) }));
        persistTabs();
        return;
      }
      await message(`Could not open the PDF.\n\n${e}`, { title: "Anagnost", kind: "error" });
      // A tab opened only for this PDF goes away again.
      if (!tabState(id).doc) get().closeTab(id);
    }
  };

  return {
  tabs: [{ id: 1, path: null, title: "New tab" }],
  activeTab: 1,
  pdf: null,
  doc: null,
  sections: [],
  notes: [],
  recent: [],
  textStatus: { missing: [], recognized: [] },
  settings: null,
  currentPage: 1,
  scrollTo: null,
  selection: "",
  view: load<View>("view", "map"),
  leftOpen: load("leftOpen", true),
  rightOpen: load("rightOpen", true),
  settingsOpen: false,
  settingsFocus: null,
  paletteOpen: false,
  searchFocusSeq: 0,
  highlights: [],
  editingHighlight: null,
  marks: [],
  selectedMark: null,
  textDraft: null,
  tool: "select",
  shape: load("shape", "rect" as ShapeKind),
  inkColor: load("inkColor", "red" as InkColor),
  inkSize: load("inkSize", "m" as InkSize),
  search: { query: "", current: null, seq: 0 },
  chatFocusSeq: 0,
  chat: [],
  streaming: null,
  chatError: "",
  task: null,
  mapRun: null,
  ocrRun: null,
  ocrServer: { state: "stopped" },
  update: { check: null, checking: false, checkError: "", status: { state: "idle" }, dismissed: null },
  expanded: new Set(),

  async init() {
    perf.start();
    await Promise.all([get().loadSettings(), get().refreshRecent()]);
    // Reopen the tabs that were open when the app last quit, each at its page. Only the active one
    // loads now; the others load when you switch to them.
    const saved = load<{ list: { path: string; page: number }[]; active: number } | null>("tabs", null);
    const last = load<string | null>("lastPath", null);
    const list = saved?.list ?? (last ? [{ path: last, page: 0 }] : []);
    if (!list.length || get().doc) return;
    const tabs: Tab[] = list.map((t) => ({ id: tabSeq++, path: t.path, title: titleFromPath(t.path) }));
    list.forEach((t, i) => snapshots.set(tabs[i].id, { ...emptyTab(), currentPage: t.page || 1 }));
    const active = tabs[Math.min(Math.max(0, saved?.active ?? 0), tabs.length - 1)];
    snapshots.delete(active.id);
    set({ tabs, activeTab: active.id, ...emptyTab() });
    await loadInto(active.id, active.path!, true, list[tabs.indexOf(active)].page || undefined);
  },

  async choosePdf() {
    const path = await openDialog({ multiple: false, filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (typeof path === "string") await get().openPath(path);
  },

  async openPath(path, quiet = false) {
    const { tabs, doc } = get();
    const open = tabs.find((t) => t.path === path);
    if (open) return get().activateTab(open.id);
    if (doc) get().newTab();
    const id = get().activeTab;
    set((st) => ({ tabs: st.tabs.map((t) => (t.id === id ? { ...t, path, title: titleFromPath(path) } : t)) }));
    await loadInto(id, path, quiet);
  },

  newTab() {
    const id = ++tabSeq;
    snapshots.set(id, emptyTab());
    set((st) => ({ tabs: [...st.tabs, { id, path: null, title: "New tab" }] }));
    get().activateTab(id);
  },

  duplicateTab() {
    const { doc, pdf, currentPage, activeTab } = get();
    if (!doc || !pdf) return;
    const tab = get().tabs.find((t) => t.id === activeTab)!;
    const id = ++tabSeq;
    const st = tabState(activeTab);
    // Same PDF and map, its own reading position and tutor conversation.
    snapshots.set(id, { ...emptyTab(), pdf, doc, sections: st.sections, notes: st.notes, highlights: st.highlights, marks: st.marks, textStatus: st.textStatus, currentPage });
    set((s2) => {
      const i = s2.tabs.findIndex((t) => t.id === activeTab);
      const tabs = [...s2.tabs];
      tabs.splice(i + 1, 0, { id, path: tab.path, title: tab.title });
      return { tabs };
    });
    get().activateTab(id);
  },

  closeTab(id = get().activeTab) {
    const { tabs, activeTab } = get();
    const i = tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const closing = tabState(id);
    const rest = tabs.filter((t) => t.id !== id);
    if (!rest.length) {
      // The last tab: leave one new, empty tab.
      const fresh = ++tabSeq;
      set({ tabs: [{ id: fresh, path: null, title: "New tab" }], activeTab: fresh, ...emptyTab() });
    } else if (id === activeTab) {
      const next = rest[Math.min(i, rest.length - 1)];
      get().activateTab(next.id);
      set({ tabs: rest });
    } else {
      set({ tabs: rest });
    }
    snapshots.delete(id);
    // Free the parsed PDF unless another tab still shows it.
    if (closing.pdf && !get().tabs.some((t) => tabState(t.id).pdf === closing.pdf)) releasePdf(closing.pdf);
    reportView();
    persistTabs();
  },

  activateTab(id) {
    const { activeTab, tabs } = get();
    if (id === activeTab || !tabs.some((t) => t.id === id)) return;
    snapshots.set(activeTab, tabState(activeTab));
    const next = snapshots.get(id) ?? emptyTab();
    snapshots.delete(id);
    set({ ...next, activeTab: id, search: { ...next.search, seq: ++searchSeq }, scrollTo: null, task: get().task && get().mapRun ? get().task : null });
    const tab = tabs.find((t) => t.id === id)!;
    if (tab.path && !next.doc) {
      // Restored at launch and not loaded yet.
      void loadInto(id, tab.path, true, next.currentPage);
      return;
    }
    if (next.doc) {
      get().goToPage(next.currentPage, false);
      // The map, notes and highlights may have changed from another tab or the agent.
      void Promise.all([get().refreshMap(), get().refreshNotes(), get().refreshHighlights(), get().refreshMarks(), get().refreshTextStatus()]);
    }
    reportView();
    persistTabs();
  },

  cycleTab(step) {
    const { tabs, activeTab } = get();
    if (tabs.length < 2) return;
    const i = tabs.findIndex((t) => t.id === activeTab);
    get().activateTab(tabs[(i + step + tabs.length) % tabs.length].id);
  },

  async refreshMap() {
    const doc = get().doc;
    if (!doc) return;
    const [d, sections] = await Promise.all([api.getDocument(doc.id), api.getSections(doc.id)]);
    if (get().doc?.id !== doc.id) return;
    const expanded = new Set(get().expanded);
    for (const s of ancestors(sections, currentSection(sections, get().currentPage)).slice(0, -1)) expanded.add(s.id);
    set({ doc: d ?? doc, sections, expanded });
  },

  async refreshHighlights() {
    const doc = get().doc;
    if (!doc) return set({ highlights: [] });
    const list = await api.listHighlights(doc.id);
    if (get().doc?.id === doc.id) set({ highlights: list });
  },
  async addHighlight(page, rects, text, color, withNote = false) {
    const doc = get().doc;
    if (!doc || rects.length === 0) return;
    const h = await api.addHighlight({ docId: doc.id, page, rects, text, color, note: "" });
    set((s) => ({ highlights: [...s.highlights, h].sort((a, b) => a.page - b.page || a.id - b.id), editingHighlight: withNote ? h.id : null }));
  },
  async updateHighlight(id, change) {
    const doc = get().doc;
    if (!doc) return;
    set((s) => ({ highlights: s.highlights.map((h) => (h.id === id ? { ...h, ...change } : h)) }));
    await api.updateHighlight(doc.id, id, change);
  },
  async deleteHighlight(id) {
    const doc = get().doc;
    if (!doc) return;
    set((s) => ({ highlights: s.highlights.filter((h) => h.id !== id), editingHighlight: s.editingHighlight === id ? null : s.editingHighlight }));
    await api.deleteHighlight(doc.id, id);
  },
  editHighlight(id) {
    set({ editingHighlight: id });
  },

  async refreshMarks() {
    const doc = get().doc;
    if (!doc) return set({ marks: [] });
    const list = await api.listMarks(doc.id);
    if (get().doc?.id === doc.id) set((s) => ({ marks: list, selectedMark: list.some((m) => m.id === s.selectedMark) ? s.selectedMark : null }));
  },
  setTool(tool) {
    const shape = tool !== "select" && tool !== "pen" && tool !== "text" ? tool : get().shape;
    if (shape !== get().shape) save("shape", shape);
    set({ tool, shape, selectedMark: tool === "select" ? get().selectedMark : null, editingHighlight: null });
  },
  setInkColor(color) {
    save("inkColor", color);
    set({ inkColor: color });
    const { selectedMark, textDraft } = get();
    if (textDraft) set({ textDraft: { ...textDraft, color } });
    else if (selectedMark !== null) void get().updateMark(selectedMark, { color });
  },
  setInkSize(size) {
    save("inkSize", size);
    set({ inkSize: size });
    const { selectedMark, textDraft, marks } = get();
    const m = marks.find((x) => x.id === selectedMark);
    if (textDraft) set({ textDraft: { ...textDraft, size } });
    else if (m) void get().updateMark(m.id, { data: { ...m.data, size } });
  },
  async addMark(page, kind, data) {
    const doc = get().doc;
    if (!doc) return;
    const m = await api.addMark({ docId: doc.id, page, kind, color: get().inkColor, data });
    remember(doc.id, { op: "add", mark: m });
    if (get().doc?.id === doc.id) set((s) => ({ marks: [...s.marks, m].sort(byPage) }));
  },
  async updateMark(id, change, record = true) {
    const doc = get().doc;
    const m = get().marks.find((x) => x.id === id);
    if (!doc || !m) return;
    if (record) remember(doc.id, { op: "update", id, before: { color: m.color, data: m.data } });
    set((s) => ({ marks: s.marks.map((x) => (x.id === id ? { ...x, ...change } : x)) }));
    await api.updateMark(doc.id, id, change);
  },
  async deleteMark(id) {
    const doc = get().doc;
    const m = get().marks.find((x) => x.id === id);
    if (!doc || !m) return;
    remember(doc.id, { op: "delete", mark: m });
    set((s) => ({ marks: s.marks.filter((x) => x.id !== id), selectedMark: s.selectedMark === id ? null : s.selectedMark }));
    await api.deleteMark(doc.id, id);
  },
  selectMark(id) {
    const m = get().marks.find((x) => x.id === id);
    // Picking a mark shows its style in the bar, so the bar always describes what it would change.
    set(m ? { selectedMark: id, inkColor: m.color, inkSize: m.data.size, editingHighlight: null } : { selectedMark: null });
  },
  startText(at) {
    const { inkColor, inkSize, marks } = get();
    if ("id" in at) {
      const m = marks.find((x) => x.id === at.id);
      if (!m || m.kind !== "text") return;
      set({ textDraft: { id: m.id, page: m.page, point: m.data.points[0], text: m.data.text ?? "", color: m.color, size: m.data.size }, selectedMark: null });
    } else set({ textDraft: { id: null, page: at.page, point: at.point, text: "", color: inkColor, size: inkSize }, selectedMark: null });
  },
  async commitText(text) {
    const d = get().textDraft;
    if (!d) return;
    set({ textDraft: null });
    const value = text.replace(/\s+$/, "");
    const data: MarkData = { points: [d.point], size: d.size, text: value };
    if (d.id === null) {
      if (value.trim()) {
        const doc = get().doc;
        if (!doc) return;
        const m = await api.addMark({ docId: doc.id, page: d.page, kind: "text", color: d.color, data });
        remember(doc.id, { op: "add", mark: m });
        if (get().doc?.id === doc.id) set((s) => ({ marks: [...s.marks, m].sort(byPage) }));
      }
      return;
    }
    const m = get().marks.find((x) => x.id === d.id);
    if (!m) return;
    if (!value.trim()) return get().deleteMark(m.id);
    if (value !== m.data.text || d.color !== m.color || d.size !== m.data.size) await get().updateMark(m.id, { color: d.color, data });
  },
  async undoMark() {
    const doc = get().doc;
    const op = doc && markHistory.get(doc.id)?.pop();
    if (!doc || !op) return;
    if (op.op === "add") {
      set((s) => ({ marks: s.marks.filter((x) => x.id !== op.mark.id), selectedMark: s.selectedMark === op.mark.id ? null : s.selectedMark }));
      await api.deleteMark(doc.id, op.mark.id);
    } else if (op.op === "delete") {
      const { page, kind, color, data } = op.mark;
      const m = await api.addMark({ docId: doc.id, page, kind, color, data });
      // Later entries that point at the old id now mean the restored mark.
      for (const e of markHistory.get(doc.id) ?? []) {
        if (e.op === "update" && e.id === op.mark.id) e.id = m.id;
        else if (e.op === "add" && e.mark.id === op.mark.id) e.mark = m;
      }
      if (get().doc?.id === doc.id) set((s) => ({ marks: [...s.marks, m].sort(byPage) }));
    } else await get().updateMark(op.id, op.before, false);
  },
  setSearch(query, current = null) {
    set({ search: { query, current, seq: ++searchSeq } });
  },
  async refreshNotes() {
    const doc = get().doc;
    if (doc) set({ notes: await api.listNotes(doc.id) });
  },

  async refreshTextStatus() {
    const doc = get().doc;
    if (doc) set({ textStatus: await api.textStatus(doc.id) });
  },

  async refreshRecent() {
    set({ recent: await api.recentDocuments() });
  },

  async loadSettings() {
    set({ settings: await api.getSettings() });
  },

  goToPage(n, smooth = false) {
    perf.mark(`go ${n}`);
    const pdf = get().pdf;
    if (!pdf) return;
    const page = Math.min(pdf.numPages, Math.max(1, Math.round(n)));
    set({ scrollTo: { page, smooth, seq: ++scrollSeq } });
    get().setCurrentPage(page);
  },

  setCurrentPage(n) {
    const { currentPage, sections, expanded } = get();
    if (n === currentPage) return;
    const before = currentSection(sections, currentPage)?.id;
    const now = currentSection(sections, n);
    let next = expanded;
    if (now && now.id !== before) {
      // Follow the reader in the tree, like VS Code's outline.
      const chain = ancestors(sections, now).slice(0, -1);
      if (chain.some((s) => !expanded.has(s.id))) {
        next = new Set(expanded);
        chain.forEach((s) => next.add(s.id));
      }
    }
    set({ currentPage: n, expanded: next });
    reportView();
    persistTabs();
  },

  setSelection(text) {
    if (text === get().selection) return;
    set({ selection: text });
    reportView();
  },

  showView(v, toggle = false) {
    const { leftOpen, view } = get();
    if (toggle && leftOpen && view === v) {
      get().setLeftOpen(false);
      return;
    }
    set({ view: v, leftOpen: true });
    save("view", v);
    save("leftOpen", true);
    if (v === "search") set((s) => ({ searchFocusSeq: s.searchFocusSeq + 1 }));
    if (v === "library") get().refreshRecent();
  },

  setLeftOpen(open) {
    set({ leftOpen: open });
    save("leftOpen", open);
  },
  setRightOpen(open) {
    set({ rightOpen: open });
    save("rightOpen", open);
  },

  openSettings(focus) {
    get().loadSettings();
    set({ settingsOpen: true, settingsFocus: focus ?? null });
  },
  closeSettings() {
    set({ settingsOpen: false, settingsFocus: null });
  },
  setPaletteOpen(open) {
    set({ paletteOpen: open });
  },
  focusChat() {
    get().setRightOpen(true);
    set((s) => ({ chatFocusSeq: s.chatFocusSeq + 1 }));
  },

  toggleExpanded(id) {
    const expanded = new Set(get().expanded);
    expanded.has(id) ? expanded.delete(id) : expanded.add(id);
    set({ expanded });
  },
  collapseAll() {
    set({ expanded: new Set() });
  },

  async toggleStudied(id) {
    const { doc, sections } = get();
    const s = sections.find((x) => x.id === id);
    if (!doc || !s) return;
    await api.setStudied(doc.id, id, !s.studied);
    await get().refreshMap();
  },

  async buildMap() {
    const { doc, sections, settings, textStatus, mapRun } = get();
    if (!doc || mapRun) return;
    const problem = providerProblem(settings);
    if (problem) return get().openSettings(problem.focus);
    if (textStatus.missing.length) {
      const go = await ask(
        `${textStatus.missing.length} pages have no text yet, so the map can't cover them. Build it anyway, or recognize their text first?`,
        { title: "Build map", kind: "warning", okLabel: "Build anyway", cancelLabel: "Cancel" },
      );
      if (!go) return;
    }
    const mapped = sections.filter((s) => s.summary).length;
    const redo = mapped === sections.length && mapped > 0;
    // Say what it will cost before spending anything.
    let est;
    try {
      est = await api.mapEstimate(doc.id, redo);
    } catch (e) {
      await message(String(e), { title: "Build map", kind: "error" });
      return;
    }
    const what = `${redo ? "Rebuild" : mapped ? "Finish" : "Build"} the map: ${est.sections} ${est.sections === 1 ? "section" : "sections"}.`;
    const cost = est.model
      ? `With ${modelName(est.model)}: about ${tokens(est.input_tokens)} input and ${tokens(est.output_tokens)} output tokens, roughly ${est.cost !== null ? dollars(est.cost) : "an unknown cost"} on your Anthropic account. You can change the model in Settings.`
      : "It runs on your Cursor plan with Cursor's model. Cursor doesn't report token use.";
    const go = await ask(`${what}\n\n${cost}\n\nYou can stop at any time; finished sections are kept.`, {
      title: "Build map",
      kind: "info",
      okLabel: redo ? "Rebuild" : "Build",
      cancelLabel: "Cancel",
    });
    if (!go) return;
    set({ mapRun: { done: 0, total: est.sections + 1, tokens: null, cost: null, stopping: false }, task: { text: "Building map…" } });
    try {
      const out = await api.buildMap(doc.id, redo);
      const spent = out.usage ? ` · ${tokens(usageTotal(out.usage))} tokens${out.cost !== null ? `, ${dollars(out.cost)}` : ""}` : "";
      get().flash(out.stopped ? `Map stopped after ${out.sections} sections${spent}` : `Map built${spent}`);
    } catch (e) {
      set({ task: null });
      await message(String(e), { title: "Build map", kind: "error" });
    } finally {
      set({ mapRun: null });
      get().refreshMap();
    }
  },
  setMapProgress({ done, total, current, usage, cost }) {
    const run = get().mapRun;
    set({
      mapRun: { done, total, tokens: usage ? usageTotal(usage) : null, cost, stopping: run?.stopping ?? false },
      task: { text: run?.stopping ? "Stopping the map…" : `Mapping ${done}/${total} · ${current}` },
    });
  },
  stopMap() {
    const run = get().mapRun;
    if (!run || run.stopping) return;
    set({ mapRun: { ...run, stopping: true }, task: { text: "Stopping the map…" } });
    api.stopMap();
  },

  async recognize() {
    const { doc, pdf, ocrRun, textStatus } = get();
    if (!doc || !pdf || ocrRun || textStatus.missing.length === 0) return;
    const pages = [...textStatus.missing];
    const run = { done: 0, total: pages.length, cancelled: false };
    set({ ocrRun: run });
    let failure = "";
    for (const p of pages) {
      if (run.cancelled) break;
      try {
        await api.ocrPage(doc.id, p, await pageImage(pdf, p));
        run.done++;
        const ts = get().textStatus;
        set({ ocrRun: { ...run } });
        // Only the active tab's document shows live progress; others refresh when shown.
        if (get().doc?.id === doc.id) set({ textStatus: { missing: ts.missing.filter((x) => x !== p), recognized: [...ts.recognized, p] } });
      } catch (e) {
        failure = String(e);
        break;
      }
    }
    set({ ocrRun: null });
    await api.ocrFinish(doc.id);
    if (get().doc?.id === doc.id) await Promise.all([get().refreshTextStatus(), get().refreshMap()]);
    if (failure) await message(failure, { title: "Text recognition stopped", kind: "error" });
    else if (!run.cancelled) get().flash(`Recognized text on ${run.done} ${run.done === 1 ? "page" : "pages"}`);
  },

  stopOcr() {
    const run = get().ocrRun;
    if (run) {
      run.cancelled = true;
      set({ ocrRun: { ...run } });
    }
  },

  async checkForUpdates(quiet = false, force = true) {
    const up = () => get().update;
    if (up().checking) return;
    // Opening Settings doesn't need to ask GitHub again within a few minutes.
    if (!force && up().check && Date.now() - lastUpdateCheck < 10 * 60 * 1000) return;
    lastUpdateCheck = Date.now();
    set({ update: { ...up(), checking: true, checkError: "" } });
    try {
      const [check, status] = await Promise.all([api.checkUpdate(), api.updateStatus()]);
      set({ update: { ...up(), check, status: status ?? { state: "idle" }, checking: false } });
    } catch (e) {
      set({ update: { ...up(), checking: false, checkError: quiet ? "" : String(e) } });
    }
  },
  dismissUpdate() {
    const v = get().update.check?.latest?.version ?? null;
    set({ update: { ...get().update, dismissed: v } });
  },
  async startUpdate() {
    try {
      await api.startUpdate();
    } catch (e) {
      set({ update: { ...get().update, status: { state: "error", message: String(e) } } });
    }
  },
  setUpdateStatus(status) {
    set({ update: { ...get().update, status } });
  },
  setOcrServer(s) {
    set({ ocrServer: s });
  },

  async sendChat(text, sectionId) {
    const { doc, streaming, settings, currentPage, sections, activeTab: tab } = get();
    if (!doc || streaming !== null || !text.trim()) return;
    const problem = providerProblem(settings);
    if (problem) return get().openSettings(problem.focus);
    // The conversation belongs to this tab, even if you switch away while it answers.
    const chat = [...get().chat, { role: "user" as const, content: text.trim() }];
    set({ chat, chatError: "", streaming: "", rightOpen: true });
    const onDelta = new Channel<string>();
    let reply = "";
    let frame = 0;
    onDelta.onmessage = (t) => {
      reply += t;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => patchTab(tab, { streaming: reply }));
    };
    try {
      const full = await api.ask({
        docId: doc.id,
        sectionId: sectionId ?? currentSection(sections, currentPage)?.id ?? null,
        page: currentPage,
        messages: chat,
        onDelta,
      });
      cancelAnimationFrame(frame);
      patchTab(tab, { chat: [...chat, { role: "assistant", content: full || reply }], streaming: null });
    } catch (e) {
      cancelAnimationFrame(frame);
      // Drop the unanswered question so the next request's history stays valid.
      patchTab(tab, { chat: chat.slice(0, -1), streaming: null, chatError: String(e) });
      throw e;
    }
  },

  clearChat() {
    if (get().streaming === null) set({ chat: [], chatError: "" });
  },

  async addNote(text, source = "user") {
    const { doc, currentPage } = get();
    if (!doc || !text.trim()) return;
    await api.addNote(doc.id, currentPage, text.trim(), source);
    await get().refreshNotes();
  },

  async deleteNote(id) {
    const doc = get().doc;
    if (!doc) return;
    await api.deleteNote(doc.id, id);
    await get().refreshNotes();
  },

  flash(text) {
    set({ task: { text, done: true } });
    toastManager.add({ title: text, type: "success", timeout: 4000 });
    clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => {
      if (get().task?.done) set({ task: null });
    }, 4000);
  },
};
});

/** Tell the backend what the user is looking at, so Claude Code's tools can see it. */
function reportView() {
  clearTimeout(viewTimer);
  viewTimer = window.setTimeout(() => {
    const { doc, currentPage, selection } = useApp.getState();
    api.setView(doc?.id ?? null, currentPage, selection || null).catch(console.error);
  }, 250);
}
