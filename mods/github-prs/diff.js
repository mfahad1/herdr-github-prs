// One pull request's diff, shown inside the GitHub panel by main.js: cx.new(PrDiff, { repo, number, title, url }).
// The file list sits left of the diff and collapses; the bar's file button toggles it.
// Expand shows the PR in the full-size modal (main.js with props { full }); cmd-` hides and shows it, state kept.
// Review: click a line number to write a draft comment (your pending GitHub review); Review posts it.
// Drag in the code to select it (double-click: word, triple: line), ⌘C or Copy copies; Esc clears.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, VirtualListScrollHandle, TextareaState, Textarea } from "gpui-base";
import { exec, theme, settings, openOverlay, shared, setShared, notify, window as appWindow } from "herdr";

// gh api graphql; strings go as -f (kept as text), numbers as -F.
// The machine gh and jira run on: the config's optional "machine" (a machine Herdr is connected to), else this computer.
export const where = () => shared("github-prs.machine") ?? null;

async function gql(query, vars = {}) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  const res = await exec("gh", args, { timeout: 60000, on: where() });
  if (res.code !== 0) throw new Error((res.stderr || res.stdout).trim());
  const out = JSON.parse(res.stdout);
  if (out.errors?.length) throw new Error(out.errors.map((e) => e.message).join("; "));
  return out.data;
}

const PENDING_Q = `query($o:String!,$r:String!,$n:Int!){ viewer{login} repository(owner:$o,name:$r){ pullRequest(number:$n){
  id headRefOid author{login} reviews(states:PENDING,first:1){ nodes{ id comments(first:100){ nodes{ id path line originalLine body } } } } } } }`;
const EVENTS = { COMMENT: "Comment", APPROVE: "Approve", REQUEST_CHANGES: "Request changes" };

// The modal shows shared "github-prs.full"; a different PR there starts it fresh, the same one keeps its state.
// It opens once and stays open: "github-prs.shown" hides it.
export const showFull = (show) => setShared("github-prs.shown", show);
export function openFull(pr) {
  setShared("github-prs.full", pr);
  if (!shared("github-prs.modal")) openOverlay({ mod: "github-prs", kind: "window", frame: "none", key: "github-pr-full", keep: true, at: { x: 20, y: 20 }, props: { full: true } });
  showFull(true);
}

// keys.json "cmd-`": "github-prs.toggle". Hides or shows the modal; the first time, opens it on the last PR viewed.
export function toggleFull() {
  if (shared("github-prs.modal")) return showFull(!shared("github-prs.shown"));
  openFull(shared("github-prs.full") ?? shared("github-prs.last") ?? null);
}

// The system browser, per platform.
export function openUrl(url) {
  const p = appWindow().platform;
  return p === "macos" ? exec("open", [url]) : p === "windows" ? exec("rundll32", ["url.dll,FileProtocolHandler", url]) : exec("xdg-open", [url]);
}

const MAX_ROWS = 5000;
const ROW = 20;

// Where code starts in a row: marker 8 + number 38 (+ 38 unified) + sign 10, each followed by an 8px gap.
const UNI_X0 = 126, SPLIT_X0 = 80;
// The split divider stays between 15% and 85% of the width.
const clampSplit = (r) => Math.min(0.85, Math.max(0.15, r));
// Selected code: the blue the terminal selection uses (the theme's own selection color is too faint on the tinted rows).
const SELECT_BG = "#67a5e8";

