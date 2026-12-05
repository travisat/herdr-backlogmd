// Backlog.md board inside Herdr: the `backlog board` TUI as a native panel.
// Kanban and list views of a project's tasks, search and type/priority/milestone/label filters,
// task details with checklists and comments, editing and creating tasks, moving tasks between
// columns and within one (drag, or the keyboard's move mode), archiving, copying IDs, hiding empty
// columns, a milestone-grouped board, and (pages.js) the drafts, docs, decisions and statistics pages. Every change goes through the `backlog` CLI, so files
// stay exactly as Backlog.md writes them; the board reloads when the backlog folder changes.
//
// Props: { folder?: string, machine?: string }. Without a folder it uses the folder of the space it
// opened in (its tab's first terminal), found when the copy starts.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, TextView, Popup, ScrollHandle } from "gpui-base";
import { run, spaces, panes, focused, theme, props, notify, watchFolder, pickFolder, checking, nextCommand, home, shared, setShared, closeOverlay, window as hostWindow } from "herdr";
import * as M from "./model.js";
import { backlog, findProject } from "./cli.js";
import { PageMethods, VIEWS, TASK_VIEWS } from "./pages.js";
import { S, mono, stop, icon, priorityColor, statusColor, pill, button, kbd, choices, sectionTitle, field, inputBox } from "./ui.js";

const REMOTE_POLL = 5000, LOCAL_POLL = 30000;
// $1 project root, $2 task file, $3 the project's editor command. `set -f` and the unquoted $3
// split it on spaces with no globbing, and expansion results are never parsed as shell syntax.
// $2 must be an absolute path, so an editor can't read it as an option ("-c ...") or a command ("+:!...").
const EDITOR_SCRIPT = 'case "$2" in /*) ;; *) exit 1 ;; esac; cd "$1" || exit 1; set -f; e=${VISUAL:-$EDITOR}; if [ -n "$e" ]; then exec $e "$2"; elif [ -n "$3" ]; then exec $3 "$2"; else exec vi "$2"; fi';
const VIEW_KEY = "backlog.view.v1";
const SCROLLS = 32;
// Drawing every card of a big project (hundreds of Done tasks) runs past Herdr's render deadline
// ("interrupted"), so columns and list sections draw this many and offer the rest on request.
const CARD_LIMIT = 40, LIST_LIMIT = 80, MORE_STEP = 100;

const HELP = [
  ["Tab  1-6", "Switch view: Board, List, Drafts, Docs, Decisions, Statistics"],
  ["N", "Create a task"],
  ["/", "Search tasks"],
  ["T  P  I  U  F", "Filter by type, priority, milestone, assignee, labels"],
  ["G", "Columns by status / by milestone"],
  ["← →  H L", "Navigate columns"],
  ["↑ ↓  K J", "Navigate tasks"],
  ["Enter", "View task details"],
  ["E", "Edit task"],
  ["M", "Move tasks (arrows, then Enter); drag cards too"],
  ["Shift+M  Space", "Mark more tasks to move together"],
  ["A", "Archive task (or draft, doc, decision)"],
  ["Shift+P", "Promote a draft to a task"],
  ["Y", "Yank (copy) task ID"],
  ["O", "Open the task file in an editor pane"],
  ["Shift+H", "Hide / show empty columns"],
  ["C", "Collapse / expand the list section (click a heading too)"],
  ["R", "Reload"],
  ["?", "Show this help"],
  ["Esc  Q", "Close / cancel"],
];

function readView() {
  try { return JSON.parse(localStorage.getItem(VIEW_KEY) ?? "{}") ?? {}; } catch { return {}; }
}
function saveView(v) {
  try { localStorage.setItem(VIEW_KEY, JSON.stringify(v)); } catch { /* per-viewer convenience only */ }
}

// Where a board without a folder prop looks: the tab it opened in, then its space.
function startingFolder() {
  const p = props() ?? {};
  // Saved props win, even an empty folder (a remote space's home): working it out from focus again
  // on every reload is what let boards jump projects.
  if (p.folder != null || p.machine) return { folder: p.folder ?? "", on: p.machine ?? null };
  const f = focused();
  const space = spaces().find((s) => s.id === f?.space) ?? spaces().find((s) => s.active);
  const tabIds = new Set(space?.tabs.map((t) => t.id) ?? []);
  const all = panes().filter((x) => x.terminal && x.cwd);
  const cwd = all.find((x) => x.tab === f?.tab)?.cwd ?? all.find((x) => tabIds.has(x.tab))?.cwd ?? space?.folder;
  return { folder: cwd || (space?.machine ? "" : home()), on: space?.machine ?? null };
}

const PREV_TAB = "backlog.prevTab.v1"; // { [spaceId]: tabId } the tab to go back to

// `mod.open:backlog` (ctrl-shift-j): a 1x1 overlay that toggles the shown space's board. Away
// from it, it remembers the tab and shows the space's Backlog tab (making one if there is none);
// on the board's tab, it goes back to the remembered tab.
function toggleBoard() {
  const f = focused();
  const space = spaces().find((s) => s.id === f?.space) ?? spaces().find((s) => s.active);
  if (!space) return run("tab.new", { mod: "backlog", name: "Backlog", props: { folder: f?.cwd || home() } });
  const tabIds = new Set(space.tabs.map((t) => t.id));
  const boards = panes().filter((p) => p.mod === "backlog" && tabIds.has(p.tab));
  const cur = space.tabs.find((t) => t.active) ?? space.tabs.find((t) => t.id === f?.tab);
  const prev = { ...(shared(PREV_TAB) ?? {}) };
  if (cur && boards.some((b) => b.tab === cur.id)) {
    const back = prev[space.id];
    if (back && back !== cur.id && tabIds.has(back)) run("tab.select", { id: back });
    return;
  }
  if (cur) { prev[space.id] = cur.id; setShared(PREV_TAB, prev); }
  // Prefer a tab that is only the board, then any board.
  const board = boards.find((b) => space.tabs.find((t) => t.id === b.tab)?.panes === 1) ?? boards[0];
  if (board) {
    run("tab.select", { id: board.tab });
    run("pane.focus", { pane: board.pane });
  } else run("tab.new", { space: space.id, mod: "backlog", name: "Backlog", props: spaceFolder(space, f) });
}

// Where a new board in `space` should look, decided now and kept in its props: a board without a
// folder prop works it out each time its copy starts (every reload), from whatever is focused then.
function spaceFolder(space, f) {
  const tabIds = new Set(space.tabs.map((t) => t.id));
  const active = space.tabs.find((t) => t.active)?.id;
  const terms = panes().filter((p) => p.terminal && p.cwd && tabIds.has(p.tab));
  const cwd = terms.find((p) => p.terminal === f?.terminal)?.cwd
    ?? terms.find((p) => p.tab === active)?.cwd ?? terms[0]?.cwd ?? space.folder;
  return { folder: cwd || (space.machine ? "" : home()), ...(space.machine ? { machine: space.machine } : {}) };
}

export default class BacklogBoard extends View {
  init(_props, cx) {
    const overlay = props()?.overlay;
    if (overlay) {
      this.launcher = true;
      if (!checking()) cx.spawn(async () => { try { toggleBoard(); } finally { closeOverlay(overlay); } });
      return;
    }
    this.handle = cx.focus_handle();
    const start = startingFolder();
    this.folder = start.folder; this.on = start.on;
    this.project = undefined; // undefined: looking; null: none here; { root, dir }
    this.missing = false; this.error = null;
    this.cfg = M.boardConfig(null); this.milestones = []; this.tasks = []; this.loadedAt = 0;
    const v = readView();
    this.view = VIEWS.some(([k]) => k === v.view) ? v.view : "kanban";
    this.pages = {}; this.pageSel = {}; this.pageSeq = {}; // drafts, docs, decisions
    this.group = v.group === "milestone" ? "milestone" : "status";
    this.hideEmpty = v.hideEmpty ?? null; // null: the project's hideEmptyColumns
    this.collapsed = new Set(Array.isArray(v.collapsed) ? v.collapsed : []); // `${group}:${column key}` in the list
    this.f = { query: "", type: null, priority: null, milestone: null, assignee: null, labels: [] };
    this.searchIds = null; this.searchSeq = 0;
    this.sel = null; this.marked = new Set();
    this.menu = null;      // { kind, hi }
    this.panel = null;     // { kind: "view" | "edit" | "create", id?, task?, loading? }
    this.move = null;      // keyboard move: { ids, col, index }
    this.press = null; this.drag = null; // mouse drag: { ids, col, index }
    this.help = false; this.confirm = null; this.busy = 0; this.size = { width: 1000, height: 700 };
    this.typing = null;
    this.limits = {}; // `${view}:${column key}` -> how many to draw
    this.colScroll = Array.from({ length: SCROLLS }, () => ScrollHandle.new());
    this.listScroll = ScrollHandle.new(); this.panelScroll = ScrollHandle.new();
    this.sectionScroll = Array.from({ length: SCROLLS }, () => ScrollHandle.new());
    this.pageScroll = ScrollHandle.new(); this.readerScroll = ScrollHandle.new();

    this.search = InputState.new({ placeholder: "Search" });
    this.track(this.search, "search");
    this.search.on("change", (_e, cx) => { this.f.query = this.search.value(); this.searchIds = null; this.fullSearch(cx); cx.notify(); });
    this.search.on("submit", (_e, cx) => { this.focusBoard(); cx.notify(); });
    this.acInput = InputState.new({ placeholder: "Add acceptance criterion" });
    this.track(this.acInput, "ac");
    this.acInput.on("submit", (_e, cx) => this.addItem(cx, "ac"));
    this.dodInput = InputState.new({ placeholder: "Add Definition of Done item" });
    this.track(this.dodInput, "dod");
    this.dodInput.on("submit", (_e, cx) => this.addItem(cx, "dod"));
    this.commentInput = InputState.new({ placeholder: "Add a comment" });
    this.track(this.commentInput, "comment");
    this.commentInput.on("submit", (_e, cx) => this.addComment(cx));
    this.form = null; // edit/create field states

    if (checking()) { this.project = null; return; }
    cx.spawn(async (cx) => { await this.locate(cx); });
    // keys.json can drive a shown board: "backlog.new", "backlog.search", "backlog.view", ...
    cx.spawn(async (cx) => { for (;;) { const c = await nextCommand(); this.command(cx, c); cx.notify(); } });
    cx.timer.every(REMOTE_POLL, (cx) => {
      if (!this.project || hostWindow()?.visible === false) return;
      if (this.on || Date.now() - this.loadedAt > LOCAL_POLL) this.reload(cx);
    });
  }

  async close() {
    this.closed = true;
    this.watch?.cancel();
  }

