// One pull request's diff, shown inside the GitHub panel by main.js: cx.new(PrDiff, { repo, number, title, url }).
// The file list sits left of the diff and collapses; the bar's file button toggles it.
// Expand shows the PR in the full-size modal (main.js with props { full }); cmd-` hides and shows it, state kept.
// Review: click a line number to write a draft comment (your pending GitHub review); Review posts it.
// Review threads sit under their lines, as on GitHub: everyone's comments, your drafts, a reply box.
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

const THREADS_Q = `query($o:String!,$r:String!,$n:Int!){ viewer{login} repository(owner:$o,name:$r){ pullRequest(number:$n){
  id headRefOid author{login} reviews(states:PENDING,first:1){ nodes{ id } }
  files(first:100){ nodes{ path viewerViewedState } }
  reviewThreads(first:100){ nodes{ id isResolved path line diffSide
    comments(first:50){ nodes{ id databaseId body createdAt state author{login} } } } } } } }`;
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
const LIST_W = 210, clampList = (w) => Math.round(Math.min(520, Math.max(140, w)));
// Selected code: the blue the terminal selection uses (the theme's own selection color is too faint on the tinted rows).
const SELECT_BG = "#67a5e8";

// The selectable text of a row on one side: "U" unified, "L"/"R" the split halves. null where there is none.
function sideText(r, side) {
  const s = side === "U" ? (["+", "-", " "].includes(r?.kind) ? r : null) : side === "L" ? r?.left : r?.right;
  return s ? (s.text === " " ? "" : s.text) : null;
}

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// Comment text wrapped at `cols` columns, on spaces where it can.
function wrap(text, cols) {
  const out = [];
  for (const para of untab(text.replace(/\r/g, "")).split("\n")) {
    let line = "";
    for (const word of para.split(" ")) {
      for (let w = word; ; ) {
        const next = line ? `${line} ${w}` : w;
        if (next.length <= cols) { line = next; break; }
        if (line) { out.push(line); line = ""; continue; }
        out.push(w.slice(0, cols)); w = w.slice(cols);
        if (!w) break;
      }
    }
    out.push(line);
  }
  while (out.length > 1 && out[out.length - 1] === "") out.pop();
  return out;
}