// The selectable text of a row on one side: "U" unified, "L"/"R" the split halves. null where there is none.
function sideText(r, side) {
  const s = side === "U" ? (["+", "-", " "].includes(r?.kind) ? r : null) : side === "L" ? r?.left : r?.right;
  return s ? (s.text === " " ? "" : s.text) : null;
}

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// Splits `gh pr diff` output into files, each with numbered rows.
function parse(text) {
  const files = [];
  let file = null, old = 0, next = 0;
  for (const line of text.replace(/\n$/, "").split("\n")) {
    const head = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (head) {
      file = { path: head[2], from: head[1], status: "M", add: 0, del: 0, rows: [], binary: false };
      files.push(file); continue;
    }
    if (!file) continue;
    if (!file.rows.length && !line.startsWith("@@")) {
      if (line.startsWith("new file")) file.status = "A";
      else if (line.startsWith("deleted file")) file.status = "D";
      else if (line.startsWith("rename from")) file.status = "R";
      else if (line.startsWith("Binary files")) file.binary = true;
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) { old = +hunk[1]; next = +hunk[2]; file.rows.push({ kind: "@", text: line }); continue; }
    const kind = line[0], body = untab(line.slice(1)) || " ";
    const text = body.length > 4000 ? body.slice(0, 4000) + "… (line truncated)" : body;
    if (kind === "+") { file.add++; file.rows.push({ kind, b: next++, text }); }
    else if (kind === "-") { file.del++; file.rows.push({ kind, a: old++, text }); }
    else if (kind === " ") file.rows.push({ kind, a: old++, b: next++, text });
    else file.rows.push({ kind: "", text: line });
  }
  for (const f of files) {
    if (f.rows.length > MAX_ROWS) f.rows = [...f.rows.slice(0, MAX_ROWS), { kind: "", text: `… ${f.rows.length - MAX_ROWS} more lines not shown` }];
    if (!f.rows.length) f.rows = [{ kind: "", text: f.binary ? "Binary file changed" : f.status === "R" ? `Renamed from ${f.from}` : "No text changes" }];
    f.split = toSplit(f.rows);
  }
  return files;
}

// Side-by-side rows: each run of deletions sits next to the additions that follow it, line by line.
function toSplit(rows) {
  const out = [];
  let dels = [], adds = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) out.push({ left: dels[i] ?? null, right: adds[i] ?? null });
    dels = []; adds = [];
  };
  for (const r of rows) {
    if (r.kind === "-") dels.push({ n: r.a, kind: "-", text: r.text });
    else if (r.kind === "+") adds.push({ n: r.b, kind: "+", text: r.text });
    else {
      flush();
      out.push(r.kind === " " ? { left: { n: r.a, kind: " ", text: r.text }, right: { n: r.b, kind: " ", text: r.text } } : r);
    }
  }
  flush();
  return out;
}

export default class PrDiff extends View {
  init(p, cx) {
    this.p = p ?? {};
    try { this.showFiles = localStorage.getItem("files") !== "hidden"; } catch { this.showFiles = true; }
    this.files = []; this.pick = 0; this.error = null; this.loading = false;
    try { this.splitView = localStorage.getItem("view") !== "unified"; } catch { this.splitView = true; }
    // Text selection is drawn here, not by GPUI: rows in a virtual list can't hold one. Lines wrap at a
    // column count from the measured character width, so a pointer maps to a row and character.
    this.cw = 6.9; this.diffW = 0; this.sel = null; this.dragging = false; this.downInText = false; this.resizing = false;
    try { this.splitAt = clampSplit(Number(localStorage.getItem("split-at")) || 0.5); } catch { this.splitAt = 0.5; }
    this.scroll = VirtualListScrollHandle.new(); this.keys = cx.focus_handle();
    this.pr = null; this.pending = null; this.target = null; this.reviewOpen = false; this.confirm = null; this.posting = null;
    this.note = TextareaState.new({ placeholder: "Comment on this line (⌘↩ adds the draft)", rows: 4 });
    this.note.on("submit", (e, cx) => { if (e.secondary) this.addDraft(cx); });
    this.summary = TextareaState.new({ placeholder: "Review summary (needed for Comment and Request changes)", rows: 3 });
    this.load(cx);
  }

  async loadPending() {
    const [owner, name] = this.p.repo.split("/");
    const d = await gql(PENDING_Q, { o: owner, r: name, n: Number(this.p.number) });
    const pr = d.repository.pullRequest, review = pr.reviews.nodes[0];
    this.pr = { id: pr.id, head: pr.headRefOid, mine: pr.author?.login === d.viewer.login };
    this.pending = review ? { id: review.id, comments: review.comments.nodes.map((c) => ({ ...c, line: c.line ?? c.originalLine })) } : null;
  }