  command(cx, c) {
    const [name, arg] = String(c).split(":");
    if (name !== "focus" && !this.project) return;
    switch (name) {
      case "focus": this.focusBoard(); break;
      case "new": if (this.view !== "stats") this.startNew(cx); break;
      case "search": this.search.focus(); break;
      case "view": arg ? this.setView(cx, arg) : this.cycleView(cx, 1); break;
      case "group": this.group = this.group === "status" ? "milestone" : "status"; this.saveViewState(); break;
      case "hide-empty": this.hideEmpty = !this.hidingEmpty(); this.saveViewState(); break;
      case "collapse": this.toggleSection(cx, arg ?? this.selectedSection()); break;
      case "help": this.help = !this.help; break;
      case "refresh": cx.spawn(async (cx) => this.reload(cx, true)); break;
      case "open": this.isPage() ? this.selectPage(cx, arg ?? this.pageSel[this.view], true) : this.openDetail(cx, arg ?? this.sel); break;
      case "edit": this.isPage() ? this.editPageItem(cx, this.currentPageId()) : this.editSelected(cx); break;
      case "close": this.closePanel(cx); break;
      case "filter": this.openMenu(cx, arg ?? "type"); break;
      case "move": this.startMove(cx); break;
      case "archive": this.askArchive(cx, this.isPage() ? this.currentPageId() : this.panel?.id ?? this.sel); break;
      case "promote": if (this.view === "drafts") this.promoteDraft(cx, this.currentPageId()); break;
      default: break;
    }
  }

  focusBoard() { this.handle.focus(); this.typing = null; }

  track(state, name) {
    state.on("focus", (_e, cx) => { this.typing = name; cx.notify(); });
    state.on("blur", (_e, cx) => { if (this.typing === name) this.typing = null; cx.notify(); });
  }

  // ---- Loading ----

  async locate(cx) {
    this.project = undefined; this.error = null; cx.notify();
    const found = await findProject(this.folder, this.on);
    this.missing = Boolean(found?.missing);
    this.project = found && !found.missing ? found : null;
    cx.notify();
    if (!this.project) return;
    await this.reload(cx, true);
    this.openPageSelection(cx);
    this.focusBoard();
    this.startWatch(cx);
  }

  startWatch(cx) {
    this.watch?.cancel(); this.watch = null;
    if (this.on || !this.project) return;
    const dir = this.project.dir, seq = (this.watchSeq = (this.watchSeq ?? 0) + 1);
    cx.spawn(async (cx) => {
      while (!this.closed && seq === this.watchSeq) {
        try {
          this.watch = watchFolder(dir);
          const changed = await this.watch;
          if (seq !== this.watchSeq || this.closed) return;
          // [] also means Herdr reclaimed an idle watch: catch up on anything missed and watch again.
          // Two in quick succession would spin, so then leave it to the timer's poll.
          if (!changed.length) {
            if (Date.now() - (this.emptyWatchAt ?? 0) < 2000) return;
            this.emptyWatchAt = Date.now();
          }
          await cx.sleep(changed.length ? 120 : 0);
          await this.reload(cx);
        } catch { return; } // too big or out of watch slots: the timer polls instead
      }
    });
  }

  async reload(cx, all = false) {
    if (!this.project) return;
    const seq = (this.loadSeq = (this.loadSeq ?? 0) + 1);
    const opt = { root: this.project.root, on: this.on };
    const [list, cfg, ms] = await Promise.all([
      backlog(["task", "list", "--json"], opt),
      all || !this.loadedAt || Date.now() - (this.cfgAt ?? 0) > 60000 ? backlog(["config", "list"], opt) : null,
      backlog(["milestone", "list", "--plain", "--show-completed"], opt),
    ]);
    if (seq !== this.loadSeq) return;
    const data = M.parseJSON(list.stdout);
    if (list.code !== 0 || !data?.tasks) { this.error = M.errorLine(list); cx.notify(); return; }
    this.error = null;
    this.tasks = data.tasks;
    if (cfg?.code === 0) { this.cfg = M.boardConfig(M.parseConfig(cfg.stdout)); this.cfgAt = Date.now(); }
    if (ms?.code === 0) this.milestones = M.parseMilestones(ms.stdout);
    this.loadedAt = Date.now();
    if (this.sel && !this.tasks.some((t) => t.id === this.sel)) this.sel = null;
    for (const id of [...this.marked]) if (!this.tasks.some((t) => t.id === id)) this.marked.delete(id);
    if (!this.sel) this.sel = this.columns().find((c) => c.tasks.length)?.tasks[0]?.id ?? null;
    if (this.isPage()) await this.loadPage(cx, this.view);
    else if (this.panel?.kind === "view" && this.panel.id) await this.loadDetail(cx, this.panel.id, true);
    cx.notify();
  }

  async loadDetail(cx, id, quiet = false) {
    if (this.view === "drafts" && this.task(id) && !this.pageItem("drafts", id)) { this.showTask(cx, id); return; } // a task link in a draft
    if (this.view === "drafts") { // drafts are read from their files
      await this.loadPage(cx, "drafts");
      const d = this.pageItem("drafts", id);
      if (d && (!this.panel || this.panel.id === id || !quiet)) this.panel = { kind: "view", id, task: d };
      cx.notify();
      return;
    }
    if (!quiet) { this.panel = { kind: "view", id, task: this.panel?.id === id ? this.panel.task : null, loading: true }; cx.notify(); }
    const r = await backlog(["task", "view", id, "--json"], { root: this.project.root, on: this.on });
    const data = M.parseJSON(r.stdout);
    if (this.panel?.id !== id) return;
    if (r.code !== 0 || !data?.task) {
      this.panel.loading = false; this.panel.error = M.errorLine(r);
    } else {
      this.panel.task = data.task; this.panel.loading = false; this.panel.error = null;
    }
    cx.notify();
  }

  fullSearch(cx) {
    const seq = ++this.searchSeq, query = this.f.query.trim();
    if (!query || !this.project) return;
    cx.spawn(async (cx) => {
      await cx.sleep(250);
      if (seq !== this.searchSeq) return;
      const r = await backlog(["task", "list", "--search", query, "--json"], { root: this.project.root, on: this.on });
      if (seq !== this.searchSeq) return;
      const data = M.parseJSON(r.stdout);
      this.searchIds = new Set((data?.tasks ?? []).map((t) => t.id));
      cx.notify();
    });
  }

  // Runs `backlog args`, reports a failure, reloads. Resolves the result.
  async cli(cx, args, { reload = true, ok } = {}) {
    this.busy++; cx.notify();
    const r = await backlog(args, { root: this.project.root, on: this.on, timeout: 60000 });
    this.busy--;
    if (r.code !== 0) notify({ title: `backlog ${args[0]} ${args[1] ?? ""}`.trim() + " failed", body: M.errorLine(r), level: "error" });
    else if (ok) notify({ title: ok, level: "success", timeout: 2500 });
    if (reload) await this.reload(cx);
    cx.notify();
    return r;
  }

  // ---- What's shown ----

  filtered() { return M.filterTasks(this.tasks, { ...this.f, searchIds: this.searchIds }, this.milestones); }
  hidingEmpty() { return this.hideEmpty ?? this.cfg.hideEmptyColumns; }
  filtersOn() { return Boolean(this.f.query || this.f.type || this.f.priority || this.f.milestone || this.f.assignee || this.f.labels.length); }

  columns() {
    const cols = M.buildColumns(this.filtered(), this.cfg, this.milestones, this.group);
    return this.hidingEmpty() ? cols.filter((c) => c.tasks.length || (this.move && c.key === this.move.col) || (this.drag && c.key === this.drag.col)) : cols;
  }

  // [colIndex, rowIndex] of a task in the shown columns.
  where(cols, id) {
    for (let c = 0; c < cols.length; c++) {
      const r = cols[c].tasks.findIndex((t) => t.id === id);
      if (r >= 0) return [c, r];
    }
    return [-1, -1];
  }

  task(id) { return this.tasks.find((t) => t.id === id) ?? null; }

  saveViewState() { saveView({ view: this.view, group: this.group, hideEmpty: this.hideEmpty, collapsed: [...this.collapsed] }); }

  // List sections: collapsed ones show only their heading.
  isCollapsed(key) { return this.collapsed.has(`${this.group}:${key}`); }
  selectedSection() { return this.sel ? this.columns().find((c) => c.tasks.some((t) => t.id === this.sel))?.key : null; }
  listSections() { return this.columns().filter((c) => c.tasks.length || !this.hidingEmpty()); }

  toggleSection(cx, key) {
    if (key == null) return;
    const k = `${this.group}:${key}`;
    if (this.collapsed.has(k)) this.collapsed.delete(k);
    else {
      this.collapsed.add(k);
      // Keep the selection on something visible: the next open section's first task, else the previous one's.
      if (this.selectedSection() === key) {
        const cols = this.listSections(), i = cols.findIndex((c) => c.key === key);
        const open = (c) => c.tasks.length && !this.isCollapsed(c.key);
        const next = cols.slice(i + 1).find(open) ?? cols.slice(0, i).reverse().find(open);
        if (next) this.select(cx, (next.tasks.find((t) => t.id === this.sel) ?? next.tasks[0]).id);
      }
    }
    this.saveViewState();
    cx.notify();
  }

  // ---- Actions ----

  select(cx, id, scroll = true) {
    this.sel = id;
    if (scroll) this.scrollTo(id);
    if (this.panel?.kind === "view" && id && this.panel.id !== id && !this.narrow()) this.cxDetail(cx, id);
    cx.notify();
  }

  cxDetail(cx, id) { cx.spawn(async (cx) => this.loadDetail(cx, id)); }

  // How many of a column's tasks to draw: the limit, stretched to keep the selected task and a
  // move or drag target in view.
  shownCount(col, view = this.view) {
    let n = this.limits[`${view}:${col.key}`] ?? (view === "kanban" ? CARD_LIMIT : LIST_LIMIT);
    const sel = col.tasks.findIndex((t) => t.id === this.sel);
    if (sel >= 0) n = Math.max(n, sel + 1);
    const moving = this.move ?? this.drag;
    if (moving && moving.col === col.key) n = Math.max(n, moving.index + moving.ids.length + 1);
    return Math.min(col.tasks.length, n);
  }

  showMore(cx, col, view = this.view) {
    const key = `${view}:${col.key}`;
    this.limits[key] = this.shownCount(col, view) + MORE_STEP;
    cx.notify();
  }

  moreButton(t, id, hidden, onClick) {
    return h_flex().id(id).h(28).w_full().flex_none().justify_center().items_center().gap(6).rounded(6).cursor_pointer()
      .border_1().border_color(t.border).text_size(S().small).text_color(t.muted)
      .hover((st) => st.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop).on_click(onClick)
      .child(`Show ${Math.min(hidden, MORE_STEP)} more`).child(div().text_color(t.dim).child(`(${hidden} hidden)`));
  }

  scrollTo(id) {
    const cols = this.columns();
    if (this.view === "kanban") {
      const [c, r] = this.where(cols, id);
      if (c >= 0 && c < SCROLLS) this.colScroll[c].scroll_to_item(r);
    } else {
      const secs = this.listSections();
      const si = secs.findIndex((c) => c.tasks.some((t) => t.id === id));
      if (si < 0) return;
      this.listScroll.scroll_to_item(si); // the section, when the sections themselves overflow
      if (si < SCROLLS && !this.isCollapsed(secs[si].key)) this.sectionScroll[si].scroll_to_item(secs[si].tasks.findIndex((t) => t.id === id));
    }
  }