const ago = (iso) => {
  const m = Math.max(0, (Date.now() - Date.parse(iso)) / 60000);
  return m < 1 ? "now" : m < 60 ? `${Math.floor(m)}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
};

// Inline boxes (threads, the comment box) draw in the code font, so their wrapped height is known before drawing.
const PAD = 8, BOX_GAP = 4, NOTE_H = 84, BTN_H = 26;
const COMPOSE_H = PAD + ROW + 6 + NOTE_H + 6 + BTN_H + PAD;
// The comment box's buttons, right to left: [id, label, width].
// "Add draft" is the default (⌘↩ too). "Comment now" posts at once, and only shows with no review in progress:
// GitHub refuses a single comment or reply while you have a pending review, and its own page hides them then too.
const COMPOSE_BTNS = [["add", "Add draft", 92], ["now", "Comment now", 106], ["cancel", "Cancel", 72], ["side", null, 84]];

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

// Build order: a file comes after the changed files it imports, so services and queries lead and the
// components that use them follow, as you'd write it. Imports are read from each file's text at the PR's head.
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;
const NEW_IMPORT = /\bfrom\s*["']|^\s*import\b|\brequire\s*\(/;
const TEST = /(?:^|\/)(?:__tests__|tests?)\/|[.-](?:test|spec)\.[^/]+$/;
const stem = (p) => p.replace(/\.(?:[cm]?[jt]sx?|json|s?css|vue|svelte)$/, "").replace(/\/index$/, "");
function norm(path) {
  const out = [];
  for (const s of path.split("/")) { if (s === "..") out.pop(); else if (s && s !== ".") out.push(s); }
  return out.join("/");
}
// `texts` maps path to file text. Test files all go last. Ties go to a file that uses the one just placed,
// then to fewer added import lines, then to path order. An import cycle takes the least-blocked file.
export function buildOrder(files, texts) {
  const stems = files.map((f) => stem(f.path));
  const deps = files.map((f, i) => {
    const dir = f.path.split("/").slice(0, -1).join("/"), set = new Set();
    for (const [, spec] of (texts[f.path] ?? "").matchAll(IMPORT_RE)) {
      const rel = spec.startsWith("."), want = stem(rel ? norm(`${dir}/${spec}`) : spec.replace(/^[@~#]\//, ""));
      stems.forEach((s, j) => { if (j !== i && (s === want || (!rel && s.endsWith("/" + want)))) set.add(j); });
    }
    return set;
  });
  const fresh = files.map((f) => f.rows.filter((r) => r.kind === "+" && NEW_IMPORT.test(r.text)).length);
  const left = new Set(files.keys()), out = [];
  while (left.size) {
    const last = out.at(-1), blocked = (i) => [...deps[i]].filter((j) => left.has(j)).length;
    const key = (i) => [TEST.test(files[i].path) ? 1 : 0, blocked(i), last != null && deps[i].has(last) ? 0 : 1, fresh[i], i];
    const best = [...left].map((i) => key(i)).sort((x, y) => { for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return x[k] - y[k]; return 0; })[0].at(-1);
    left.delete(best); out.push(best);
  }
  return out.map((i) => files[i]);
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
    try { this.order = localStorage.getItem("order") === "deps" ? "deps" : "path"; } catch { this.order = "path"; }
    this.raw = []; this.texts = null; this.sorting = false;
    this.files = []; this.pick = 0; this.error = null; this.loading = false;
    try { this.splitView = localStorage.getItem("view") !== "unified"; } catch { this.splitView = true; }
    // Text selection is drawn here, not by GPUI: rows in a virtual list can't hold one. Lines wrap at a
    // column count from the measured character width, so a pointer maps to a row and character.
    this.cw = 6.9; this.diffW = 0; this.sel = null; this.dragging = false; this.downInText = false; this.resizing = false;
    try { this.listW = clampList(Number(localStorage.getItem("files-w")) || LIST_W); } catch { this.listW = LIST_W; }
    this.resizingList = false;
    try { this.splitAt = clampSplit(Number(localStorage.getItem("split-at")) || 0.5); } catch { this.splitAt = 0.5; }
    this.scroll = VirtualListScrollHandle.new(); this.keys = cx.focus_handle();
    this.pr = null; this.pending = null; this.threads = []; this.viewed = new Set(); this.opened = new Set(); this.ver = 0; this.target = null; this.reviewOpen = false; this.confirm = null; this.posting = null;
    this.note = TextareaState.new({ placeholder: "Leave a comment (⌘↩ adds the draft, Esc cancels)", rows: 4 });
    this.note.on("submit", (e, cx) => { if (e.secondary) this.addDraft(cx); });
    this.summary = TextareaState.new({ placeholder: "Review summary (optional when you have draft comments)", rows: 3 });
    this.load(cx);
  }

  async loadPending() {
    const [owner, name] = this.p.repo.split("/");
    const d = await gql(THREADS_Q, { o: owner, r: name, n: Number(this.p.number) });
    const pr = d.repository.pullRequest, review = pr.reviews.nodes[0];
    this.pr = { id: pr.id, head: pr.headRefOid, mine: pr.author?.login === d.viewer.login, me: d.viewer.login };
    // Threads on a line of the current diff. Outdated ones (no line now) stay on GitHub, as its Files tab does.
    this.threads = pr.reviewThreads.nodes.filter((th) => th.line != null && th.comments.nodes.length)
      .map((th) => ({ id: th.id, path: th.path, line: th.line, side: th.diffSide, resolved: th.isResolved, comments: th.comments.nodes }));
    const drafts = this.threads.flatMap((th) => th.comments.filter((c) => c.state === "PENDING").map((c) => ({ ...c, path: th.path, line: th.line, thread: th.id })));
    this.pending = review ? { id: review.id, comments: drafts } : null;
    // GitHub's own "Viewed" ticks. A file that changed since you ticked it comes back unticked (DISMISSED).
    // shortcut: only the first 100 files' ticks load, page through files if PRs that big need them.
    this.viewed = new Set(pr.files.nodes.filter((f) => f.viewerViewedState === "VIEWED").map((f) => f.path));
    this.ver++;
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
      if (at.reply) await gql(`mutation($id:ID!,$th:ID!,$body:String!){
        addPullRequestReviewThreadReply(input:{pullRequestReviewId:$id, pullRequestReviewThreadId:$th, body:$body}){ comment{ id } } }`,
        { id, th: at.reply, body });
      else await gql(`mutation($id:ID!,$path:String!,$line:Int!,$side:DiffSide!,$body:String!){
        addPullRequestReviewThread(input:{pullRequestReviewId:$id, path:$path, line:$line, side:$side, body:$body}){ thread{ id } } }`,
        { id, path: at.path, line: at.line, side: at.side, body });
      this.note.set_value(""); this.setTarget(null);
      return at.reply ? "Draft reply added" : "Draft comment added";
    });
  }

  // Posts the comment box's text at once, as GitHub's "Add single comment" does. REST, because GraphQL puts a new
  // comment into your pending review. GitHub refuses it while you have a pending review, so the button hides then.
  commentNow(cx) {
    const body = this.note.value().trim(), at = this.target;
    if (!body || !at || !this.pr) return;
    const base = `repos/${this.p.repo}/pulls/${this.p.number}/comments`;
    this.post("Comment", cx, async () => {
      const first = at.reply && this.threads.find((th) => th.id === at.reply)?.comments[0];
      const args = first ? ["api", "-X", "POST", `${base}/${first.databaseId}/replies`, "-f", `body=${body}`]
        : ["api", "-X", "POST", base, "-f", `body=${body}`, "-f", `commit_id=${this.pr.head}`, "-f", `path=${at.path}`, "-F", `line=${at.line}`, "-f", `side=${at.side}`];
      const r = await exec("gh", args, { timeout: 60000, on: where() });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      this.note.set_value(""); this.setTarget(null);
      return "Comment posted";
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
        this.raw = parse(r.stdout); this.texts = null;
        await this.sortFiles(cx);
        this.error = this.raw.length ? null : "This pull request has no changes";
      } catch (e) { this.error = String(e.message ?? e); }
      finally { this.loading = false; this.sel = null; cx.notify(); }
    });
  }

  // Ticks or unticks a file as viewed on GitHub; the tick shows at once and comes back off if GitHub refuses.
  toggleViewed(path, cx) {
    if (!this.pr) return;
    const on = !this.viewed.has(path);
    on ? this.viewed.add(path) : this.viewed.delete(path);
    cx.notify();
    cx.spawn(async (cx) => {
      const m = on ? "markFileAsViewed" : "unmarkFileAsViewed";
      try { await gql(`mutation($id:ID!,$p:String!){ ${m}(input:{pullRequestId:$id,path:$p}){ clientMutationId } }`, { id: this.pr.id, p: path }); }
      catch (e) {
        on ? this.viewed.delete(path) : this.viewed.add(path);
        notify({ title: "Couldn't update Viewed", body: String(e.message ?? e), level: "error" });
        cx.notify();
      }
    });
  }

  // Puts the files in the chosen order and keeps the picked one. Dependency order reads the files' text once per load.
  async sortFiles(cx) {
    if (this.order === "deps" && !this.texts && this.pr?.head) {
      this.sorting = true; cx.notify();
      this.texts = await this.loadTexts().catch(() => ({})); // unreadable text just means fewer known imports
      this.sorting = false;
    }
    const path = this.files[this.pick]?.path;
    this.files = this.order === "deps" && this.texts ? buildOrder(this.raw, this.texts) : this.raw;
    this.pick = Math.max(0, this.files.findIndex((f) => f.path === path));
    this.sel = null; cx.notify();
  }

  // Each changed file's text at the PR's head, 50 files per GraphQL query.
  async loadTexts() {
    const [o, r] = this.p.repo.split("/"), texts = {};
    const files = this.raw.filter((f) => f.status !== "D" && !f.binary);
    for (let i = 0; i < files.length; i += 50) {
      const part = files.slice(i, i + 50), vars = { o, r };
      part.forEach((f, k) => { vars[`e${k}`] = `${this.pr.head}:${f.path}`; });
      const d = await gql(`query($o:String!,$r:String!${part.map((_, k) => `,$e${k}:String!`).join("")}){ repository(owner:$o,name:$r){ ${
        part.map((_, k) => `f${k}:object(expression:$e${k}){ ... on Blob{ text } }`).join(" ")} } }`, vars);
      part.forEach((f, k) => { texts[f.path] = d.repository[`f${k}`]?.text ?? ""; });
    }
    return texts;
  }

  // The picked file's rows wrapped at `cols` columns: lines per row and each row's top, cached per width.
  // Width of the split view's left half; the divider between the halves is draggable.
  leftW() { return Math.round(this.diffW * this.splitAt); }

  // Split: each half wraps at its own width. `cols` is the left (or only) side's, `colsR` the right's.
  layout(file) {
    const split = this.splitView, fit = (w, x0) => Math.max(20, Math.floor((w - x0 - 12) / this.cw));
    const cols = split ? fit(this.leftW(), SPLIT_X0) : fit(this.diffW, UNI_X0), colsR = split ? fit(this.diffW - this.leftW(), SPLIT_X0) : cols;
    const boxL = this.boxCols("LEFT"), boxR = this.boxCols("RIGHT");
    const key = `${split}:${cols}:${colsR}:${boxL}:${boxR}:${this.ver}`;
    if (file.lay?.key === key) return file.lay;
    const n = (s, c) => (s == null ? 1 : Math.max(1, Math.ceil(s.length / c)));
    // List items: every diff row, each followed by the thread boxes on its lines and the comment box when it's open there.
    const byLine = new Map(), at = this.target, items = [];
    for (const th of this.threads) if (th.path === file.path) {
      const k = `${th.side}:${th.line}`;
      byLine.set(k, [...(byLine.get(k) ?? []), th]);
    }
    (split ? file.split : file.rows).forEach((r, i) => {
      const lines = split ? (r.left || r.right ? Math.max(n(sideText(r, "L"), cols), n(sideText(r, "R"), colsR)) : 1) : n(sideText(r, "U"), cols);
      items.push({ kind: "row", key: `r${i}`, i, lines, size: lines * ROW });
      const sides = split ? [[r.left?.n, "LEFT"], [r.right?.n, "RIGHT"]]
        : r.kind === "-" ? [[r.a, "LEFT"]] : r.kind === "+" ? [[r.b, "RIGHT"]] : r.kind === " " ? [[r.a, "LEFT"], [r.b, "RIGHT"]] : [];
      for (const [line, side] of sides) {
        if (line == null) continue;
        const compose = { kind: "compose", key: "compose", i, side, size: 2 * BOX_GAP + COMPOSE_H + 2 };
        for (const th of byLine.get(`${side}:${line}`) ?? []) {
          const tl = this.threadLines(th, side === "LEFT" ? boxL : boxR);
          items.push({ kind: "thread", key: `t${th.id}`, i, side, th, lines: tl, size: 2 * (BOX_GAP + PAD) + 2 + tl.length * ROW });
          if (at?.reply === th.id) items.push(compose);
        }
        if (at && !at.reply && at.path === file.path && at.side === side && at.line === line) items.push(compose);
      }
    });
    const tops = []; let y = 0;
    for (const it of items) { tops.push(y); y += it.size; }
    return (file.lay = { key, cols, colsR, items, tops, sizes: items.map((it) => it.size) });
  }

  // Where a side's inline boxes go, as [x, width]: the side's half in split view, the whole width in unified.
  region(side) {
    if (!this.splitView) return [0, this.diffW];
    const l = this.leftW();
    return side === "LEFT" ? [0, l] : [l, this.diffW - l];
  }

  // Columns of text in a box: its margin 8, border 1 and padding 10 on each side.
  boxCols(side) { return Math.max(20, Math.floor((this.region(side)[1] - 38) / this.cw)); }

  // A thread box's lines, each ROW tall. A resolved thread is one folded line until clicked.
  threadLines(th, cols) {
    const c0 = th.comments[0], who = (c) => c.author?.login ?? "ghost";
    if (th.resolved && !this.opened.has(th.id))
      return [{ type: "fold", text: `▸ Resolved · ${th.comments.length} comment${th.comments.length > 1 ? "s" : ""} · ${who(c0)}: ${c0.body.replace(/\s+/g, " ")}` }];
    const out = th.resolved ? [{ type: "fold", text: "▾ Resolved" }] : [];
    th.comments.forEach((c, k) => {
      if (k) out.push({ type: "gap" });
      out.push({ type: "head", c });
      for (const text of wrap(c.body, cols)) out.push({ type: "body", text });
    });
    if (this.target?.reply !== th.id) out.push({ type: "reply" });
    return out;
  }

  setTarget(target) { this.target = target; this.ver++; if (target) this.note.focus(); }

  // Pointer → { side, row, off }. Event positions are window px; rows and scroll are in written px.
  hit(e, file) {
    const lay = this.layout(file), zoom = settings().zoom ?? 1;
    const x = e.local_position.x / zoom, y = e.local_position.y / zoom + this.scroll.offset().y;
    let lo = 0, hi = lay.tops.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (lay.tops[m] <= y) lo = m; else hi = m - 1; }
    const it = lay.items[lo], half = this.leftW();
    const side = !this.splitView ? "U" : this.dragging ? this.sel.side : x < half ? "L" : "R";
    // An inline box: no text to select; a drag over it ends at the end of the row above.
    if (it.kind !== "row") return { side, row: it.i, off: Infinity, inText: false, item: it, x, y: y - lay.tops[lo] };
    const line = Math.min(it.lines - 1, Math.max(0, Math.floor((y - lay.tops[lo]) / ROW)));
    const x0 = this.splitView ? (side === "R" ? half : 0) + SPLIT_X0 : UNI_X0, cols = side === "R" ? lay.colsR : lay.cols;
    const col = Math.max(0, Math.min(cols, Math.round((x - x0) / this.cw)));
    return { side, row: it.i, off: line * cols + col, inText: x >= x0 - 4 };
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
    this.downInText = h.inText || !!h.item;
    if (h.item) return this.boxClick(h, cx);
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

  // The comment box's buttons for now, right to left.
  composeBtns() {
    return COMPOSE_BTNS.filter(([id]) => (id !== "side" || !!this.target?.other) && (id !== "now" || !this.pending));
  }

  // A press in an inline box. Its parts can't have handlers (list rows can't), so the press is placed by position.
  boxClick(h, cx) {
    const it = h.item, [x0, w] = this.region(it.side), right = x0 + w - 19;
    const k = Math.floor((h.y - BOX_GAP - 1 - PAD) / ROW);
    if (it.kind === "thread") {
      const l = it.lines[k], th = it.th;
      if (!l) return;
      if (l.type === "fold") { if (this.opened.has(th.id)) this.opened.delete(th.id); else this.opened.add(th.id); this.ver++; }
      else if (l.type === "reply") this.setTarget({ reply: th.id, path: th.path, line: th.line, side: th.side });
      else if (l.type === "head" && l.c.state === "PENDING" && h.x >= right - 8 * this.cw) return this.deleteDraft(l.c, cx);
      else return;
      cx.notify(); return;
    }
    const top = BOX_GAP + 1 + PAD + ROW + 6 + NOTE_H + 6;
    if (h.y < top || h.y > top + BTN_H) return;
    let x = right;
    for (const [id, , width] of this.composeBtns()) {
      if (h.x >= x - width && h.x <= x) {
        if (id === "add") this.addDraft(cx);
        else if (id === "now") this.commentNow(cx);
        else if (id === "cancel") this.setTarget(null);
        else { const { other, ...cur } = this.target; this.setTarget({ ...other, other: cur }); }
        cx.notify(); return;
      }
      x -= width + 6;
    }
  }

  // The frame every inline box sits in: under its side, as wide as that side less a margin.
  boxFrame(it, t, accent) {
    const [x0, w] = this.region(it.side);
    return [h_flex().w_full().h(it.size).flex_none().py(BOX_GAP).pl(x0 + 8),
      v_flex().w(w - 16).h_full().flex_none().px(10).py(PAD).rounded(6).border_1().border_color(accent).bg(t.raised)];
  }

  threadBox(it, t) {
    const th = it.th, [outer, box] = this.boxFrame(it, t, th.resolved ? t.border : t.accent + "88");
    const line = (l) => {
      const row = h_flex().h(ROW).flex_none().items_center().gap(8).whitespace_nowrap().overflow_hidden();
      if (l.type === "gap") return row;
      if (l.type === "fold") return row.text_color(t.dim).child(div().flex_1().min_w(0).truncate().child(l.text));
      if (l.type === "body") return row.child(l.text);
      if (l.type === "reply") return row.child(div().flex_1().h(ROW - 2).px(6).flex().items_center().rounded(4)
        .border_1().border_color(t.border).bg(t.background).text_color(t.dim).cursor_text().child("Reply…"));
      const c = l.c, draft = c.state === "PENDING";
      return row.child(div().font_semibold().child(c.author?.login ?? "ghost"))
        .child(div().text_color(t.dim).child(ago(c.createdAt)))
        .when(draft, (e) => e.child(div().px(4).rounded(3).border_1().border_color(t.accent).text_color(t.accent).child("Pending")))
        .child(div().flex_1())
        .when(draft, (e) => e.child(div().text_color(t.ansi1).cursor_pointer().child("Delete")));
    };
    return outer.child(box.children(it.lines.map(line)));
  }

  composeBox(it, t) {
    const at = this.target, [outer, box] = this.boxFrame(it, t, t.accent);
    const label = (at.reply ? "Reply to this thread" : `Comment on line ${at.line} (${at.side === "LEFT" ? "old" : "new"} side)`)
      + (this.pending ? " · goes into your review in progress" : "");
    const btns = this.composeBtns().reverse().map(([id, text, width]) => {
      const add = id === "add";
      return div().w(width).h(BTN_H).flex_none().flex().items_center().justify_center().rounded(6).border_1().cursor_pointer()
        .border_color(add ? t.accent : t.border).bg(add ? t.accent : t.background).text_color(add ? t.background : t.foreground)
        .child(add && this.posting === "Draft comment" ? "Adding…" : id === "now" && this.posting === "Comment" ? "Posting…" : text ?? (at.side === "LEFT" ? "New side" : "Old side"));
    });
    return outer.child(box
      .child(div().h(ROW).flex_none().text_color(t.dim).truncate().child(label))
      .child(div().h(6).flex_none())
      .child(div().h(NOTE_H).flex_none().rounded(6).border_1().border_color(t.border).bg(t.background).overflow_hidden()
        .child(Textarea.new(this.note).size_full().text_size(12.5)))
      .child(div().h(6).flex_none())
      .child(h_flex().h(BTN_H).flex_none().gap(6).justify_end().children(btns)));
  }

  // The Viewed tick box; its click doesn't pick the file.
  tick(id, path, t) {
    const on = this.viewed.has(path);
    return div().id(id).size(14).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
      .border_1().border_color(on ? t.ansi2 : t.border).bg(on ? t.ansi2 : t.raised).text_color(t.background).text_size(10)
      .hover((s) => s.border_color(t.ansi2))
      .on_click((_e, cx) => { cx.stop_propagation(); this.toggleViewed(path, cx); })
      .when(on, (e) => e.child("✓"));
  }

  button(id, label, t, onClick, { solid = false } = {}) {
    return div().id(id).h(26).px(10).flex().items_center().rounded(6).text_size(12).cursor_pointer()
      .bg(solid ? t.accent : t.raised).border_1().border_color(solid ? t.accent : t.border).text_color(solid ? t.background : t.foreground)
      .hover((s) => s.opacity(0.85))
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
  clickRow(key, cx) {
    if (this.downInText || !key.startsWith("r")) return;
    const i = Number(key.slice(1));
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
    this.setTarget(target); cx.notify();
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

  reviewPanel(t) {
    const drafts = this.pending?.comments ?? [];
    const submit = (event) => this.button(`rv-${event}`, this.confirm === event ? `Post ${EVENTS[event]}?` : EVENTS[event], t, (cx) => this.submit(event, cx),
      { solid: event === "COMMENT" });
    return v_flex().flex_none().max_h(320).p(10).gap(6).border_t(1).border_color(t.border).bg(t.raised)
      .child(div().text_size(11.5).text_color(t.dim).child(drafts.length
        ? `Finish your review: ${drafts.length === 1 ? "1 draft comment goes" : `${drafts.length} draft comments go`} out with it. Pick how to post it.`
        : "No draft comments. Click a line in the diff to add one."))
      .child(v_flex().id("rv-drafts").max_h(110).overflow_y_scroll().gap(2).children(drafts.map((c) =>
        h_flex().id(`rv-draft-${c.id}`).gap(6).items_center().text_size(11.5).px(4).rounded(5).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.showDraft(c, cx))
          .child(div().flex_none().text_color(t.accent).child(`${c.path.split("/").pop()}:${c.line}`))
          .child(div().flex_1().min_w(0).truncate().child(c.body.replace(/\s+/g, " ")))
          .child(this.button(`rv-del-${c.id}`, "×", t, (cx) => { cx.stop_propagation(); this.deleteDraft(c, cx); })))))
      .child(div().h(64).flex_none().rounded(6).border_1().border_color(t.border).bg(t.background).overflow_hidden()
        .child(Textarea.new(this.summary).size_full().text_size(12.5)))
      .child(h_flex().gap(6).justify_end()
        .when(!!this.posting, (e) => e.child(div().text_size(11.5).text_color(t.dim).child(`${this.posting}…`)))
        .child(submit("COMMENT"))
        .when(!this.pr?.mine, (e) => e.child(submit("REQUEST_CHANGES")).child(submit("APPROVE"))));
  }

  // Shows a draft's thread in the diff: picks its file and scrolls its comment box to the middle.
  showDraft(c, cx) {
    const i = this.files.findIndex((f) => f.path === c.path);
    if (i < 0) return;
    this.pick = i; this.sel = null;
    if (!this.opened.has(c.thread)) { this.opened.add(c.thread); this.ver++; } // a resolved thread unfolds
    if (this.diffW) {
      const k = this.layout(this.files[i]).items.findIndex((it) => it.key === `t${c.thread}`);
      if (k >= 0) this.scroll.scroll_to_item(k, "center");
    }
    cx.notify();
  }

  setView(split, cx) {
    this.splitView = split; this.sel = null;
    try { localStorage.setItem("view", split ? "split" : "unified"); } catch {}
    cx.notify();
  }

  render(cx) {
    const t = theme(), p = this.p, file = this.files[this.pick], drafts = this.pending?.comments.length ?? 0;
    const add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const step = (d) => (cx) => { if (!this.files.length) return; this.pick = (this.pick + d + this.files.length) % this.files.length; this.sel = null; cx.notify(); };

    const header = h_flex().flex_none().px(12).py(6).gap(8).items_center().border_b(1).border_color(t.border)
      .child(v_flex().flex_1().min_w(0)
        .child(div().font_semibold().text_size(12.5).truncate().child(p.title ?? "Pull request"))
        .child(h_flex().gap(6).text_size(11).text_color(t.dim)
          .child(`${p.repo?.split("/").pop() ?? ""}#${p.number ?? ""} · ${this.files.length} files · ${this.files.filter((f) => this.viewed.has(f.path)).length} viewed`)
          .child(div().text_color(t.ansi2).child(`+${add}`)).child(div().text_color(t.ansi1).child(`−${del}`))))
      .child(this.button("pr-review", drafts ? `Finish review (${drafts})` : "Review", t,
        (cx) => { this.reviewOpen = !this.reviewOpen; this.confirm = null; cx.notify(); }, { solid: drafts > 0 }))
      .child(this.button("pr-refresh", this.loading ? "Loading…" : "Refresh", t, (cx) => this.load(cx)))
      .child(this.button("pr-open", "GitHub", t, (cx) => cx.spawn(async () => { await openUrl(p.url); })))
      .child(p.full
        ? this.button("pr-hide", "Hide  ⌘`", t, () => showFull(false))
        : this.button("pr-expand", "Expand  ⌘`", t, () => openFull({ repo: p.repo, number: p.number, title: p.title, url: p.url })));

    const orderBtn = (order, label) => div().id(`pr-order-${order}`).flex_1().h(22).flex().items_center().justify_center()
      .rounded(5).text_size(11).cursor_pointer().bg(this.order === order ? t.selected : t.raised)
      .text_color(this.order === order ? t.foreground : t.dim).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        if (this.order === order) return;
        this.order = order;
        try { localStorage.setItem("order", order); } catch {}
        cx.spawn(async (cx) => this.sortFiles(cx));
      })
      .child(label);
    const fileList = v_flex().id("pr-file-list").w(this.listW).h_full().flex_none()
      // Resizing from the edge below: positions are taken against the list, whose left side stays put.
      .on_window_mouse_move((e, cx) => {
        if (!this.resizingList || e.pressed_button !== "left" || !e.local_position) return;
        const w = clampList(e.local_position.x / (settings().zoom ?? 1));
        if (w !== this.listW) { this.listW = w; cx.notify(); }
      })
      .on_window_mouse_up("left", () => {
        if (!this.resizingList) return;
        this.resizingList = false;
        try { localStorage.setItem("files-w", String(this.listW)); } catch {}
      })
      .child(h_flex().flex_none().m(6).mb(0).p(2).gap(2).rounded(7).bg(t.raised).border_1().border_color(t.border)
        .child(orderBtn("path", "By path")).child(orderBtn("deps", this.sorting ? "Sorting…" : "By dependency")))
      .child(div().flex_1().min_h(0).relative()
      .child(v_flex().id("pr-files").absolute().inset_0().overflow_y_scroll().p(6).children(this.files.map((f, i) => {
        const parts = f.path.split("/"), name = parts.pop();
        const color = f.status === "A" ? t.ansi2 : f.status === "D" ? t.ansi1 : f.status === "R" ? t.accent : t.blocked;
        return v_flex().id(`pr-file-${i}`).flex_none().px(8).py(4).rounded(7).cursor_pointer()
          .when(i === this.pick, (e) => e.bg(t.selected)).hover((s) => s.bg(i === this.pick ? t.selected : t.hover))
          .on_click((_e, cx) => { this.pick = i; this.sel = null; cx.notify(); })
          .child(h_flex().gap(7).items_center()
            .child(this.tick(`pr-viewed-${i}`, f.path, t))
            .child(div().w(12).flex_none().text_size(11).text_color(color).child(f.status))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).when(this.viewed.has(f.path), (e) => e.text_color(t.dim)).child(name))
            .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`)))
            .when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`))))
          .when(parts.length > 0, (e) => e.child(div().pl(40).text_size(10.5).text_color(t.dim).truncate().child(parts.join("/"))));
      })))
      .child(Scrollbar.vertical("pr-files").absolute().inset_0()));
    // The edge between the file list and the diff: drag to resize, double-click for the default width.
    const edge = div().id("pr-file-edge").w(5).h_full().flex_none().border_l(1).border_color(t.border).cursor_col_resize()
        .when(this.resizingList, (s) => s.bg(t.accent + "66")).hover((s) => s.bg(t.accent + "44"))
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          if (e.click_count >= 2) { this.listW = LIST_W; try { localStorage.setItem("files-w", String(LIST_W)); } catch {} }
          else this.resizingList = true;
          cx.notify();
        });

    const split = this.splitView, rows = (split ? file?.split : file?.rows) ?? [];
    const list_id = `pr-diff-${split ? "s" : "u"}-${this.pick}`, zoom = settings().zoom ?? 1;
    const lay = file && this.diffW ? this.layout(file) : null, items = lay?.items ?? [];
    const draw = (it) => it.kind === "thread" ? this.threadBox(it, t) : it.kind === "compose" ? this.composeBox(it, t)
      : split ? this.splitRow(rows[it.i], t, it.i) : this.diffRow(rows[it.i], t, it.i);
    const diff = div().id("pr-diff").flex_1().min_w(0).h_full().relative()
      .font_family(settings().font_family ?? "JetBrains Mono").text_size(11.5)
      .on_size_change((s, cx) => { const w = s.width / zoom; if (Math.abs(w - this.diffW) > 0.5) { this.diffW = w; cx.notify(); } })
      .track_focus(this.keys)
      .on_key_down((e, cx) => {
        if (e.keystroke === "cmd-c" && this.range()) { this.copy(cx); cx.stop_propagation(); }
        else if (e.keystroke === "escape" && this.target) { this.setTarget(null); cx.notify(); cx.stop_propagation(); }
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
      .when(!!lay, (e) => e.child(v_virtual_list(list_id, items.length, lay.sizes, (k) => items[k].key,
          (range) => items.slice(range.start, range.end).map(draw))
        .track_scroll(this.scroll).on_item_click((key, cx) => this.clickRow(key, cx)).size_full()))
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
      // The drafts list (the review panel) from where you read, not only the header's Finish review.
      .when(drafts > 0, (e) => e.child(this.button("pr-drafts", this.reviewOpen ? "Hide drafts" : `Drafts (${drafts})`, t,
        (cx) => { this.reviewOpen = !this.reviewOpen; this.confirm = null; cx.notify(); })))
      .when(!!file && !!this.pr, (e) => e.child(this.button("pr-viewed", this.viewed.has(file.path) ? "✓ Viewed" : "Viewed", t,
        (cx) => this.toggleViewed(file.path, cx))))
      .child(this.button("pr-view", split ? "Unified" : "Split", t, (cx) => this.setView(!split, cx)))
      .child(this.button("pr-prev", "↑", t, step(-1)))
      .child(this.button("pr-next", "↓", t, step(1)));

    const body = this.error || (this.loading && !this.files.length)
      ? div().flex_1().p(16).text_color(this.error ? t.ansi1 : t.dim).child(this.error ?? "Loading diff…")
      : v_flex().flex_1().min_h(0).child(bar)
        .child(h_flex().flex_1().min_h(0).when(this.showFiles, (e) => e.child(fileList).child(edge)).child(diff))
        .when(this.reviewOpen, (e) => e.child(this.reviewPanel(t)));

    return v_flex().id("github-pr-diff").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .child(header).child(body);
  }
}