  // Runs one GitHub write, shows how it went, then reloads the drafts.
  post(label, cx, work) {
    if (this.posting) return;
    this.posting = label; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const done = await work();
        await this.loadPending();
        if (done) notify({ title: done, body: `${this.p.repo.split("/").pop()}#${this.p.number}`, level: "success", timeout: 2500 });
      } catch (e) { notify({ title: `${label} failed`, body: String(e.message ?? e), level: "error" }); }
      finally { this.posting = null; cx.notify(); }
    });
  }

  addDraft(cx) {
    const body = this.note.value().trim(), at = this.target;
    if (!body || !at || !this.pr) return;
    this.post("Draft comment", cx, async () => {
      let id = this.pending?.id;
      if (!id) id = (await gql(`mutation($pr:ID!,$c:GitObjectID!){ addPullRequestReview(input:{pullRequestId:$pr, commitOID:$c}){ pullRequestReview{ id } } }`,
        { pr: this.pr.id, c: this.pr.head })).addPullRequestReview.pullRequestReview.id;
      await gql(`mutation($id:ID!,$path:String!,$line:Int!,$side:DiffSide!,$body:String!){
        addPullRequestReviewThread(input:{pullRequestReviewId:$id, path:$path, line:$line, side:$side, body:$body}){ thread{ id } } }`,
        { id, path: at.path, line: at.line, side: at.side, body });
      this.note.set_value(""); this.target = null;
      return "Draft comment added";
    });
  }

  deleteDraft(c, cx) {
    this.post("Delete draft", cx, async () => {
      await gql(`mutation($id:ID!){ deletePullRequestReviewComment(input:{id:$id}){ clientMutationId } }`, { id: c.id });
      return "Draft deleted";
    });
  }

  submit(event, cx) {
    if (this.confirm !== event) { this.confirm = event; cx.notify(); return; }
    this.confirm = null;
    const body = this.summary.value().trim();
    this.post(EVENTS[event], cx, async () => {
      const vars = { e: event, b: body };
      if (this.pending) await gql(`mutation($id:ID!,$e:PullRequestReviewEvent!,$b:String!){
        submitPullRequestReview(input:{pullRequestReviewId:$id, event:$e, body:$b}){ clientMutationId } }`, { id: this.pending.id, ...vars });
      else await gql(`mutation($pr:ID!,$e:PullRequestReviewEvent!,$b:String!){
        addPullRequestReview(input:{pullRequestId:$pr, event:$e, body:$b}){ clientMutationId } }`, { pr: this.pr.id, ...vars });
      this.summary.set_value(""); this.reviewOpen = false;
      return `Review posted: ${EVENTS[event]}`;
    });
  }



  load(cx) {
    const { repo, number } = this.p;
    if (!repo || !number) { this.error = "No pull request given"; return; }
    this.loading = true; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const [r] = await Promise.all([
          exec("gh", ["pr", "diff", String(number), "-R", repo, "--color=never"], { timeout: 120000, on: where() }),
          this.loadPending().catch(() => {}), // drafts are extra; the diff still shows without them
        ]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        const path = this.files[this.pick]?.path;
        this.files = parse(r.stdout);
        this.pick = Math.max(0, this.files.findIndex((f) => f.path === path));
        this.error = this.files.length ? null : "This pull request has no changes";
      } catch (e) { this.error = String(e.message ?? e); }
      finally { this.loading = false; this.sel = null; cx.notify(); }
    });
  }

  // The picked file's rows wrapped at `cols` columns: lines per row and each row's top, cached per width.
  // Width of the split view's left half; the divider between the halves is draggable.
  leftW() { return Math.round(this.diffW * this.splitAt); }

  // Split: each half wraps at its own width. `cols` is the left (or only) side's, `colsR` the right's.
  layout(file) {
    const split = this.splitView, fit = (w, x0) => Math.max(20, Math.floor((w - x0 - 12) / this.cw));
    const cols = split ? fit(this.leftW(), SPLIT_X0) : fit(this.diffW, UNI_X0), colsR = split ? fit(this.diffW - this.leftW(), SPLIT_X0) : cols;
    const key = `${split}:${cols}:${colsR}`;
    if (file.lay?.key === key) return file.lay;
    const n = (s, c) => (s == null ? 1 : Math.max(1, Math.ceil(s.length / c)));
    const lines = (split ? file.split : file.rows).map((r) => split
      ? (r.left || r.right ? Math.max(n(sideText(r, "L"), cols), n(sideText(r, "R"), colsR)) : 1) : n(sideText(r, "U"), cols));
    const tops = []; let y = 0;
    for (const l of lines) { tops.push(y); y += l * ROW; }
    return (file.lay = { key, cols, colsR, lines, tops, sizes: lines.map((l) => l * ROW) });
  }

  // Pointer → { side, row, off }. Event positions are window px; rows and scroll are in written px.
  hit(e, file) {
    const lay = this.layout(file), zoom = settings().zoom ?? 1;
    const x = e.local_position.x / zoom, y = e.local_position.y / zoom + this.scroll.offset().y;
    let lo = 0, hi = lay.tops.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (lay.tops[m] <= y) lo = m; else hi = m - 1; }
    const line = Math.min(lay.lines[lo] - 1, Math.max(0, Math.floor((y - lay.tops[lo]) / ROW)));
    const half = this.leftW();
    const side = !this.splitView ? "U" : this.dragging ? this.sel.side : x < half ? "L" : "R";
    const x0 = this.splitView ? (side === "R" ? half : 0) + SPLIT_X0 : UNI_X0, cols = side === "R" ? lay.colsR : lay.cols;
    const col = Math.max(0, Math.min(cols, Math.round((x - x0) / this.cw)));
    return { side, row: lo, off: line * cols + col, inText: x >= x0 - 4 };
  }

  // The selection in reading order, or null when empty.
  range() {
    const s = this.sel;
    if (!s) return null;
    const [a, b] = s.a.row < s.b.row || (s.a.row === s.b.row && s.a.off <= s.b.off) ? [s.a, s.b] : [s.b, s.a];
    return a.row === b.row && a.off === b.off ? null : { side: s.side, a, b };
  }

  selectedText(file) {
    const r = this.range(), rows = this.splitView ? file.split : file.rows, out = [];
    if (!r) return "";
    for (let i = r.a.row; i <= r.b.row; i++) {
      const text = sideText(rows[i], r.side);
      if (text !== null) out.push(text.slice(i === r.a.row ? r.a.off : 0, i === r.b.row ? r.b.off : undefined));
    }
    return out.join("\n");
  }

  copy(cx) {
    const file = this.files[this.pick];
    if (!file || !this.range()) return;
    cx.write_to_clipboard(this.selectedText(file));
    notify({ title: "Copied", level: "success", timeout: 1200 });
  }

  resize(e, cx) {
    if (e.pressed_button !== "left" || !e.local_position || !this.diffW) return;
    const r = clampSplit(e.local_position.x / (settings().zoom ?? 1) / this.diffW);
    if (Math.abs(r - this.splitAt) * this.diffW < 1) return;
    this.splitAt = r; cx.notify();
  }

  // Press in the code starts a selection (2 clicks: word, 3: line); press on the line numbers picks the line to comment on.
  press(e, cx) {
    const file = this.files[this.pick];
    if (!file || !e.local_position) return;
    const h = this.hit(e, file);
    this.downInText = h.inText;
    if (!h.inText) return;
    this.keys.focus();
    const text = sideText((this.splitView ? file.split : file.rows)[h.row], h.side) ?? "";
    if (e.click_count >= 2) {
      let a = Math.min(h.off, text.length), b = a;
      if (e.click_count === 2) { while (a > 0 && /\w/.test(text[a - 1])) a--; while (b < text.length && /\w/.test(text[b])) b++; }
      else { a = 0; b = text.length; }
      this.sel = { side: h.side, a: { row: h.row, off: a }, b: { row: h.row, off: b } };
    } else if (e.modifiers?.shift && this.sel?.side === h.side) this.sel.b = { row: h.row, off: h.off };
    else { this.sel = { side: h.side, a: { row: h.row, off: h.off }, b: { row: h.row, off: h.off } }; this.dragging = true; }
    cx.notify();
  }

  drag(e, cx) {
    if (!this.dragging) return;
    if (e.pressed_button !== "left") { this.dragging = false; return; }
    const h = this.hit(e, this.files[this.pick]);
    if (h.row === this.sel.b.row && h.off === this.sel.b.off) return;
    this.sel.b = { row: h.row, off: h.off };
    cx.notify();
  }

  // A side's code wrapped at `cols`, the selected part shaded. `span` is [start, end) in the text, or null.
  code(text, cols, span, t) {
    const out = [];
    for (let s = 0; s === 0 || s < text.length; s += cols) {
      const chunk = text.slice(s, s + cols);
      const a = span ? Math.max(0, span[0] - s) : 0, b = span ? Math.min(chunk.length, span[1] - s) : 0;
      // A selection running past this line's end shades one cell, so empty lines show as selected.
      const tail = !!span && span[1] > s + chunk.length && span[0] <= s + chunk.length && s + cols >= text.length;
      out.push(h_flex().h(ROW).flex_none().whitespace_nowrap().overflow_hidden()
        .child(chunk.slice(0, b > a ? a : chunk.length))
        .when(b > a, (e) => e.child(div().bg(SELECT_BG).child(chunk.slice(a, b))).child(chunk.slice(b)))
        .when(tail, (e) => e.child(div().w(this.cw).h_full().bg(SELECT_BG))));
    }
    return v_flex().flex_1().min_w(0).cursor_text().children(out);
  }

  span(i, side) {
    const r = this.range();
    if (!r || r.side !== side || i < r.a.row || i > r.b.row) return null;
    return [i === r.a.row ? r.a.off : 0, i === r.b.row ? r.b.off : Infinity];
  }

  button(id, label, t, onClick) {
    return div().id(id).h(26).px(10).flex().items_center().rounded(6).text_size(12).cursor_pointer()
      .bg(t.raised).border_1().border_color(t.border).text_color(t.foreground).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => onClick(cx)).child(label);
  }

  // A line you can comment on: ▸ when picked, ● when it has a draft.
  // Starts a commentable line. Clicks come through the list's on_item_click (rows can't own handlers).
  line(side, n, t) {
    const path = this.files[this.pick]?.path;
    const picked = !!this.target && this.target.path === path && this.target.line === n && this.target.side === side;
    const drafted = !!this.pending?.comments.some((c) => c.path === path && c.line === n);
    return h_flex().cursor_pointer().hover((s) => s.bg(t.hover))
      .child(div().w(8).h(ROW).flex_none().text_color(t.accent).child(picked ? "▸" : drafted ? "●" : ""));
  }

  // A clicked row's commentable line. Split rows take the new side; `other` is the old one when it differs.
  clickRow(i, cx) {
    if (this.downInText) return;
    const file = this.files[this.pick];
    const r = (this.splitView ? file?.split : file?.rows)?.[i];
    if (!r) return;
    const at = (x, side) => x && { path: file.path, line: x.n, side };
    let target = null;
    if (this.splitView) {
      target = at(r.right, "RIGHT") ?? at(r.left, "LEFT");
      if (target && r.right && r.left?.kind === "-") target.other = at(r.left, "LEFT");
    } else if (r.kind === "+" || r.kind === " ") target = { path: file.path, line: r.b, side: "RIGHT" };
    else if (r.kind === "-") target = { path: file.path, line: r.a, side: "LEFT" };
    if (!target) return;
    this.target = target; this.note.focus(); cx.notify();
  }

  diffRow({ kind, a, b, text }, t, i) {
    if (kind === "@") return div().w_full().px(12).h(ROW).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
    const num = (n) => h_flex().w(38).h(ROW).flex_none().justify_end().text_color(t.dim).child(n === undefined ? "" : String(n));
    const row = kind === "+" || kind === "-" || kind === " "
      ? this.line(kind === "-" ? "LEFT" : "RIGHT", kind === "-" ? a : b, t) : h_flex();
    const cols = this.layout(this.files[this.pick]).cols;
    return row.w_full().flex_none().items_start().gap(8)
      .when(kind === "+", (e) => e.bg(t.ansi2 + "18")).when(kind === "-", (e) => e.bg(t.ansi1 + "18"))
      .child(num(a)).child(num(b))
      .child(h_flex().w(10).h(ROW).flex_none().text_color(kind === "+" ? t.ansi2 : kind === "-" ? t.ansi1 : t.dim).child(kind === " " ? "" : kind))
      .child(kind === "" ? div().flex_1().min_w(0).h(ROW).truncate().child(text) : this.code(sideText({ kind, text }, "U"), cols, this.span(i, "U"), t));
  }

  splitRow(r, t, i) {
    if (!r.left && !r.right) return this.diffRow(r, t, i);
    const lay = this.layout(this.files[this.pick]), leftW = this.leftW();
    const half = (side, edge) => {
      const cols = edge ? lay.cols : lay.colsR;
      const el = (side ? this.line(edge ? "LEFT" : "RIGHT", side.n, t) : h_flex())
        .when(edge, (e) => e.w(leftW).flex_none()).when(!edge, (e) => e.flex_1()).min_w(0).min_h(ROW).items_start().gap(8).when(edge, (e) => e.border_r(1).border_color(t.border));
      if (!side) return el.bg(t.raised + "80");
      return el.when(side.kind === "+", (e) => e.bg(t.ansi2 + "18")).when(side.kind === "-", (e) => e.bg(t.ansi1 + "18"))
        .child(h_flex().w(38).h(ROW).flex_none().justify_end().text_color(t.dim).child(String(side.n)))
        .child(h_flex().w(10).h(ROW).flex_none().text_color(side.kind === "+" ? t.ansi2 : t.ansi1).child(side.kind === " " ? "" : side.kind))
        .child(this.code(sideText(r, edge ? "L" : "R"), cols, this.span(i, edge ? "L" : "R"), t));
    };
    // Long lines wrap, so a row is as tall as its longer half (layout() gives the list that height).
    return h_flex().w_full().flex_none().items_stretch().child(half(r.left, true)).child(half(r.right, false));
  }

  composer(t) {
    const at = this.target;
    return v_flex().flex_none().p(10).gap(6).border_t(1).border_color(t.border).bg(t.raised)
      .child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().child(`Draft on ${at.path.split("/").pop()}:${at.line} (${at.side === "LEFT" ? "old" : "new"} side)`))
        .when(!!at.other, (e) => e.child(this.button("note-side", at.side === "LEFT" ? "New side" : "Old side", t, (cx) => {
          const { other, ...cur } = at; this.target = { ...other, other: cur }; cx.notify();
        })))
        .child(this.button("note-cancel", "Cancel", t, (cx) => { this.target = null; cx.notify(); }))
        .child(this.button("note-add", this.posting === "Draft comment" ? "Adding…" : "Add draft", t, (cx) => this.addDraft(cx))))
      .child(Textarea.new(this.note).w_full().h(84).text_size(12.5));
  }

  reviewPanel(t) {
    const drafts = this.pending?.comments ?? [];
    const submit = (event) => this.button(`rv-${event}`, this.confirm === event ? `Post ${EVENTS[event]}?` : EVENTS[event], t, (cx) => this.submit(event, cx));
    return v_flex().flex_none().max_h(320).p(10).gap(6).border_t(1).border_color(t.border).bg(t.raised)
      .child(div().text_size(11.5).text_color(t.dim).child(drafts.length
        ? `${drafts.length} draft comment${drafts.length > 1 ? "s" : ""} go out with the review`
        : "No draft comments. Click a line in the diff to add one."))
      .child(v_flex().id("rv-drafts").max_h(110).overflow_y_scroll().gap(2).children(drafts.map((c) =>
        h_flex().gap(6).items_center().text_size(11.5)
          .child(div().flex_none().text_color(t.muted).child(`${c.path.split("/").pop()}:${c.line}`))
          .child(div().flex_1().min_w(0).truncate().child(c.body.replace(/\s+/g, " ")))
          .child(this.button(`rv-del-${c.id}`, "×", t, (cx) => this.deleteDraft(c, cx))))))
      .child(Textarea.new(this.summary).w_full().h(64).text_size(12.5))
      .child(h_flex().gap(6).justify_end()
        .when(!!this.posting, (e) => e.child(div().text_size(11.5).text_color(t.dim).child(`${this.posting}…`)))
        .child(submit("COMMENT"))
        .when(!this.pr?.mine, (e) => e.child(submit("REQUEST_CHANGES")).child(submit("APPROVE"))));
  }

  setView(split, cx) {
    this.splitView = split; this.sel = null;
    try { localStorage.setItem("view", split ? "split" : "unified"); } catch {}
    cx.notify();
  }

  render(cx) {
    const t = theme(), p = this.p, file = this.files[this.pick];
    const add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const step = (d) => (cx) => { if (!this.files.length) return; this.pick = (this.pick + d + this.files.length) % this.files.length; this.sel = null; cx.notify(); };

    const header = h_flex().flex_none().px(12).py(6).gap(8).items_center().border_b(1).border_color(t.border)
      .child(v_flex().flex_1().min_w(0)
        .child(div().font_semibold().text_size(12.5).truncate().child(p.title ?? "Pull request"))
        .child(h_flex().gap(6).text_size(11).text_color(t.dim)
          .child(`${p.repo?.split("/").pop() ?? ""}#${p.number ?? ""} · ${this.files.length} files`)
          .child(div().text_color(t.ansi2).child(`+${add}`)).child(div().text_color(t.ansi1).child(`−${del}`))))
      .child(this.button("pr-review", `Review${this.pending ? ` (${this.pending.comments.length})` : ""}`, t,
        (cx) => { this.reviewOpen = !this.reviewOpen; this.confirm = null; cx.notify(); }))
      .child(this.button("pr-refresh", this.loading ? "Loading…" : "Refresh", t, (cx) => this.load(cx)))
      .child(this.button("pr-open", "GitHub", t, (cx) => cx.spawn(async () => { await openUrl(p.url); })))
      .child(p.full
        ? this.button("pr-hide", "Hide  ⌘`", t, () => showFull(false))
        : this.button("pr-expand", "Expand  ⌘`", t, () => openFull({ repo: p.repo, number: p.number, title: p.title, url: p.url })));

    const fileList = div().w(210).h_full().flex_none().relative().border_r(1).border_color(t.border)
      .child(v_flex().id("pr-files").absolute().inset_0().overflow_y_scroll().p(6).children(this.files.map((f, i) => {
        const parts = f.path.split("/"), name = parts.pop();
        const color = f.status === "A" ? t.ansi2 : f.status === "D" ? t.ansi1 : f.status === "R" ? t.accent : t.blocked;
        return v_flex().id(`pr-file-${i}`).flex_none().px(8).py(4).rounded(7).cursor_pointer()
          .when(i === this.pick, (e) => e.bg(t.selected)).hover((s) => s.bg(i === this.pick ? t.selected : t.hover))
          .on_click((_e, cx) => { this.pick = i; this.sel = null; cx.notify(); })
          .child(h_flex().gap(7).items_center()
            .child(div().w(12).flex_none().text_size(11).text_color(color).child(f.status))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(name))
            .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`)))
            .when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`))))
          .when(parts.length > 0, (e) => e.child(div().pl(19).text_size(10.5).text_color(t.dim).truncate().child(parts.join("/"))));
      })))
      .child(Scrollbar.vertical("pr-files").absolute().inset_0());

    const split = this.splitView, rows = (split ? file?.split : file?.rows) ?? [];
    const draw = (r, i) => split ? this.splitRow(r, t, i) : this.diffRow(r, t, i), list_id = `pr-diff-${split ? "s" : "u"}-${this.pick}`;
    const zoom = settings().zoom ?? 1, sizes = file && this.diffW ? this.layout(file).sizes : ROW;
    const diff = div().id("pr-diff").flex_1().min_w(0).h_full().relative()
      .font_family(settings().font_family ?? "JetBrains Mono").text_size(11.5)
      .on_size_change((s, cx) => { const w = s.width / zoom; if (Math.abs(w - this.diffW) > 0.5) { this.diffW = w; cx.notify(); } })
      .track_focus(this.keys)
      .on_key_down((e, cx) => {
        if (e.keystroke === "cmd-c" && this.range()) { this.copy(cx); cx.stop_propagation(); }
        else if (e.keystroke === "escape" && this.sel) { this.sel = null; cx.notify(); cx.stop_propagation(); }
      })
      .on_mouse_down("left", (e, cx) => this.press(e, cx))
      .on_window_mouse_move((e, cx) => this.resizing ? this.resize(e, cx) : this.drag(e, cx))
      .on_window_mouse_up("left", () => {
        this.dragging = false;
        if (this.resizing) { this.resizing = false; try { localStorage.setItem("split-at", String(this.splitAt)); } catch {} }
      })
      // Measures one character of the code font, so wrapping and the pointer agree with what's drawn.
      .child(h_flex().absolute().top(0).left(0).h(0).overflow_hidden()
        .child(div().id("pr-cw").flex_none().whitespace_nowrap().child("0".repeat(100))
          .on_size_change((s, cx) => { const w = s.width / zoom / 100; if (w > 0 && Math.abs(w - this.cw) > 0.005) { this.cw = w; cx.notify(); } })))
      .when(!!file && this.diffW > 0, (e) => e.child(v_virtual_list(list_id, rows.length, sizes, (i) => String(i),
          (range) => rows.slice(range.start, range.end).map((r, j) => draw(r, range.start + j)))
        .track_scroll(this.scroll).on_item_click((key, cx) => this.clickRow(Number(key), cx)).size_full()))
      .child(Scrollbar.vertical(list_id).absolute().inset_0())
      // The split divider: drag to widen a half, double-click for 50/50.
      .when(split && !!file && this.diffW > 0, (e) => e.child(div().id("pr-divider").absolute().top(0).bottom(0).left(this.leftW() - 3).w(7)
        .cursor_col_resize().when(this.resizing, (s) => s.bg(t.accent + "66")).hover((s) => s.bg(t.accent + "44"))
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          if (e.click_count >= 2) { this.splitAt = 0.5; try { localStorage.setItem("split-at", "0.5"); } catch {} }
          else this.resizing = true;
          cx.notify();
        })));

    const bar = h_flex().h(34).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
      .child(div().id("pr-files-toggle").flex_1().min_w(0).h(26).px(8).flex().items_center().gap(6).rounded(6).cursor_pointer()
        .bg(this.showFiles ? t.selected : t.raised).border_1().border_color(t.border).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.showFiles = !this.showFiles;
          try { localStorage.setItem("files", this.showFiles ? "shown" : "hidden"); } catch {}
          cx.notify();
        })
        .child(svg(`mods/files/chevron-${this.showFiles ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(`${this.pick + 1}/${this.files.length}`))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(file?.path ?? "")))
      .when(!!this.range(), (e) => e.child(this.button("pr-copy", "Copy  ⌘C", t, (cx) => this.copy(cx))))
      .child(this.button("pr-view", split ? "Unified" : "Split", t, (cx) => this.setView(!split, cx)))
      .child(this.button("pr-prev", "↑", t, step(-1)))
      .child(this.button("pr-next", "↓", t, step(1)));

    const body = this.error || (this.loading && !this.files.length)
      ? div().flex_1().p(16).text_color(this.error ? t.ansi1 : t.dim).child(this.error ?? "Loading diff…")
      : v_flex().flex_1().min_h(0).child(bar)
        .child(h_flex().flex_1().min_h(0).when(this.showFiles, (e) => e.child(fileList)).child(diff))
        .when(!!this.target, (e) => e.child(this.composer(t)))
        .when(this.reviewOpen, (e) => e.child(this.reviewPanel(t)));

    return v_flex().id("github-pr-diff").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .child(header).child(body);
  }
}