  navigate(cx, dx, dy) {
    const cols = this.columns();
    if (!cols.length) return;
    let [c, r] = this.sel ? this.where(cols, this.sel) : [-1, -1];
    if (this.view === "list") {
      const flat = this.listSections().filter((col) => !this.isCollapsed(col.key) || col.tasks.some((t) => t.id === this.sel)).flatMap((col) => col.tasks);
      const i = flat.findIndex((t) => t.id === this.sel);
      const next = flat[Math.max(0, Math.min(flat.length - 1, (i < 0 ? 0 : i + (dy || dx))))];
      if (next) this.select(cx, next.id);
      return;
    }
    if (c < 0) { c = cols.findIndex((col) => col.tasks.length); r = 0; if (c < 0) return; }
    else if (dx) {
      let nc = c;
      do { nc += dx; } while (nc >= 0 && nc < cols.length && !cols[nc].tasks.length);
      if (nc < 0 || nc >= cols.length) return;
      c = nc; r = Math.min(r, cols[c].tasks.length - 1);
    } else r = Math.max(0, Math.min(cols[c].tasks.length - 1, r + dy));
    const t = cols[c].tasks[r];
    if (t) this.select(cx, t.id);
  }

  openDetail(cx, id) {
    // An open edit or new-task form is closed only by Esc, Cancel or saving, never by looking at
    // another task (a click, double-click or Enter on the board), which would lose what was typed.
    if (!id || this.form) return;
    this.sel = id; this.releaseForm();
    this.cxDetail(cx, id);
  }

  closePanel(cx) {
    this.releaseForm(); this.panel = null; this.confirm = null;
    this.focusBoard(); cx.notify();
  }

  narrow() { return this.size.width < 760; }

  releaseForm() {
    if (!this.form) return;
    if (this.typing && this.typing !== "search" && !["ac", "dod", "comment"].includes(this.typing)) this.typing = null;
    for (const v of Object.values(this.form)) if (v && typeof v.release === "function") v.release();
    this.form = null;
  }

  newField(name, value, multi = false, placeholder = "") {
    const st = multi ? TextareaState.new({ value: value ?? "", placeholder }) : InputState.new({ value: value ?? "", placeholder });
    if (multi) st.set_auto_grow(3, 16);
    this.track(st, name);
    return st;
  }

  startEdit(cx, task) {
    this.releaseForm();
    const t = task;
    this.form = {
      title: this.newField("title", t.title),
      assignees: this.newField("assignees", (t.assignees ?? []).join(", "), false, "@name, @other"),
      labels: this.newField("labels", (t.labels ?? []).join(", "), false, "label, other"),
      dependencies: this.newField("dependencies", (t.dependencies ?? []).join(", "), false, "TASK-1, TASK-2"),
      dueDate: this.newField("dueDate", t.dueDate ?? "", false, "YYYY-MM-DD"),
      description: this.newField("description", t.description ?? "", true, "What and why"),
      implementationPlan: this.newField("implementationPlan", t.implementationPlan ?? "", true, "Implementation plan"),
      implementationNotes: this.newField("implementationNotes", t.implementationNotes ?? "", true, "Implementation notes"),
      finalSummary: this.newField("finalSummary", t.finalSummary ?? "", true, "Final summary"),
      status: t.status, priority: t.priority, type: t.type, milestone: t.milestone, draft: Boolean(t.draft),
    };
    this.form.title.on("submit", (_e, cx) => this.saveEdit(cx));
    this.panel = { kind: "edit", id: t.id, task: t };
    this.panelScroll.scroll_to_item(0);
    this.form.title.focus();
    cx.notify();
  }

  editSelected(cx) {
    const id = this.panel?.id ?? this.sel;
    if (!id) return;
    if (this.panel?.task?.id === id && this.panel.task.description !== undefined) return this.startEdit(cx, this.panel.task);
    cx.spawn(async (cx) => {
      this.panel = { kind: "view", id, loading: true }; cx.notify();
      await this.loadDetail(cx, id, true);
      // The selection may have moved on while this loaded: edit only the task E was pressed on.
      if (this.panel?.id === id && this.panel.task?.id === id) this.startEdit(cx, this.panel.task);
    });
  }

  saveEdit(cx) {
    const p = this.panel, f = this.form;
    if (p?.kind !== "edit" || !f) return;
    const args = M.editArgs(p.task, {
      title: f.title.value(), status: f.status, priority: f.priority, type: f.type, milestone: f.milestone,
      assignees: f.assignees.value(), labels: f.labels.value(), dependencies: f.dependencies.value(), dueDate: f.dueDate.value(),
      description: f.description.value(), implementationPlan: f.implementationPlan.value(),
      implementationNotes: f.implementationNotes.value(), finalSummary: f.finalSummary.value(),
    });
    const id = p.id;
    if (!args.length) { this.releaseForm(); this.cxDetail(cx, id); this.focusBoard(); return; }
    cx.spawn(async (cx) => {
      const r = await this.cli(cx, [this.itemCmd(), "edit", id, ...args], { reload: false });
      if (r.code !== 0) return;
      this.releaseForm();
      this.panel = { kind: "view", id, task: null, loading: true };
      this.focusBoard();
      await this.reload(cx);
      await this.loadDetail(cx, id, true);
    });
  }

  startCreate(cx) {
    this.releaseForm();
    const draft = this.view === "drafts";
    const col = !draft && this.sel ? this.task(this.sel) : null;
    this.form = {
      title: this.newField("title", "", false, "Task title"),
      description: this.newField("description", "", true, "What and why (Markdown)"),
      acceptanceCriteria: this.newField("acceptanceCriteria", "", true, "One acceptance criterion per line"),
      assignees: this.newField("assignees", "", false, "@name, @other"),
      labels: this.newField("labels", "", false, "label, other"),
      dependencies: this.newField("dependencies", "", false, "TASK-1, TASK-2"),
      parent: this.newField("parent", "", false, "Parent task ID (makes a subtask)"),
      dueDate: this.newField("dueDate", "", false, "YYYY-MM-DD"),
      status: this.group === "status" && col ? col.status : (this.cfg.defaultStatus ?? this.cfg.statuses[0]),
      priority: null, type: null, milestone: this.group === "milestone" && col?.milestone ? col.milestone : null, draft,
    };
    this.form.title.on("submit", (_e, cx) => this.saveForm(cx));
    this.panel = { kind: "create" };
    this.panelScroll.scroll_to_item(0);
    this.form.title.focus();
    cx.notify();
  }

  saveCreate(cx) {
    const f = this.form;
    if (this.panel?.kind !== "create" || !f) return;
    const title = f.title.value().trim();
    if (!title) { notify({ title: "A task needs a title", level: "warning", timeout: 2500 }); f.title.focus(); return; }
    const args = M.createArgs({
      title, description: f.description.value(), acceptanceCriteria: f.acceptanceCriteria.value(),
      assignees: f.assignees.value(), labels: f.labels.value(), dependencies: f.dependencies.value(),
      parent: f.parent.value(), dueDate: f.dueDate.value(),
      status: f.status, priority: f.priority, type: f.type, milestone: f.milestone,
    });
    cx.spawn(async (cx) => {
      const r = await this.cli(cx, ["task", "create", ...args, "--plain"], { reload: false });
      if (r.code !== 0) return;
      const id = (r.stdout.match(/^Task ([A-Za-z]+-\d+(?:\.\d+)*) - /m) ?? [])[1];
      this.releaseForm();
      this.focusBoard();
      await this.reload(cx);
      if (id) { this.sel = id; this.scrollTo(id); this.panel = null; await this.loadDetail(cx, id); }
      else this.panel = null;
      notify({ title: `Created ${id ?? "task"}`, body: title, level: "success", timeout: 2500 });
      cx.notify();
    });
  }

  setField(cx, id, args, label) {
    const t = this.task(id);
    // Show it at once; the reload brings the truth.
    if (t && args[0] === "--status") t.status = args[1];
    if (this.panel?.task?.id === id && args[0] === "--status") this.panel.task.status = args[1];
    cx.notify();
    cx.spawn(async (cx) => { await this.cli(cx, [this.itemCmd(), "edit", id, ...args], { ok: label }); });
  }

  toggleItem(cx, kind, item) {
    const id = this.panel?.id;
    if (!id) return;
    item.checked = !item.checked; cx.notify();
    const flag = `--${item.checked ? "check" : "uncheck"}-${kind}`;
    cx.spawn(async (cx) => { await this.cli(cx, [this.itemCmd(), "edit", id, flag, String(item.index)]); });
  }

  removeItem(cx, kind, item) {
    const id = this.panel?.id;
    if (!id) return;
    cx.spawn(async (cx) => { await this.cli(cx, [this.itemCmd(), "edit", id, `--remove-${kind}`, String(item.index)]); });
  }

  addItem(cx, kind) {
    const id = this.panel?.id, st = kind === "ac" ? this.acInput : this.dodInput, text = st.value().trim();
    if (!id || !text) return;
    st.set_value("");
    cx.spawn(async (cx) => { await this.cli(cx, [this.itemCmd(), "edit", id, kind === "ac" ? "--ac" : "--dod", text]); });
  }

  addComment(cx) {
    const id = this.panel?.id, text = this.commentInput.value().trim();
    if (!id || !text) return;
    this.commentInput.set_value("");
    cx.spawn(async (cx) => { await this.cli(cx, [this.itemCmd(), "edit", id, "--comment", text]); });
  }

  copyId(cx, id) {
    if (!id) return;
    cx.write_to_clipboard(id);
    notify({ title: `Copied ${id}`, level: "info", timeout: 1800 });
  }

  askArchive(cx, id) {
    if (!id) return;
    this.confirm = { kind: "archive", id }; cx.notify();
  }

  doArchive(cx) {
    const id = this.confirm?.id;
    this.confirm = null;
    if (!id) return;
    if (this.isPage()) return this.archivePageItem(cx, id);
    if (this.panel?.id === id) this.closePanel(cx);
    const cols = this.columns(), [c, r] = this.where(cols, id);
    const next = cols[c]?.tasks[r + 1] ?? cols[c]?.tasks[r - 1];
    this.sel = next?.id ?? null;
    this.tasks = this.tasks.filter((t) => t.id !== id);
    cx.notify();
    cx.spawn(async (cx) => { await this.cli(cx, ["task", "archive", id], { ok: `Archived ${id}` }); });
  }

  // The task's file in a terminal pane beside the board, with the project's editor (else $VISUAL/$EDITOR).
  // The task's file in a terminal pane beside the board. The person's $VISUAL/$EDITOR come first;
  // the project's default_editor (from a repo that may not be theirs) is only a fallback, as in
  // Backlog.md, and is split into words without being parsed by a shell, so ; | $( ) and quotes in
  // it do nothing. Every value is a positional argument of a fixed script.
  openFile(path) {
    // Only files in this project: the path reaches an editor's command line. Task paths from the
    // CLI are relative to the root; make every path absolute so it can't read as an option.
    path = String(path ?? "");
    if (!path.startsWith("/")) path = `${this.project.root.replace(/\/+$/, "")}/${path}`;
    if (!M.safePath(path, this.project.root)) {
      notify({ title: "Not opening that file", body: `${String(path).slice(0, 120)} isn't a Markdown file in this project.`, level: "warning" });
      return;
    }
    run("pane.split", { direction: "right", argv: ["sh", "-c", EDITOR_SCRIPT, "backlog-edit", this.project.root, path, this.cfg.defaultEditor ?? ""] });
  }

  // The editor pane splits off this board, so it runs on the board's space's machine. Pressed
  // from here, that space is the focused one. False (with a warning) when that isn't the machine
  // the board reads.
  editorHere() {
    const space = spaces().find((s) => s.id === focused()?.space);
    if (space && (space.machine ?? null) !== (this.on ?? null)) {
      notify({ title: "Open in editor works from a board in its own machine's space", body: `This board reads ${this.on ?? "this computer"}, but its space is on ${space.machine ?? "this computer"}.`, level: "warning" });
      return false;
    }
    return true;
  }

  editorFor(cx, id) {
    if (!id || !this.editorHere()) return;
    const t = this.panel?.task?.id === id ? this.panel.task : null;
    if (t?.path) return this.openFile(t.path);
    cx.spawn(async () => {
      const r = await backlog(["task", "view", id, "--json"], { root: this.project.root, on: this.on });
      const path = M.parseJSON(r.stdout)?.task?.path;
      if (path) this.openFile(path);
      else notify({ title: `No file for ${id}`, body: M.errorLine(r), level: "error" });
    });
  }

  // ---- Moving ----

  startMove(cx) {
    const ids = [...new Set([...this.marked, ...(this.sel ? [this.sel] : [])])].filter((id) => this.task(id));
    if (!ids.length) return;
    const cols = this.columns(), [c, r] = this.where(cols, this.sel ?? ids[0]);
    if (c < 0) return;
    const rest = cols[c].tasks.filter((t) => !ids.includes(t.id));
    this.move = { ids, col: cols[c].key, index: Math.min(r, rest.length) };
    cx.notify();
  }

  stepMove(cx, dx, dy) {
    const cols = M.buildColumns(this.filtered(), this.cfg, this.milestones, this.group);
    let c = cols.findIndex((col) => col.key === this.move.col);
    if (c < 0) { this.move = null; cx.notify(); return; } // its column went away in a reload
    if (dx) {
      c = Math.max(0, Math.min(cols.length - 1, c + dx));
      const rest = cols[c].tasks.filter((t) => !this.move.ids.includes(t.id));
      this.move.col = cols[c].key; this.move.index = Math.min(this.move.index, rest.length);
    } else {
      const rest = cols[c].tasks.filter((t) => !this.move.ids.includes(t.id));
      this.move.index = Math.max(0, Math.min(rest.length, this.move.index + dy));
    }
    cx.notify();
  }

  // Puts `ids` at `index` of column `colKey` (index counts the column without them).
  commitMove(cx, ids, colKey, index) {
    const all = M.buildColumns(this.tasks, this.cfg, this.milestones, this.group);
    const col = all.find((c) => c.key === colKey);
    if (!col) return;
    const moving = ids.map((id) => this.task(id)).filter(Boolean).sort(M.compareTasks);
    // `index` was counted among the shown (filtered) tasks; find the same neighbour in the full column.
    const shown = (M.buildColumns(this.filtered(), this.cfg, this.milestones, this.group).find((c) => c.key === colKey)?.tasks ?? []).filter((t) => !ids.includes(t.id));
    const rest = col.tasks.filter((t) => !ids.includes(t.id));
    const anchor = shown[index];
    const at = anchor ? rest.findIndex((t) => t.id === anchor.id) : (shown.length ? rest.findIndex((t) => t.id === shown[shown.length - 1].id) + 1 : rest.length);
    const unchanged = moving.every((t) => (this.group === "status" ? M.sameStatus(t.status, colKey) : M.inMilestoneColumn(t, col)))
      && col.tasks.map((t) => t.id).join() === [...rest.slice(0, at), ...moving, ...rest.slice(at)].map((t) => t.id).join();
    if (unchanged) return;
    const place = this.group === "status" ? ["--status", colKey] : colKey === M.NO_MILESTONE ? ["--clear-milestone"] : ["--milestone", colKey];
    const ords = M.ordinalAt(rest, at, moving.length);
    const edits = ords
      ? moving.map((t, i) => ({ id: t.id, args: [...place, "--ordinal", String(ords[i])] }))
      : M.renumber(rest, at, moving).map(({ id, ordinal }) => ({ id, args: [...(ids.includes(id) ? place : []), "--ordinal", String(ordinal)] }))
        .filter((e) => ids.includes(e.id) || this.task(e.id)?.ordinal !== Number(e.args[e.args.length - 1]));
    // Show it at once.
    for (const e of edits) {
      const t = this.task(e.id);
      if (!t) continue;
      t.ordinal = Number(e.args[e.args.length - 1]);
      if (ids.includes(e.id)) { if (this.group === "status") t.status = colKey; else t.milestone = colKey === M.NO_MILESTONE ? null : colKey; }
    }
    this.marked.clear();
    cx.notify();
    const label = `${moving.length === 1 ? moving[0].id : `${moving.length} tasks`} → ${col.title}`;
    cx.spawn(async (cx) => {
      this.busy++; cx.notify();
      let failed = null;
      for (const e of edits) {
        const r = await backlog(["task", "edit", e.id, ...e.args], { root: this.project.root, on: this.on });
        if (r.code !== 0) { failed = M.errorLine(r); break; }
      }
      this.busy--;
      if (failed) notify({ title: "Move failed", body: failed, level: "error" });
      else notify({ title: label, level: "success", timeout: 1800 });
      await this.reload(cx);
    });
  }

  finishMove(cx) {
    const m = this.move;
    this.move = null;
    if (m) this.commitMove(cx, m.ids, m.col, m.index);
    cx.notify();
  }

  // ---- Keys ----

  // A key reached the board while a field inside it has the keyboard. Asked of the focus
  // handle rather than kept from focus/blur events, which a released field may never send.
  fieldHasKeys() { return !this.handle.is_focused(); }

  onKey(e, cx) {
    const k = e.keystroke, ch = e.key_char, mods = e.modifiers ?? {};
    const handled = () => cx.stop_propagation();
    // Saving works from anywhere in an open form, in a field or not.
    if (this.form && ["ctrl-s", "cmd-s", "ctrl-enter", "cmd-enter"].includes(k)) {
      this.saveForm(cx);
      return handled();
    }
    if (this.fieldHasKeys()) {
      if (k === "escape") {
        if (this.typing === "search" && this.f.query) { this.search.set_value(""); this.f.query = ""; this.searchIds = null; }
        this.focusBoard(); handled(); cx.notify();
      } else if (this.typing === "search" && (k === "down" || k === "tab")) { this.focusBoard(); handled(); cx.notify(); }
      return;
    }
    if (mods.control || mods.platform || mods.alt) return;

    if (this.confirm) {
      if (k === "enter" || ch === "y" || ch === "a") this.doArchive(cx);
      else if (k === "escape" || ch === "n" || ch === "q") { this.confirm = null; cx.notify(); }
      return handled();
    }
    if (this.help) {
      if (k === "escape" || ch === "q" || ch === "?") { this.help = false; cx.notify(); }
      return handled();
    }
    if (this.menu) return this.menuKey(e, cx) ?? handled();
    if (this.move) {
      if (k === "left" || ch === "h") this.stepMove(cx, -1, 0);
      else if (k === "right" || ch === "l") this.stepMove(cx, 1, 0);
      else if (k === "up" || ch === "k") this.stepMove(cx, 0, -1);
      else if (k === "down" || ch === "j") this.stepMove(cx, 0, 1);
      else if (k === "enter" || ch === "m") this.finishMove(cx);
      else if (k === "escape" || ch === "q") { this.move = null; cx.notify(); }
      return handled();
    }

    if (k === "tab" || k === "shift-tab") { this.cycleView(cx, k === "tab" ? 1 : -1); return handled(); }
    if (ch >= "1" && ch <= String(VIEWS.length) && ch.length === 1) { this.setView(cx, VIEWS[Number(ch) - 1][0]); return handled(); }
    if (this.isPage()) { if (this.pageKey(cx, k, ch)) { handled(); cx.notify(); } return; }

    switch (true) {
      case k === "escape" || ch === "q":
        if (this.panel) this.closePanel(cx);
        else if (this.marked.size) this.marked.clear();
        else if (this.filtersOn()) this.clearFilters(cx);
        break;
      case ch === "?": this.help = true; break;
      case ch === "n": this.startCreate(cx); break;
      case ch === "/": this.search.focus(); break;
      case ch === "t": this.openMenu(cx, "type"); break;
      case ch === "p": this.openMenu(cx, "priority"); break;
      case ch === "i": this.openMenu(cx, "milestone"); break;
      case ch === "u": this.openMenu(cx, "assignee"); break;
      case ch === "f": this.openMenu(cx, "labels"); break;
      case ch === "g": this.group = this.group === "status" ? "milestone" : "status"; this.saveViewState(); break;
      case ch === "H" || k === "shift-h": this.hideEmpty = !this.hidingEmpty(); this.saveViewState(); break;
      case ch === "c" && this.view === "list": this.toggleSection(cx, this.selectedSection()); break;
      case ch === "r": cx.spawn(async (cx) => { await this.reload(cx, true); }); break;
      case k === "left" || ch === "h": this.navigate(cx, -1, 0); break;
      case k === "right" || ch === "l": this.navigate(cx, 1, 0); break;
      case k === "up" || ch === "k": this.navigate(cx, 0, -1); break;
      case k === "down" || ch === "j": this.navigate(cx, 0, 1); break;
      case k === "enter": this.panel?.kind === "view" && this.panel.id === this.sel ? this.closePanel(cx) : this.openDetail(cx, this.sel); break;
      case ch === "e": this.editSelected(cx); break;
      case ch === "M" || k === "shift-m" || k === "space": if (this.sel) { this.marked.has(this.sel) ? this.marked.delete(this.sel) : this.marked.add(this.sel); } break;
      case ch === "m": this.startMove(cx); break;
      case ch === "a": this.askArchive(cx, this.panel?.id ?? this.sel); break;
      case ch === "y": this.copyId(cx, this.panel?.id ?? this.sel); break;
      case ch === "o": this.editorFor(cx, this.panel?.id ?? this.sel); break;
      default: return;
    }
    handled(); cx.notify();
  }

  clearFilters(cx) {
    this.f = { query: "", type: null, priority: null, milestone: null, assignee: null, labels: [] };
    this.search.set_value(""); this.searchIds = null; cx.notify();
  }

  // ---- Filter menus ----

  menuOptions(kind) {
    switch (kind) {
      case "type": return [[null, "All types"], ...this.cfg.types.map((x) => [x, x])];
      case "priority": return [[null, "All priorities"], ...this.cfg.priorities.map((x) => [x, x[0].toUpperCase() + x.slice(1)])];
      case "milestone": return [[null, "All milestones"], [M.NO_MILESTONE, "No milestone"], ...this.milestones.map((m) => [m.id, m.title])];
      case "assignee": return [[null, "All assignees"], [M.NO_ASSIGNEE, "Unassigned"], ...M.allAssignees(this.filterSource()).map((a) => [a, a])];
      case "labels": return [[null, "Clear labels"], ...M.allLabels(this.filterSource(), this.cfg.labels).map((l) => [l, l])];
      default: return [];
    }
  }

  // What the filter menus offer names from: the drafts on the Drafts page, else the tasks.
  filterSource() { return this.view === "drafts" ? (this.pages.drafts ?? []) : this.tasks; }

  openMenu(cx, kind) {
    if (this.menu?.kind === kind) { this.menu = null; cx.notify(); return; }
    // A press on this menu's own chip closed it (press outside the list) just before this click.
    if (this.menuClosed?.kind === kind && Date.now() - this.menuClosed.at < 400) { this.menuClosed = null; return; }
    const opts = this.menuOptions(kind), cur = kind === "labels" ? null : this.f[kind];
    this.menu = { kind, hi: Math.max(0, opts.findIndex(([k]) => k === cur)) };
    this.focusBoard();
    cx.notify();
  }

  pickMenu(cx, kind, key) {
    if (kind === "labels") {
      if (key === null) this.f.labels = [];
      else this.f.labels = this.f.labels.includes(key) ? this.f.labels.filter((l) => l !== key) : [...this.f.labels, key];
    } else { this.f[kind] = key; this.menu = null; }
    cx.notify();
  }

  menuKey(e, cx) {
    const k = e.keystroke, opts = this.menuOptions(this.menu.kind);
    if (k === "escape" || e.key_char === "q") this.menu = null;
    else if (k === "up" || e.key_char === "k") this.menu.hi = Math.max(0, this.menu.hi - 1);
    else if (k === "down" || e.key_char === "j") this.menu.hi = Math.min(opts.length - 1, this.menu.hi + 1);
    else if (k === "enter" || k === "space") { const o = opts[this.menu.hi]; if (o) this.pickMenu(cx, this.menu.kind, o[0]); if (k === "enter" && this.menu?.kind === "labels") this.menu = null; }
    else if (["t", "p", "i", "u", "f"].includes(e.key_char)) {
      const kind = { t: "type", p: "priority", i: "milestone", u: "assignee", f: "labels" }[e.key_char];
      this.menu = null; this.openMenu(cx, kind); return undefined;
    }
    cx.notify();
    return undefined;
  }

  // ---- Mouse drag ----

  pressCard(e, cx, task, colKey) {
    cx.stop_propagation();
    this.focusBoard();
    if (e.click_count >= 2) { this.openDetail(cx, task.id); return; }
    if (e.modifiers?.shift || e.modifiers?.control || e.modifiers?.platform) {
      this.marked.has(task.id) ? this.marked.delete(task.id) : this.marked.add(task.id);
      this.sel = task.id; cx.notify(); return;
    }
    this.press = { id: task.id, col: colKey, x: e.position.x, y: e.position.y };
    this.select(cx, task.id, false);
  }

  dragMove(e, cx) {
    if (!this.press) return;
    if (e.pressed_button !== "left") { this.press = null; if (this.drag) { this.drag = null; cx.notify(); } return; }
    if (!this.drag) {
      if (Math.hypot(e.position.x - this.press.x, e.position.y - this.press.y) < 6) return;
      const ids = this.marked.has(this.press.id) ? [...this.marked] : [this.press.id];
      const cols = this.columns(), [c, r] = this.where(cols, this.press.id);
      this.drag = { ids, col: this.press.col, index: Math.max(0, r - cols[c]?.tasks.slice(0, r).filter((t) => ids.includes(t.id)).length) };
      cx.notify();
    }
  }

  dragOver(cx, col, index) {
    if (!this.drag) return;
    if (this.drag.col === col && this.drag.index === index) return;
    this.drag.col = col; this.drag.index = index; cx.notify();
  }

  dragEnd(cx) {
    const d = this.drag;
    this.press = null; this.drag = null;
    this.droppedAt = Date.now(); // the release can also land as a click on the card
    if (d) { this.commitMove(cx, d.ids, d.col, d.index); cx.notify(); }
  }

  // ---- Drawing ----

  render() {
    if (this.launcher) return div();
    const t = theme(), s = S();
    const root = v_flex().id("backlog-root").size_full().bg(t.background).text_color(t.foreground).text_size(s.body)
      .track_focus(this.handle).on_key_down((e, cx) => this.onKey(e, cx))
      .on_size_change((size, cx) => { this.size = size; cx.notify(); })
      .on_window_mouse_move((e, cx) => this.dragMove(e, cx))
      .on_window_mouse_up("left", (_e, cx) => { if (this.drag) this.dragEnd(cx); else this.press = null; })
      // A press outside any field gives the board the keyboard. Fields get the press first and
      // focus themselves, so keep it while one is being typed in (this.typing, from its events).
      .on_mouse_down("left", (_e, cx) => { if (!this.typing) this.focusBoard(); });

    if (this.project === undefined) return root.child(this.centered(t, [div().text_color(t.muted).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90), div().text_color(t.muted).child("Looking for a Backlog.md project…")]));
    if (!this.project) return root.child(this.empty(t));

    const narrow = this.narrow(), panelOn = Boolean(this.panel);
    const body = this.isPage() ? this.pageBody(t, narrow) : h_flex().flex_1().min_h(0).w_full()
      .when(!(panelOn && narrow), (el) => el.child(v_flex().flex_1().min_w(0).h_full().child(this.view === "kanban" ? this.kanban(t) : this.list(t))))
      .when(panelOn, (el) => el.child(this.panelView(t, narrow)));
    return root.child(this.toolbar(t)).child(body).child(this.statusBar(t))
      .when(this.help, (el) => el.child(this.helpCard(t)))
      .when(Boolean(this.confirm), (el) => el.child(this.confirmCard(t)));
  }

  statusIcon(t, status, size) {
    const g = M.statusGlyph(this.cfg, status);
    return icon(g === "✔" ? "st-done" : g === "◒" ? "st-doing" : "st-todo", size, statusColor(t, this.cfg, status));
  }

  centered(t, kids) {
    return v_flex().size_full().items_center().justify_center().gap(10).p(20).children(kids);
  }

  empty(t) {
    const where = this.folder || "~";
    return this.centered(t, [
      icon("mark", 36, t.dim),
      div().text_size(S().head).font_semibold().child(this.missing ? "Backlog.md isn't installed" : "No Backlog.md project here"),
      div().text_color(t.muted).text_size(S().small).child(this.missing ? "Install it with: npm i -g backlog.md" : where),
      h_flex().gap(8).mt(6)
        .when(!this.missing, (el) => el.child(button(t, "init", "Initialize here", (_e, cx) => {
          cx.spawn(async (cx) => {
            const name = where.split("/").filter(Boolean).pop() ?? "Backlog";
            const r = await backlog(["init", name, "--defaults", "--agent-instructions", "none"], { root: this.folder, on: this.on, timeout: 60000 });
            if (r.code !== 0) notify({ title: "backlog init failed", body: M.errorLine(r), level: "error" });
            await this.locate(cx);
          });
        }, { primary: true, icon: "plus" })))
        .when(!this.on, (el) => el.child(button(t, "pick", "Choose folder…", (_e, cx) => this.chooseFolder(cx), { icon: "folder" })))
        .child(button(t, "retry", "Retry", (_e, cx) => cx.spawn(async (cx) => this.locate(cx)), { icon: "refresh" })),
    ]);
  }

  chooseFolder(cx) {
    cx.spawn(async (cx) => {
      const dir = await pickFolder({ prompt: "Open board" });
      if (!dir) return;
      this.folder = dir; this.on = null; this.panel = null; this.releaseForm();
      await this.locate(cx);
    });
  }

  toolbar(t) {
    const s = S(), narrow = this.size.width < 900, taskView = this.isTaskView();
    const chip = (kind, label, value) => {
      const open = this.menu?.kind === kind, on = Boolean(value);
      const trigger = h_flex().id(`chip-${kind}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6).cursor_pointer()
        .border_1().border_color(on || open ? t.accent : t.border).bg(open ? t.selected : "#00000000")
        .text_size(s.small).text_color(on ? t.foreground : t.muted).hover((st) => st.bg(t.hover))
        .on_mouse_down("left", stop).on_click((_e, cx) => this.openMenu(cx, kind))
        .child(div().child(on ? `${label}: ${value}` : label)).child(icon("chevron", 11, t.muted));
      return Popup.new(`menu-${kind}`, trigger).anchor("top_left")
        .when(open, (el) => el.content(this.menuList(t, kind)));
    };
    const msTitle = this.f.milestone === M.NO_MILESTONE ? "None" : M.milestoneTitle(this.milestones, this.f.milestone);
    const pri = this.f.priority ? this.f.priority[0].toUpperCase() + this.f.priority.slice(1) : null;
    const labelsValue = this.f.labels.length ? (this.f.labels.length > 2 ? `${this.f.labels.length}` : this.f.labels.join(", ")) : null;
    const filters = h_flex().flex_none().gap(6).items_center().flex_wrap()
      .child(chip("type", "Type", this.f.type))
      .child(chip("priority", "Priority", pri))
      .child(chip("milestone", "Milestone", msTitle))
      .child(chip("assignee", "Assignee", this.f.assignee === M.NO_ASSIGNEE ? "None" : this.f.assignee))
      .child(chip("labels", "Labels", labelsValue))
      .when(this.filtersOn(), (el) => el.child(button(t, "clear-filters", "Clear", (_e, cx) => this.clearFilters(cx), { quiet: true, icon: "close", iconSize: 11, color: t.muted })));
    const searchBox = h_flex().when(!narrow, (el) => el.w(260)).when(narrow, (el) => el.flex_1()).min_w(140).h(28).px(8).gap(6).items_center().rounded(6)
      .border_1().border_color(this.typing === "search" ? t.accent : t.border).bg(t.chrome)
      .child(icon("search", 13, t.muted))
      .child(Input.new(this.search).flex_1().min_w(0).h_full().text_size(s.small).text_color(t.foreground))
      .when(!this.f.query && this.typing !== "search", (el) => el.child(kbd(t, "/")));
    const seg = (id, opts, value, onPick) => h_flex().id(id).flex_none().p(2).gap(2).rounded(7).bg(t.chrome).border_1().border_color(t.border)
      .children(opts.map(([k, ic, label]) => h_flex().id(`${id}-${k}`).h(22).px(7).gap(5).items_center().rounded(5).cursor_pointer()
        .bg(k === value ? t.raised : t.chrome).text_size(s.small).text_color(k === value ? t.foreground : t.muted)
        .hover((st) => st.text_color(t.foreground)).on_mouse_down("left", stop).on_click((_e, cx) => onPick(k, cx))
        .when(Boolean(ic), (el) => el.child(icon(ic, 13, k === value ? t.foreground : t.muted)))
        .when(Boolean(label) && !narrow, (el) => el.child(label))));
    const title = h_flex().flex_1().min_w(0).gap(8).items_center()
      .child(icon("mark", 16, t.accent))
      .child(div().flex_none().font_semibold().text_size(s.head).child(this.cfg.projectName))
      .child(div().min_w(0).truncate().text_size(s.small).text_color(t.dim).child(this.on ? `${this.on}:${this.project.root}` : M.tildePath(this.project.root, home())))
      .when(this.busy > 0, (el) => el.child(div().flex_none().text_color(t.muted).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)));
    const actions = h_flex().flex_none().gap(6).items_center()
      .when(taskView, (el) => el
        .child(seg("group", [["status", "st-doing", "Status"], ["milestone", "milestone", "Milestone"]], this.group, (k, cx) => { this.group = k; this.saveViewState(); cx.notify(); }))
        .child(button(t, "hide-empty", null, (_e, cx) => { this.hideEmpty = !this.hidingEmpty(); this.saveViewState(); cx.notify(); }, { icon: this.hidingEmpty() ? "eye-off" : "eye", active: this.hidingEmpty() })))
      .child(button(t, "reload", null, (_e, cx) => cx.spawn(async (cx) => this.reload(cx, true)), { icon: "refresh" }))
      .child(button(t, "help", null, (_e, cx) => { this.help = !this.help; cx.notify(); }, { icon: "help" }))
      .when(this.view !== "stats", (el) => el.child(button(t, "new", narrow ? null : this.newLabel(), (_e, cx) => this.startNew(cx), { primary: true, icon: "plus", kbd: narrow ? null : "N" })));
    // Row 2: the views and search. Row 3: the filters, where they apply.
    const views = seg("view", VIEWS, this.view, (k, cx) => this.setView(cx, k));
    return v_flex().flex_none().w_full().px(12).pt(8).pb(8).gap(8).bg(t.chrome).border_b(1).border_color(t.border)
      .child(h_flex().w_full().gap(10).items_center().child(title).child(actions))
      .child(h_flex().w_full().gap(8).items_center().flex_wrap().child(views)
        .when(this.view !== "stats", (e) => e.child(searchBox))
        .when(Boolean(this.error), (el) => el.child(div().text_size(s.small).text_color(t.ansi1).truncate().child(this.error))))
      // The filters get a row of their own, only on the pages they filter: tasks and drafts.
      .when(taskView || this.view === "drafts", (el) => el.child(h_flex().w_full().gap(8).items_center().child(filters)));
  }

  menuList(t, kind) {
    const s = S(), opts = this.menuOptions(kind);
    const picked = (k) => kind === "labels" ? this.f.labels.includes(k) : (this.f[kind] ?? null) === k;
    return v_flex().id(`menu-list-${kind}`).mt(4).min_w(180).max_h(320).overflow_y_scrollbar().p(4).gap(1).rounded(8)
      .bg(t.popover).border_1().border_color(t.input).shadow_md()
      .on_mouse_down_out((_e, cx) => { if (this.menu?.kind === kind) { this.menu = null; this.menuClosed = { kind, at: Date.now() }; cx.notify(); } })
      .children(opts.length <= 1 && kind === "labels" ? [div().p(8).text_color(t.muted).text_size(s.small).child("No labels yet")] : opts.map(([k, label], i) => {
        const hi = this.menu?.hi === i, on = picked(k);
        return h_flex().id(`opt-${kind}-${i}`).h(26).px(8).gap(8).items_center().rounded(5).cursor_pointer()
          .bg(hi ? t.selected : t.popover).hover((st) => st.bg(t.hover)).text_size(s.small)
          .text_color(k === null ? t.muted : t.foreground)
          .on_mouse_down("left", stop).on_click((_e, cx) => { this.pickMenu(cx, kind, k); })
          .child(div().w(14).flex_none().child(on ? icon("check", 12, t.accent) : div()))
          .when(kind === "priority" && k, (el) => el.child(div().size(7).rounded_full().bg(priorityColor(t, k))))
          .child(div().flex_1().truncate().child(label));
      }));
  }

  // ---- Kanban ----

  kanban(t) {
    const cols = this.columns(), s = S();
    if (!cols.length) return this.centered(t, [div().text_color(t.muted).child("No columns to show")]);
    const colW = Math.max(240, Math.min(480, (this.size.width - 24 - (this.panel && !this.narrow() ? Math.min(520, this.size.width * 0.45) : 0)) / Math.min(cols.length, 5) - 10));
    return h_flex().id("kanban").flex_1().min_h(0).w_full().p(12).gap(10).items_start().overflow_x_scrollbar()
      .children(cols.map((col, ci) => this.column(t, col, ci, colW, s)));
  }

  column(t, col, ci, width, s) {
    const moving = this.move ?? this.drag;
    const movingIds = moving?.ids ?? [];
    const target = moving && moving.col === col.key;
    const rest = col.tasks.filter((task) => !movingIds.includes(task.id));
    const color = this.group === "status" ? statusColor(t, this.cfg, col.key) : (col.key === M.NO_MILESTONE ? t.dim : t.accent);
    const glyph = this.group === "status" ? this.statusIcon(t, col.key, 14) : icon("milestone", 14, color);
    const header = h_flex().id(`col-head-${ci}`).h(34).px(12).gap(8).flex_none().items_center().border_b(1).border_color(t.border)
      .on_mouse_move((_e, cx) => this.dragOver(cx, col.key, 0))
      .child(glyph)
      .child(div().flex_1().min_w(0).truncate().font_semibold().child(col.title))
      .when(Boolean(col.milestone), (el) => el.child(div().text_size(s.tiny).text_color(t.dim).child(`${col.milestone.done}/${col.milestone.total}`)))
      .child(pill(t, String(col.tasks.length)));

    // Cards, with the insertion line where moving tasks would land.
    let restIdx = 0;
    const shown = this.shownCount(col, "kanban"), hidden = col.tasks.length - shown;
    const cards = col.tasks.slice(0, shown).map((task) => {
      const isMoving = movingIds.includes(task.id);
      const idx = isMoving ? null : restIdx++;
      const lineHere = target && !isMoving && idx === moving.index;
      return v_flex().id(`cardwrap-${task.id}`).w_full().gap(4)
        .when(lineHere, (el) => el.child(div().h(3).mx(2).rounded(2).bg(t.accent)))
        .child(this.card(t, task, col.key, idx, isMoving && Boolean(moving), s));
    });
    // Dropping below the cards lands after the last one drawn, so it never asks for the hidden rest.
    const endIdx = hidden > 0 ? restIdx : rest.length;
    const endLine = target && moving.index >= endIdx;
    const tail = v_flex().id(`col-tail-${ci}`).w_full().flex_1().min_h(48)
      .on_mouse_move((_e, cx) => this.dragOver(cx, col.key, endIdx))
      .when(endLine, (el) => el.child(div().h(3).mx(2).rounded(2).bg(t.accent)))
      .when(hidden > 0, (el) => el.child(this.moreButton(t, `more-${ci}`, hidden, (_e, cx) => this.showMore(cx, col, "kanban"))))
      .when(!col.tasks.length && !endLine, (el) => el.child(div().pt(12).w_full().text_center().text_size(s.small).text_color(t.dim).child("No tasks")));
    const scroll = ci < SCROLLS ? this.colScroll[ci] : null;
    const list = v_flex().id(`col-body-${ci}`).flex_1().min_h(0).w_full().p(8).gap(6).overflow_y_scrollbar()
      .when(Boolean(scroll), (el) => el.track_scroll(scroll))
      .children([...cards, tail]);
    return v_flex().id(`col-${ci}`).w(width).flex_none().h_full().rounded(10).overflow_hidden()
      .bg(t.chrome).border_1().border_color(target ? t.accent : t.border)
      .on_mouse_move((_e, cx) => { if (this.drag && this.drag.col !== col.key) this.dragOver(cx, col.key, endIdx); })
      .child(header).child(list);
  }

  card(t, task, colKey, idx, ghost, s) {
    const sel = this.sel === task.id, marked = this.marked.has(task.id), open = this.panel?.id === task.id;
    const blocked = task.isReady === false && task.dependencies?.length;
    const meta = [];
    if (task.type) meta.push(pill(t, task.type, { bg: t.raised }));
    for (const l of task.labels ?? []) meta.push(pill(t, l));
    if (task.milestone && this.group !== "milestone") meta.push(pill(t, M.milestoneTitle(this.milestones, task.milestone), { icon: "milestone" }));
    if (task.acceptanceCriteriaCount) {
      const done = task.acceptanceCriteriaCompleted === task.acceptanceCriteriaCount;
      meta.push(pill(t, `${task.acceptanceCriteriaCompleted}/${task.acceptanceCriteriaCount}`, { icon: "check", color: done ? t.done : t.muted }));
    }
    if (task.dueDate) meta.push(pill(t, task.dueDate, { icon: "calendar" }));
    if (blocked) meta.push(pill(t, "blocked", { icon: "blocked", color: t.blocked }));
    const cardEl = v_flex().id(`card-${task.id}`).w_full().p(10).gap(6).rounded(8).cursor_pointer()
      .bg(sel ? t.selected : t.background).border_1().border_color(open || sel ? t.accent : marked ? t.working : t.border)
      .when(ghost, (el) => el.opacity(0.4))
      .hover((st) => st.border_color(t.input))
      .on_mouse_down("left", (e, cx) => this.pressCard(e, cx, task, colKey))
      .on_mouse_move((e, cx) => {
        if (!this.drag || idx === null) return;
        const h = e.bounds?.height ?? 60, y = e.local_position?.y ?? 0;
        this.dragOver(cx, colKey, y < h / 2 ? idx : idx + 1);
      })
      .on_click((e, cx) => { if (!this.drag && Date.now() - (this.droppedAt ?? 0) > 300 && e.click_count === 1 && this.panel) this.openDetail(cx, task.id); })
      .child(h_flex().gap(6).items_center()
        .when(marked, (el) => el.child(icon("check", 12, t.working)))
        .child(div().flex_none().font_family(mono()).text_size(s.tiny).text_color(t.muted).child(task.id))
        .when(Boolean(task.parentTaskId), (el) => el.child(h_flex().gap(2).items_center().text_size(s.tiny).text_color(t.dim).child(icon("sub", 10, t.dim)).child(task.parentTaskId)))
        .child(div().flex_1())
        .when(Boolean(task.priority), (el) => el.child(h_flex().gap(4).items_center().text_size(s.tiny).text_color(priorityColor(t, task.priority))
          .child(div().size(7).rounded_full().bg(priorityColor(t, task.priority))).child(task.priority))))
      .child(div().w_full().text_size(s.body).child(task.title))
      .when(meta.length > 0, (el) => el.child(h_flex().w_full().flex_wrap().gap(4).children(meta)))
      .when((task.assignees ?? []).length > 0, (el) => el.child(h_flex().gap(4).items_center().text_size(s.tiny).text_color(t.muted)
        .child(icon("user", 11, t.muted)).child(task.assignees.join(", "))));
    return cardEl;
  }

  // ---- List ----

  // Sections share the height: each grows to fit its rows and scrolls on its own once they don't
  // fit; collapsed ones keep just the heading, and the rest grow into the space it frees.
  list(t) {
    const cols = this.listSections(), s = S();
    const moving = this.move ?? this.drag, movingIds = moving?.ids ?? [];
    const line = () => div().h(3).mx(14).rounded(2).bg(t.accent);
    const HEAD = 32, ROW = 32, MORE = 36, MIN_ROWS = 3;
    let need = 0; // the height every section needs at its smallest
    const sections = cols.map((col, ci) => {
      const color = this.group === "status" ? statusColor(t, this.cfg, col.key) : t.accent;
      const target = moving && moving.col === col.key;
      const shut = this.isCollapsed(col.key);
      const shown = shut ? 0 : this.shownCount(col, "list"), hidden = col.tasks.length - shown;
      const visible = col.tasks.slice(0, shown);
      // Rows not being moved, numbered as commitMove counts them; with rows hidden, dropping past the
      // last one lands after the last row drawn so a drag never draws the hidden rest.
      const restCount = visible.filter((x) => !movingIds.includes(x.id)).length;
      const endIdx = hidden > 0 ? restCount : col.tasks.filter((x) => !movingIds.includes(x.id)).length;
      // The heading: click to collapse; a drop here goes to the top of the section.
      const heading = h_flex().id(`lh-${col.key}`).h(HEAD).flex_none().w_full().px(10).gap(8).items_center().cursor_pointer()
        .bg(target ? t.selected : t.chrome).border_b(1).border_color(target ? t.accent : t.border).hover((st) => st.bg(t.hover))
        .on_mouse_move((_e, cx) => this.dragOver(cx, col.key, 0))
        .on_mouse_down("left", stop).on_click((_e, cx) => { if (!this.drag && Date.now() - (this.droppedAt ?? 0) > 300) this.toggleSection(cx, col.key); })
        .child(icon(shut ? "chevron-right" : "chevron", 12, t.muted))
        .child(this.group === "status" ? this.statusIcon(t, col.key, 14) : icon("milestone", 14, color))
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(col.title)).child(pill(t, String(col.tasks.length)));
      if (shut) { need += HEAD; return v_flex().id(`ls-${col.key}`).w_full().flex_none().child(heading); }

      const rows = [];
      if (target && restCount === 0 && moving.index === 0) rows.push(line());
      let restIdx = 0;
      visible.forEach((task, i) => {
        const isMoving = movingIds.includes(task.id);
        const idx = isMoving ? null : restIdx++;
        const lineBefore = target && !isMoving && idx === moving.index;
        const lineAfter = target && i === visible.length - 1 && moving.index >= endIdx && endIdx > 0;
        rows.push(v_flex().id(`lw-${task.id}`).w_full()
          .when(lineBefore, (el) => el.child(line()))
          .child(this.listRow(t, task, col.key, s, isMoving && Boolean(moving), idx))
          .when(lineAfter, (el) => el.child(line())));
      });
      if (hidden > 0) rows.push(div().id(`lmore-${col.key}`).w_full().px(14).py(4)
        .on_mouse_move((_e, cx) => this.dragOver(cx, col.key, endIdx))
        .child(this.moreButton(t, `lmore-b-${col.key}`, hidden, (_e, cx) => this.showMore(cx, col, "list"))));
      const full = HEAD + shown * ROW + (hidden > 0 ? MORE : 0) + (target ? 3 : 0);
      const least = Math.min(full, HEAD + MIN_ROWS * ROW);
      need += least;
      const scroll = ci < SCROLLS ? this.sectionScroll[ci] : null;
      const body = v_flex().id(`lb-${col.key}`).flex_1().min_h(0).w_full().overflow_y_scrollbar()
        .when(Boolean(scroll), (el) => el.track_scroll(scroll)).children(rows);
      return v_flex().id(`ls-${col.key}`).w_full().flex_1().min_h(least).max_h(full).overflow_hidden()
        .child(heading).child(body);
    });
    // A scroll area lays its content out at full height, so the sections go in a filler as tall as
    // the list's measured height and never shorter than they need together: they share the pane,
    // and only when too many are open to fit does the whole list scroll.
    const fill = Math.max(need, this.listHeight ?? 0);
    return v_flex().id("list").flex_1().min_h(0).w_full().overflow_y_scrollbar().track_scroll(this.listScroll)
      .on_size_change((size, cx) => { if (size.height !== this.listHeight) { this.listHeight = size.height; cx.notify(); } })
      .child(v_flex().id("list-fill").w_full().h(fill).flex_none()
        .children(sections.length ? sections : [div().p(20).text_color(t.muted).child("No tasks")]));
  }

  // One task in the list. Presses go through pressCard, as on the board: click selects,
  // double-click opens, Shift/Ctrl-click marks, dragging moves. `idx` is its place among the
  // section's rows not being moved (null for a moving one).
  listRow(t, task, colKey, s, ghost, idx) {
    const sel = this.sel === task.id, marked = this.marked.has(task.id);
    return h_flex().id(`row-${task.id}`).h(32).px(14).gap(10).items_center().cursor_pointer()
      .bg(sel ? t.selected : t.background).border_b(1).border_color(t.border).hover((st) => st.bg(t.hover))
      .when(ghost, (el) => el.opacity(0.4))
      .when(Boolean(this.move?.ids.includes(task.id)), (el) => el.border_l(3).border_color(t.accent))
      .on_mouse_down("left", (e, cx) => this.pressCard(e, cx, task, colKey))
      .on_mouse_move((e, cx) => {
        if (!this.drag || idx === null) return;
        const h = e.bounds?.height ?? 32, y = e.local_position?.y ?? 0;
        this.dragOver(cx, colKey, y < h / 2 ? idx : idx + 1);
      })
      .child(div().w(14).flex_none().child(marked ? icon("check", 12, t.working) : div()))
      .child(div().w(84).flex_none().font_family(mono()).text_size(s.tiny).text_color(t.muted).child(task.id))
      .child(div().flex_1().min_w(0).truncate().child(task.title))
      .children((task.labels ?? []).slice(0, 3).map((l) => pill(t, l)))
      .when(Boolean(task.milestone) && this.group !== "milestone", (el) => el.child(pill(t, M.milestoneTitle(this.milestones, task.milestone), { icon: "milestone" })))
      .when((task.assignees ?? []).length > 0, (el) => el.child(div().flex_none().text_size(s.tiny).text_color(t.muted).child(task.assignees.join(", "))))
      .child(h_flex().w(70).flex_none().gap(4).items_center().text_size(s.tiny).text_color(priorityColor(t, task.priority))
        .when(Boolean(task.priority), (el) => el.child(div().size(7).rounded_full().bg(priorityColor(t, task.priority))).child(task.priority)));
  }

  // ---- Status bar ----

  statusBar(t) {
    if (this.isPage()) return this.pageStatus(t);
    const s = S(), shown = this.filtered().length, total = this.tasks.length;
    let hint;
    if (this.move) hint = "Moving: ← → column · ↑ ↓ position · Enter drop · Esc cancel";
    else if (this.drag) hint = this.view === "list" ? "Drop on a section to move" : "Drop on a column to move";
    else if (this.typing) hint = this.form ? "Ctrl+S save · Esc leave field" : "Enter/↓ back to board · Esc clear";
    else hint = "Tab / 1-6 views · N new · / search · T P I U F filter · Enter details · E edit · M move · A archive · Y yank · ? help";
    return h_flex().h(24).flex_none().w_full().px(12).gap(12).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(s.tiny).text_color(t.muted)
      .child(div().flex_none().child(shown === total ? `${total} tasks` : `${shown} of ${total} tasks`))
      .when(this.marked.size > 0, (el) => el.child(div().flex_none().text_color(t.working).child(`${this.marked.size} marked`)))
      .child(div().flex_1().min_w(0).truncate().text_color(this.move ? t.accent : t.dim).child(hint));
  }

  // ---- Detail / edit / create panel ----

  panelView(t, narrow) {
    const w = narrow ? null : Math.max(380, Math.min(560, this.size.width * 0.45));
    const p = this.panel;
    let content;
    if (p.kind === "create") content = this.createView(t);
    else if (p.kind === "edit") content = this.editView(t);
    else content = this.detailView(t);
    return v_flex().id("panel").h_full().when(w != null, (el) => el.w(w).flex_none()).when(w == null, (el) => el.flex_1())
      .bg(t.chrome).border_l(1).border_color(t.border).child(content);
  }

  panelHead(t, left, right) {
    return h_flex().h(46).flex_none().w_full().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(h_flex().flex_1().min_w(0).gap(8).items_center().children(left))
      .children(right)
      .child(button(t, "panel-close", null, (_e, cx) => this.closePanel(cx), { quiet: true, icon: "close" }));
  }

  detailView(t) {
    const p = this.panel, s = S(), task = p.task;
    if (!task) {
      return v_flex().size_full().child(this.panelHead(t, [div().font_family(mono()).text_color(t.muted).child(p.id ?? "")], []))
        .child(this.centered(t, [p.error ? div().text_color(t.ansi1).child(p.error) : div().text_color(t.muted).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)]));
    }
    const color = statusColor(t, this.cfg, task.status);
    const head = this.panelHead(t, [
      task.draft ? icon("draft", 15, t.muted) : this.statusIcon(t, task.status, 15),
      div().flex_none().font_family(mono()).text_size(s.small).text_color(t.muted).child(task.id),
      task.archived ? pill(t, "archived") : null,
    ].filter(Boolean), [
      button(t, "copy-id", null, (_e, cx) => this.copyId(cx, task.id), { quiet: true, icon: "copy" }),
      button(t, "open-editor", null, (_e, cx) => this.editorFor(cx, task.id), { quiet: true, icon: "external" }),
      button(t, "archive", null, (_e, cx) => this.askArchive(cx, task.id), { quiet: true, icon: "archive" }),
      task.draft ? button(t, "promote", "Promote", (_e, cx) => this.promoteDraft(cx, task.id), { icon: "promote" }) : null,
      button(t, "edit", "Edit", (_e, cx) => this.startEdit(cx, task), { icon: "edit", kbd: "E" }),
    ].filter(Boolean));
    const link = (id) => h_flex().id(`link-${id}`).h(20).px(6).gap(4).items_center().rounded(4).cursor_pointer().bg(t.raised)
      .font_family(mono()).text_size(s.tiny).text_color(t.accent).hover((st) => st.bg(t.hover))
      .on_mouse_down("left", stop).on_click((_e, cx) => this.openDetail(cx, id)).child(id);
    const statusPicker = choices(t, "d-status", this.cfg.statuses.map((x) => [x, x, statusColor(t, this.cfg, x)]), task.status,
      (k, cx) => { if (!M.sameStatus(k, task.status)) this.setField(cx, task.id, ["--status", k], `${task.id} → ${k}`); });
    const priPicker = choices(t, "d-pri", this.cfg.priorities.map((x) => [x, x[0].toUpperCase() + x.slice(1), priorityColor(t, x)]), task.priority,
      (k, cx) => { if (M.lc(k) !== M.lc(task.priority)) this.setField(cx, task.id, ["--priority", k]); });
    const meta = v_flex().gap(6)
      .child(field(t, "Status", task.draft ? pill(t, "Draft", { icon: "draft", size: s.small, h: 20 }) : statusPicker))
      .child(field(t, "Priority", priPicker))
      .when(Boolean(task.type), (el) => el.child(field(t, "Type", pill(t, task.type, { bg: t.raised, size: s.small, h: 20 }))))
      .child(field(t, "Assignees", (task.assignees ?? []).length ? h_flex().gap(4).flex_wrap().children(task.assignees.map((a) => pill(t, a, { icon: "user", size: s.small, h: 20 }))) : div().text_color(t.dim).child("—")))
      .child(field(t, "Labels", (task.labels ?? []).length ? h_flex().gap(4).flex_wrap().children(task.labels.map((l) => pill(t, l, { size: s.small, h: 20 }))) : div().text_color(t.dim).child("—")))
      .when(Boolean(task.milestone), (el) => el.child(field(t, "Milestone", pill(t, M.milestoneTitle(this.milestones, task.milestone), { icon: "milestone", size: s.small, h: 20 }))))
      .when(Boolean(task.dueDate), (el) => el.child(field(t, "Due", div().child(task.dueDate))))
      .when(Boolean(task.parentTaskId), (el) => el.child(field(t, "Parent", link(task.parentTaskId))))
      .when((task.subtasks ?? []).length > 0, (el) => el.child(field(t, "Subtasks", v_flex().gap(3).children(task.subtasks.map((st) => h_flex().gap(6).items_center().child(link(st.id)).child(div().text_size(s.small).truncate().child(st.title)))))))
      .when((task.dependencies ?? []).length > 0, (el) => el.child(field(t, "Depends on", h_flex().gap(4).flex_wrap().children(task.dependencies.map((d) => {
        const node = task.dependencyGraph?.nodes?.find((n) => n.id === d);
        return h_flex().gap(3).items_center().child(link(d)).when(node && !node.completed, (e) => e.child(icon("blocked", 11, t.blocked)));
      })))))
      .when(task.readiness?.isBlocked, (el) => el.child(field(t, "", pill(t, `Blocked by ${task.readiness.blockingDependencies.map((b) => b.id ?? b).join(", ")}`, { icon: "blocked", color: t.blocked, size: s.small, h: 20 }))))
      .child(field(t, "Created", div().text_size(s.small).text_color(t.muted).child(M.shortDate(task.createdAt) + (task.updatedAt ? `  ·  updated ${M.shortDate(task.updatedAt)}` : ""))));
    const md = (id, text) => TextView.markdown(id, text).selectable(true).w_full().text_size(s.body);
    const textSection = (title, id, text) => text ? [sectionTitle(t, title), md(`${id}-${task.id}`, text)] : [];
    const listRefs = (title, items) => items?.length ? [sectionTitle(t, title), v_flex().gap(2).children(items.map((r) => div().text_size(s.small).text_color(t.muted).font_family(mono()).child(String(r.path ?? r.url ?? r))))] : [];
    const body = v_flex().w_full().p(16).gap(10)
      .child(div().w_full().text_size(s.title).font_semibold().child(task.title))
      .child(meta)
      .children(task.description ? [sectionTitle(t, "Description"), md(`desc-${task.id}`, task.description)] : [sectionTitle(t, "Description"), div().text_color(t.dim).text_size(s.small).child("No description")])
      .child(sectionTitle(t, "Acceptance Criteria", this.progress(t, task.acceptanceCriteria)))
      .child(this.checklist(t, "ac", task.acceptanceCriteria ?? [], this.acInput))
      .child(sectionTitle(t, "Definition of Done", this.progress(t, task.definitionOfDone)))
      .child(this.checklist(t, "dod", task.definitionOfDone ?? [], this.dodInput))
      .children(textSection("Implementation Plan", "plan", task.implementationPlan))
      .children(textSection("Implementation Notes", "notes", task.implementationNotes))
      .children(textSection("Final Summary", "summary", task.finalSummary))
      .children(listRefs("References", task.references))
      .children(listRefs("Documentation", task.documentation))
      .children(listRefs("Modified files", task.modifiedFiles))
      .child(sectionTitle(t, `Comments${task.comments?.length ? ` (${task.comments.length})` : ""}`))
      .children((task.comments ?? []).map((c) => v_flex().w_full().p(10).gap(4).rounded(8).bg(t.background).border_1().border_color(t.border)
        .child(h_flex().gap(8).text_size(s.tiny).text_color(t.muted).child(div().font_semibold().child(c.author ?? "")).child(M.shortDate(c.createdAt)))
        .child(md(`comment-${task.id}-${c.index}`, c.body ?? ""))))
      .child(inputBox(t, Input.new(this.commentInput).flex_1().min_w(0).text_size(s.small), { focus: this.typing === "comment" }))
      .child(div().h(16));
    return v_flex().size_full().child(head)
      .child(v_flex().id("panel-scroll").flex_1().min_h(0).w_full().overflow_y_scrollbar().track_scroll(this.panelScroll).child(body));
  }

  progress(t, items) {
    if (!items?.length) return null;
    const done = items.filter((i) => i.checked).length;
    return pill(t, `${done}/${items.length}`, { color: done === items.length ? t.done : t.muted });
  }

  checklist(t, kind, items, input) {
    const s = S();
    return v_flex().w_full().gap(2)
      .children(items.map((item) => h_flex().id(`${kind}-${item.index}`).w_full().min_h(26).px(6).gap(8).items_start().rounded(5).hover((st) => st.bg(t.hover))
        .child(h_flex().id(`${kind}-box-${item.index}`).mt(4).size(16).flex_none().justify_center().items_center().rounded(4).cursor_pointer()
          .border_1().border_color(item.checked ? t.done : t.input).bg(item.checked ? t.done : "#00000000")
          .on_mouse_down("left", stop).on_click((_e, cx) => this.toggleItem(cx, kind, item))
          .when(item.checked, (el) => el.child(icon("check", 11, t.background))))
        .child(div().flex_1().min_w(0).pt(3).text_size(s.body).text_color(item.checked ? t.muted : t.foreground).child(`#${item.index} ${item.text}`))
        .child(h_flex().id(`${kind}-rm-${item.index}`).mt(3).size(20).flex_none().justify_center().items_center().rounded(4).cursor_pointer().opacity(0.6)
          .hover((st) => st.bg(t.selected).opacity(1)).on_mouse_down("left", stop).on_click((_e, cx) => this.removeItem(cx, kind, item))
          .child(icon("trash", 12, t.muted)))))
      .child(inputBox(t, h_flex().flex_1().gap(6).items_center().child(icon("plus", 12, t.muted)).child(Input.new(input).flex_1().min_w(0).text_size(s.small)), { focus: this.typing === kind }));
  }

  formFields(t, f, isCreate) {
    const s = S(), focusOf = (name) => this.typing === name;
    const one = (label, name) => field(t, label, inputBox(t, Input.new(f[name]).flex_1().min_w(0).text_size(s.body), { focus: focusOf(name) }));
    const area = (label, name) => v_flex().w_full().gap(4).child(sectionTitle(t, label))
      .child(v_flex().w_full().p(8).rounded(6).border_1().border_color(focusOf(name) ? t.accent : t.input).bg(t.background)
        .child(Textarea.new(f[name]).w_full().text_size(s.body)));
    const pick = (cx, key, value) => { f[key] = value; cx.notify(); };
    return v_flex().w_full().p(16).gap(10)
      .child(v_flex().w_full().gap(4).child(sectionTitle(t, "Title"))
        .child(inputBox(t, Input.new(f.title).flex_1().min_w(0).text_size(s.head), { h: 34, focus: focusOf("title") })))
      .when(!f.draft, (el) => el.child(field(t, "Status", choices(t, "f-status", this.cfg.statuses.map((x) => [x, x, statusColor(t, this.cfg, x)]), f.status, (k, cx) => pick(cx, "status", k)))))
      .child(field(t, "Priority", choices(t, "f-pri", [...(isCreate || !this.panel.task?.priority ? [[null, "None"]] : []), ...this.cfg.priorities.map((x) => [x, x[0].toUpperCase() + x.slice(1), priorityColor(t, x)])], f.priority, (k, cx) => pick(cx, "priority", k))))
      .child(field(t, "Type", choices(t, "f-type", [[null, "None"], ...this.cfg.types.map((x) => [x, x])], f.type, (k, cx) => pick(cx, "type", k))))
      .child(field(t, "Milestone", choices(t, "f-ms", [[null, "None"], ...this.milestones.map((m) => [m.id, m.title])], f.milestone, (k, cx) => pick(cx, "milestone", k))))
      .child(one("Assignees", "assignees"))
      .child(one("Labels", "labels"))
      .child(one("Depends on", "dependencies"))
      .when(isCreate && !f.draft, (el) => el.child(one("Parent", "parent")))
      .child(one("Due date", "dueDate"))
      .child(area("Description", "description"))
      .when(isCreate, (el) => el.child(area("Acceptance Criteria", "acceptanceCriteria")))
      .when(!isCreate, (el) => el.child(area("Implementation Plan", "implementationPlan")).child(area("Implementation Notes", "implementationNotes")).child(area("Final Summary", "finalSummary")))
      .child(div().h(16));
  }

  editView(t) {
    const p = this.panel, f = this.form;
    if (!f) return div();
    const head = this.panelHead(t, [
      div().text_color(t.accent).child("✎"),
      div().flex_none().font_family(mono()).text_size(S().small).text_color(t.muted).child(p.id),
      div().text_size(S().small).text_color(t.muted).child("Editing"),
    ], [
      button(t, "cancel-edit", "Cancel", (_e, cx) => this.cancelForm(cx)),
      button(t, "save-edit", "Save", (_e, cx) => this.saveEdit(cx), { primary: true, icon: "check", kbd: "Ctrl+S" }),
    ]);
    return v_flex().size_full().child(head)
      .child(v_flex().id("panel-scroll").flex_1().min_h(0).w_full().overflow_y_scrollbar().track_scroll(this.panelScroll).child(this.formFields(t, f, false)));
  }

  createView(t) {
    const f = this.form;
    if (!f) return div();
    const head = this.panelHead(t, [icon("plus", 14, t.accent), div().font_semibold().child(f.draft ? "New draft" : "New task")], [
      button(t, "cancel-create", "Cancel", (_e, cx) => this.closePanel(cx)),
      button(t, "save-create", "Create", (_e, cx) => this.saveForm(cx), { primary: true, icon: "check", kbd: "Ctrl+S" }),
    ]);
    return v_flex().size_full().child(head)
      .child(v_flex().id("panel-scroll").flex_1().min_h(0).w_full().overflow_y_scrollbar().track_scroll(this.panelScroll).child(this.formFields(t, f, true)));
  }

  // ---- Overlays inside the board ----

  scrim(t, card) {
    return div().absolute().inset_0().bg("#00000066").flex().items_center().justify_center()
      .on_mouse_down("left", (_e, cx) => { this.help = false; this.confirm = null; cx.stop_propagation(); cx.notify(); })
      .child(card.on_mouse_down("left", stop));
  }

  helpCard(t) {
    const s = S();
    return this.scrim(t, v_flex().id("help-card").w(440).max_h(560).p(18).gap(6).rounded(12).bg(t.popover).border_1().border_color(t.input).shadow_md()
      .child(h_flex().items_center().mb(6).child(div().flex_1().font_semibold().text_size(s.head).child("Keyboard shortcuts")).child(kbd(t, "Esc")))
      .children(HELP.map(([k, what]) => h_flex().gap(12).items_center()
        .child(div().w(130).flex_none().font_family(mono()).text_size(s.small).text_color(t.accent).child(k))
        .child(div().flex_1().text_size(s.small).child(what))))
      .child(div().mt(8).text_size(s.tiny).text_color(t.dim).child("Mouse: click selects, double-click opens, drag moves, Shift/Ctrl-click marks.")));
  }

  confirmCard(t) {
    const s = S(), id = this.confirm.id, page = this.isPage(), task = page ? this.pageItem(this.view, id) : this.task(id);
    const where = { drafts: "the drafts", docs: "the docs", decisions: "the decisions" }[this.view] ?? "the board";
    return this.scrim(t, v_flex().id("confirm-card").w(380).p(18).gap(12).rounded(12).bg(t.popover).border_1().border_color(t.input).shadow_md()
      .child(div().font_semibold().text_size(s.head).child(`Archive ${id}?`))
      .child(div().text_size(s.small).text_color(t.muted).child(`${task?.title ?? ""} moves off ${where} into the archive and keeps its ID.${page ? "" : " backlog task restore brings it back."}`))
      .child(h_flex().gap(8).justify_end()
        .child(button(t, "confirm-no", "Cancel", (_e, cx) => { this.confirm = null; cx.notify(); }, { kbd: "Esc" }))
        .child(button(t, "confirm-yes", "Archive", (_e, cx) => this.doArchive(cx), { primary: true, icon: "archive", kbd: "Enter" }))));
  }
}

Object.assign(BacklogBoard.prototype, PageMethods);
