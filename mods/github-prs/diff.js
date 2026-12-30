// One pull request's diff, shown inside the GitHub panel by main.js: cx.new(PrDiff, { repo, number, title, url }).
// The file list sits left of the diff and collapses; the bar's file button toggles it.
// Expand shows the PR in the full-size modal (main.js with props { full }); cmd-` hides and shows it, state kept.
// Review: click a line number to write a draft comment (your pending GitHub review); Review posts it.
// Review threads sit under their lines, as on GitHub: everyone's comments, your drafts, a reply box.
// Drag in the code to select it (double-click: word, triple: line), ⌘C or Copy copies; Esc clears.
// Local mode (props { local: { cwd, on, branch, terminal } }): a repo's own changes, no PR or GitHub needed.
// Uncommitted, or the whole branch since it left the default branch. Ticks and notes stay on this computer;
// notes go as one message to an agent session running in that repo (hc send), the one you pick.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, VirtualListScrollHandle, TextareaState, Textarea, InputState, Input } from "gpui-base";
import { exec, hc, home, agents, theme, settings, openOverlay, shared, setShared, notify, readTextFile, window as appWindow } from "herdr";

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

// Every place `q` occurs in the files' text, ignoring case, in file and line order: { path, row, side, off }.
// Split view lists a context line once (on the right), though both halves show it.
const MAX_HITS = 5000;
export function findHits(files, split, q) {
  const hits = [], needle = q.toLowerCase();
  if (!needle) return hits;
  for (const f of files) {
    const rows = split ? f.split : f.rows;
    for (let row = 0; row < rows.length; row++) {
      for (const side of split ? ["L", "R"] : ["U"]) {
        if (side === "L" && rows[row].left?.kind === " ") continue;
        const text = sideText(rows[row], side)?.toLowerCase();
        for (let off = text ? text.indexOf(needle) : -1; off >= 0; off = text.indexOf(needle, off + needle.length)) {
          hits.push({ path: f.path, row, side, off });
          if (hits.length >= MAX_HITS) return hits;
        }
      }
    }
  }
  return hits;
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
const EDIT_BTNS = [["save", "Save", 72], ["cancel", "Cancel", 72]];
const COMPOSE_BTNS = [["add", "Add draft", 92], ["now", "Comment now", 106], ["cancel", "Cancel", 72], ["side", null, 84]];

// Splits `gh pr diff` output into files, each with numbered rows.
function parse(text) {
  const files = [];
  let file = null, old = 0, next = 0;
  for (const line of text.replace(/\n$/, "").split("\n")) {
    const head = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (head) {
      file = { path: head[2], from: head[1], status: "M", add: 0, del: 0, rows: [], binary: false, end: null };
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
    if (hunk) {
      // gap: the new-side lines hidden above this hunk, and how far the old side's numbers are off from them.
      const from = file.end ? next : 1;
      old = +hunk[1]; next = +hunk[2];
      file.rows.push({ kind: "@", text: line, gi: file.rows.length, gap: { from, to: next - 1, shift: old - next } });
      file.end = true; continue;
    }
    const kind = line[0], body = untab(line.slice(1)) || " ";
    const text = body.length > 4000 ? body.slice(0, 4000) + "… (line truncated)" : body;
    if (kind === "+") { file.add++; file.rows.push({ kind, b: next++, text }); }
    else if (kind === "-") { file.del++; file.rows.push({ kind, a: old++, text }); }
    else if (kind === " ") file.rows.push({ kind, a: old++, b: next++, text });
    else file.rows.push({ kind: "", text: line });
    file.endOld = old; file.endNew = next;
  }
  for (const f of files) {
    if (f.rows.length > MAX_ROWS) f.rows = [...f.rows.slice(0, MAX_ROWS), { kind: "", text: `… ${f.rows.length - MAX_ROWS} more lines not shown` }];
    else if (f.end && f.status !== "A" && f.status !== "D") f.rows.push({ kind: "@", text: "", gi: f.rows.length, end: true, gap: { from: f.endNew, to: Infinity, shift: f.endOld - f.endNew } });
    f.base = f.rows;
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
      out.push(r.kind === " " ? { left: { n: r.a, kind: " ", text: r.text, ctx: r.ctx }, right: { n: r.b, kind: " ", text: r.text, ctx: r.ctx } } : r);
    }
  }
  flush();
  return out;
}

const toLines = (text) => (text ?? "").replace(/\r/g, "").replace(/\n$/, "").split("\n");
// Unchanged lines in a gap, as many as the file has: the last gap runs to its end.
const gapSize = (gap, lines) => Math.max(0, lines ? Math.min(gap.to, lines.length) - gap.from + 1 : gap.to === Infinity ? Infinity : gap.to - gap.from + 1);

// The file's rows with each opened gap's unchanged lines put back, from its text at the PR's head. Those
// lines are outside the diff, so GitHub takes no comments on them (`ctx`).
export function expand(file, lines) {
  const rows = [];
  for (const r of file.base) {
    if (r.end && lines && gapSize(r.gap, lines) <= 0) continue;
    rows.push(r);
    if (!r.gap || !file.open?.has(r.gi) || !lines) continue;
    for (let n = r.gap.from; n <= Math.min(r.gap.to, lines.length); n++) {
      const body = untab(lines[n - 1]) || " ";
      rows.push({ kind: " ", a: n + r.gap.shift, b: n, text: body.length > 4000 ? body.slice(0, 4000) + "… (line truncated)" : body, ctx: true });
    }
  }
  file.rows = rows; file.split = toSplit(rows); file.lay = null;
}

// Local mode's git: reads take no locks and write nothing under .git, paths come unquoted.
const GIT_READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false"];
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_UNTRACKED = 300;
const SCOPES = { work: "Uncommitted", branch: "Whole branch" };

// A file's diff in one number: a tick on it holds until the diff changes, as GitHub's Viewed does.
export function fingerprint(file) {
  let h = 5381;
  for (const r of file.base ?? file.rows) if (!r.gap) for (const ch of r.kind + r.text + "\n") h = (h * 33 + ch.charCodeAt(0)) | 0;
  return String(h >>> 0);
}

// The notes as one message for the agent: each with its file, line and the code it's about.
export function notesMessage(notes, intro, scope) {
  const parts = notes.map((n, k) => {
    const where = `${n.path}:${n.line}${n.side === "LEFT" ? " (old side)" : ""}`;
    const code = n.code?.trim() ? `\n   \`${n.code.trim()}\`` : "";
    return `${k + 1}. ${where}${code}\n   ${n.body.replace(/\n/g, "\n   ")}`;
  });
  return [intro.trim(), `Notes on my ${scope}:`, ...parts].filter(Boolean).join("\n\n");
}

const localLoad = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const localSave = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} };

// ⌘C, ⌘F and ⌘G are Herdr's own keys for the terminal; bound in the diff's key context, they win there.
const KEY_CONTEXT = "GithubPrDiff";
const DIFF_KEYS = [["cmd-c", "copy"], ["cmd-f", "find"], ["cmd-g", "find-next"], ["cmd-shift-g", "find-prev"]]
  .map(([keystroke, a]) => ({ keystroke, action: `github-prs-diff.${a}`, context: KEY_CONTEXT }));

export default class PrDiff extends View {
  init(p, cx) {
    this.p = p ?? {};
    try { this.showFiles = localStorage.getItem("files") !== "hidden"; } catch { this.showFiles = true; }
    try { this.order = localStorage.getItem("order") === "deps" ? "deps" : "path"; } catch { this.order = "path"; }
    this.raw = []; this.texts = null; this.sorting = false; this.full = {};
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
    cx.bind_keys(DIFF_KEYS);
    this.finding = false; this.hits = []; this.hitAt = -1;
    this.local = this.p.local ?? null;
    this.scope = localStorage.getItem("local-scope") === "branch" ? "branch" : "work";
    this.notes = []; this.root = null; this.baseLabel = null; this.commits = 0;
    this.findInput = InputState.new({ placeholder: `Find in ${this.local ? "these changes" : "this PR"}  (Enter next, ⇧Enter previous, Esc closes)` });
    this.findInput.on("change", (_e, cx) => this.search(cx));
    this.findInput.on("submit", (e, cx) => this.findStep(e.shift ? -1 : 1, cx));
    this.note = TextareaState.new({ placeholder: this.p.local ? "A note for your agent (⌘↩ adds it, Esc cancels)" : "Leave a comment (⌘↩ adds the draft, Esc cancels)", rows: 4 });
    this.note.on("submit", (e, cx) => { if (e.secondary) this.target?.edit ? this.saveEdit(cx) : this.addDraft(cx); });
    this.summary = TextareaState.new({ placeholder: this.p.local ? "A message before your notes (optional)" : "Review summary (optional when you have draft comments)", rows: 3 });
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
    const drafts = this.threads.flatMap((th) => th.comments.filter((c) => c.state === "PENDING").map((c) => ({ ...c, path: th.path, line: th.line, side: th.side, thread: th.id })));
    this.pending = review ? { id: review.id, comments: drafts } : null;
    // GitHub's own "Viewed" ticks. A file that changed since you ticked it comes back unticked (DISMISSED).
    // shortcut: only the first 100 files' ticks load, page through files if PRs that big need them.
    this.viewed = new Set(pr.files.nodes.filter((f) => f.viewerViewedState === "VIEWED").map((f) => f.path));
    this.ver++;
  }

  // Runs one GitHub write, shows how it went, then reloads the drafts. With `box`, the write is the comment box's:
  // it closes once the new threads are in, so the diff moves once. It closes even if that reload fails: the
  // write went through, and an open box would invite posting it twice.
  post(label, cx, work, { box = false } = {}) {
    if (this.posting) return;
    const at = this.target, sent = this.note.value();
    this.posting = label; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const done = await work();
        try { await this.loadPending(); }
        finally {
          if (box && this.note.value() === sent) this.note.set_value("");
          if (box && this.target === at) this.setTarget(null);
        }
        if (done) notify({ title: done, body: `${this.p.repo.split("/").pop()}#${this.p.number}`, level: "success", timeout: 2500 });
      } catch (e) { notify({ title: `${label} failed`, body: String(e.message ?? e), level: "error" }); }
      finally { this.posting = null; cx.notify(); }
    });
  }

  addDraft(cx) {
    if (this.local) return this.addNote(cx);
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
      return at.reply ? "Draft reply added" : "Draft comment added";
    }, { box: true });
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
      return "Comment posted";
    }, { box: true });
  }

  // Your own comment, draft or posted, into the comment box under its thread.
  startEdit(th, c) {
    this.setTarget({ edit: c.id, reply: th.id, path: th.path, line: th.line, side: th.side });
    this.note.set_value(c.body);
  }

  saveEdit(cx) {
    const body = this.note.value().trim(), at = this.target;
    if (!body || !at?.edit) return;
    if (this.local) {
      const n = this.notes.find((x) => x.id === at.edit);
      if (n) n.body = body;
      this.saveNotes(); this.note.set_value(""); this.setTarget(null); cx.notify(); return;
    }
    this.post("Edit", cx, async () => {
      await gql(`mutation($id:ID!,$b:String!){ updatePullRequestReviewComment(input:{pullRequestReviewCommentId:$id, body:$b}){ clientMutationId } }`, { id: at.edit, b: body });
      return "Comment updated";
    }, { box: true });
  }

  deleteDraft(c, cx) {
    if (this.local) { this.notes = this.notes.filter((n) => n.id !== c.id); this.saveNotes(); cx.notify(); return; }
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
    if (this.local) return this.loadLocal(cx);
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
        this.raw = parse(r.stdout); this.texts = null; this.full = {};
        await this.sortFiles(cx);
        this.error = this.raw.length ? null : "This pull request has no changes";
      } catch (e) { this.error = String(e.message ?? e); }
      finally { this.loading = false; this.sel = null; cx.notify(); }
    });
  }

  // A file's lines at the PR's head, once fetched (dependency order fetches them all).
  lines(path) {
    if (!this.full[path] && this.texts?.[path] != null) this.full[path] = toLines(this.texts[path]);
    return this.full[path];
  }

  // Shows or hides a gap's unchanged lines; the first one opened in a file fetches its text.
  toggleGap(file, r, cx) {
    file.open ??= new Set();
    if (file.open.has(r.gi)) file.open.delete(r.gi); else file.open.add(r.gi);
    if (this.lines(file.path)) return this.expanded(file, cx);
    this.gapLoading = file.path; cx.notify();
    cx.spawn(async (cx) => {
      try { this.full[file.path] = toLines((await this.loadTexts([file]))[file.path]); }
      catch (e) { file.open.delete(r.gi); notify({ title: "Couldn't load the file", body: String(e.message ?? e), level: "error" }); }
      finally { this.gapLoading = null; this.expanded(file, cx); }
    });
  }

  expanded(file, cx) {
    expand(file, this.lines(file.path));
    this.sel = null;
    if (this.finding) { this.hits = findHits(this.files, this.splitView, this.findInput.value()); this.hitAt = Math.min(this.hitAt, this.hits.length - 1); }
    cx.notify();
  }

  // Local mode: `git diff` from HEAD (uncommitted) or from where the branch left the default branch, to the
  // working tree, plus untracked files as new ones.
  loadLocal(cx) {
    const { cwd, on } = this.local;
    this.loading = true; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on, timeout: 20000 });
        if (top.code !== 0) throw new Error(`${cwd} is not in a git repository`);
        const root = top.stdout.trim(), git = (args) => exec("git", [...GIT_READ, ...args], { cwd: root, on, timeout: 120000 });
        const ok = async (args) => { const r = await git(args); return r.code === 0 ? r.stdout.trim() : null; };
        const head = await ok(["rev-parse", "--verify", "-q", "HEAD"]);
        let base = head ? "HEAD" : EMPTY_TREE, label = null, commits = 0;
        if (this.scope === "branch" && head) {
          const def = await ok(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
          for (const ref of [def, "origin/main", "origin/master", "main", "master"].filter(Boolean)) {
            const mb = await ok(["merge-base", "HEAD", ref]);
            if (mb) { base = mb; label = ref; commits = Number(await ok(["rev-list", "--count", `${mb}..HEAD`])) || 0; break; }
          }
          if (!label) throw new Error("No main or master branch to compare with. Use Uncommitted.");
        }
        const d = await git(["diff", base, "-M", "--no-ext-diff", "--no-textconv", "--no-color"]);
        if (d.code !== 0) throw new Error((d.stderr || d.stdout).trim());
        let text = d.stdout;
        const fresh = (await ok(["ls-files", "--others", "--exclude-standard", "-z"]) ?? "").split("\0").filter(Boolean);
        for (const path of fresh.slice(0, MAX_UNTRACKED)) {
          const r = await git(["diff", "--no-index", "--no-color", "--", "/dev/null", path]); // exits 1 when they differ
          if (r.stdout) text += (text && !text.endsWith("\n") ? "\n" : "") + r.stdout;
        }
        this.root = root; this.baseLabel = label; this.commits = commits; this.untrackedLeft = Math.max(0, fresh.length - MAX_UNTRACKED);
        this.raw = parse(text); this.texts = null; this.full = {};
        this.loadNotes(); this.loadAgents(cx);
        const ticks = localLoad("local-viewed", {})[this.localKey()] ?? {};
        this.viewed = new Set(this.raw.filter((f) => ticks[f.path] === fingerprint(f)).map((f) => f.path));
        await this.sortFiles(cx);
        this.error = this.raw.length ? null : this.scope === "work" ? "No uncommitted changes" : `Nothing changed since ${label}`;
      } catch (e) { this.error = String(e.message ?? e); }
      finally { this.loading = false; this.sel = null; cx.notify(); }
    });
  }

  // Ticks and notes are kept per repo, machine and scope: the two scopes number old lines differently.
  localKey() { return JSON.stringify([this.local?.on ?? null, this.root, this.scope]); }

  setScope(scope, cx) {
    if (scope === this.scope) return;
    this.scope = scope; this.target = null;
    try { localStorage.setItem("local-scope", scope); } catch {}
    this.load(cx);
  }

  loadNotes() { this.notes = localLoad("local-notes", {})[this.localKey()] ?? []; this.showNotes(); }

  saveNotes() {
    const all = localLoad("local-notes", {});
    if (this.notes.length) all[this.localKey()] = this.notes; else delete all[this.localKey()];
    localSave("local-notes", all);
    this.showNotes();
  }

  // Notes draw as one-comment threads under their lines, and list as drafts in the send panel.
  showNotes() {
    this.threads = this.notes.map((n) => ({ id: `n${n.id}`, path: n.path, line: n.line, side: n.side, resolved: false,
      comments: [{ id: n.id, body: n.body, createdAt: n.at, state: "PENDING", author: { login: "you" } }] }));
    this.pending = this.notes.length ? { id: null, comments: this.notes.map((n) => ({ ...n, thread: `n${n.id}` })) } : null;
    this.ver++;
  }

  addNote(cx) {
    const body = this.note.value().trim(), at = this.target;
    if (!body || !at) return;
    const file = this.files.find((f) => f.path === at.path);
    const row = file?.rows.find((r) => at.side === "LEFT" ? r.a === at.line && r.kind !== "+" : r.b === at.line && r.kind !== "-");
    this.notes.push({ id: `${Date.now()}-${this.notes.length}`, path: at.path, line: at.line, side: at.side, body, code: row?.text ?? "", at: new Date().toISOString() });
    this.saveNotes(); this.note.set_value(""); this.setTarget(null); cx.notify();
  }

  // The agent sessions working in this repo: terminals whose program reports a status, in the repo's folder
  // or below it, on the repo's machine. The one you opened this from comes first, then the latest active.
  loadAgents(cx) {
    if (!this.root) return;
    cx.spawn(async (cx) => {
      const r = await hc(["ls", "--json"]).catch(() => null);
      let list = [];
      try { list = JSON.parse(r?.stdout ?? "{}").terminals ?? []; } catch {}
      const on = this.local.on, seq = new Map(agents().map((a) => [a.address, a.seq]));
      const mine = (a) => on ? a.startsWith(`${on}/`) : !a.includes("/");
      this.agentList = list.filter((x) => x.status && x.state === "live" && mine(x.address)
          && (x.cwd === this.root || x.cwd?.startsWith(this.root + "/")))
        .map((x) => ({ address: x.address, label: x.name || x.where || x.address, status: x.status }))
        .sort((a, b) => (b.address === this.local.terminal) - (a.address === this.local.terminal) || (seq.get(b.address) ?? 0) - (seq.get(a.address) ?? 0));
      if (!this.agentList.some((a) => a.address === this.sendTo)) this.sendTo = this.agentList[0]?.address ?? null;
      cx.notify();
    });
  }

  // Sends the notes as one message to the picked session (hc send pastes it and presses Enter), or copies them.
  sendNotes(cx, { copyOnly = false } = {}) {
    if (!this.notes.length || this.posting) return;
    const scope = this.scope === "work" ? "uncommitted changes" : `branch since ${this.baseLabel}`;
    const text = notesMessage(this.notes, this.summary.value(), scope), to = this.agentList?.find((a) => a.address === this.sendTo);
    if (copyOnly || !to) { cx.write_to_clipboard(text); return notify({ title: "Notes copied", body: "Paste them into your agent", level: "success", timeout: 2500 }); }
    this.posting = "Sending"; cx.notify();
    // hc send waits while you have unsent text in that prompt, and herdr's hc() stops after 30 s, so this runs
    // the hc program itself and lets it wait. Past a few seconds, say what it's waiting for.
    cx.spawn(async (cx) => {
      await cx.sleep(3000);
      if (this.posting !== "Sending") return;
      this.posting = "Waiting"; cx.notify();
      notify({ title: `${to.label} has unsent text in its prompt`, body: "The notes go in once you send or clear it there.", level: "info", timeout: 6000 });
    });
    cx.spawn(async (cx) => {
      try {
        const r = await exec(`${home()}/.local/bin/hc`, ["send", to.address, text], { timeout: 30 * 60000 })
          .catch(() => hc(["send", to.address, text])); // no hc at that path: herdr's own, 30 s at most
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc send exited ${r.code}`);
        this.notes = []; this.summary.set_value(""); this.reviewOpen = false; this.saveNotes();
        notify({ title: "Notes sent", body: to.label, level: "success", timeout: 3000 });
      } catch (e) { notify({ title: "Couldn't send the notes", body: String(e.message ?? e), level: "error" }); }
      finally { this.posting = null; cx.notify(); }
    });
  }

  // Ticks or unticks a file as viewed on GitHub; the tick shows at once and comes back off if GitHub refuses.
  toggleViewed(path, cx) {
    if (this.local) {
      const all = localLoad("local-viewed", {}), ticks = all[this.localKey()] ??= {}, file = this.raw.find((f) => f.path === path);
      if (this.viewed.has(path)) { this.viewed.delete(path); delete ticks[path]; } else if (file) { this.viewed.add(path); ticks[path] = fingerprint(file); }
      localSave("local-viewed", all); cx.notify(); return;
    }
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
    if (this.order === "deps" && !this.texts && (this.pr?.head || this.local)) {
      this.sorting = true; cx.notify();
      this.texts = await this.loadTexts().catch(() => ({})); // unreadable text just means fewer known imports
      this.sorting = false;
    }
    const path = this.files[this.pick]?.path;
    this.files = this.order === "deps" && this.texts ? buildOrder(this.raw, this.texts) : this.raw;
    this.pick = Math.max(0, this.files.findIndex((f) => f.path === path));
    this.sel = null; cx.notify();
    if (this.finding) this.search(cx); // new rows or order: the matches change with them
  }

  // Each changed file's text at the PR's head, 50 files per GraphQL query.
  async loadTexts(files = this.raw.filter((f) => f.status !== "D" && !f.binary)) {
    if (this.local) { // the working tree is the new side in both scopes
      const texts = {};
      for (const f of files) texts[f.path] = (await readTextFile(`${this.root}/${f.path}`, { on: this.local.on }).catch(() => null)) ?? "";
      return texts;
    }
    const [o, r] = this.p.repo.split("/"), texts = {};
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
    if (!this.local && this.target?.reply !== th.id) out.push({ type: "reply" });
    return out;
  }

  mine(c) { return !!this.local || (!!this.pr && c.author?.login === this.pr.me); }

  setTarget(target) { this.target = target; this.ver++; if (target) this.note.focus(); }

  // Pointer → { side, row, off }. Event positions are window px; rows and scroll are in written px.
  hit(e, file) {
    const lay = this.layout(file), zoom = settings().zoom ?? 1;
    const x = e.local_position.x / zoom, y = e.local_position.y / zoom + this.scroll.offset().y; // offset() is already in written px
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
  // The pointer against the diff: a press can come without local_position, so it is also taken from the
  // window position and the bounds the last move reported.
  pointer(e) {
    if (e.local_position) return e.local_position;
    const b = this.box;
    return b && e.position ? { x: e.position.x - b.x, y: e.position.y - b.y } : null;
  }

  press(e, cx) {
    const file = this.files[this.pick], lp = this.pointer(e);
    this.pressed = true;
    if (!file || !lp) return;
    const h = this.hit({ local_position: lp }, file);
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

  // Every move over the window: where the pointer is (for clicks), and a drag that began in the text.
  moved(e, cx) {
    if (e.bounds) this.box = e.bounds;
    if (e.pressed_button !== "left") { this.hover = e.local_position; this.pressed = false; return; }
    if (!this.pressed && !this.dragging && this.hover) {
      // A press the diff didn't get (rows can keep it): start where the pointer was when the button went down.
      this.pressed = true;
      const file = this.files[this.pick], h = file && this.inDiff(this.hover) ? this.hit({ local_position: this.hover }, file) : null;
      if (h?.inText && !h.item) { this.keys.focus(); this.sel = { side: h.side, a: { row: h.row, off: h.off }, b: { row: h.row, off: h.off } }; this.dragging = true; }
    }
    this.drag(e, cx);
  }

  inDiff(p) { return !!p && !!this.box && p.x >= 0 && p.y >= 0 && p.x <= this.box.width && p.y <= this.box.height; }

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
    if (this.target?.edit) return EDIT_BTNS;
    if (this.local) return COMPOSE_BTNS.filter(([id]) => id !== "now" && (id !== "side" || !!this.target?.other));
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
      else if (l.type === "head" && l.c.state === "PENDING" && h.x >= right - 6 * this.cw - 4) return this.deleteDraft(l.c, cx);
      else if (l.type === "head" && this.mine(l.c) && h.x >= right - (l.c.state === "PENDING" ? 10 * this.cw + 12 : 4 * this.cw + 4)) this.startEdit(th, l.c);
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
        else if (id === "save") this.saveEdit(cx);
        else if (id === "cancel") { if (this.target.edit) this.note.set_value(""); this.setTarget(null); }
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
        .when(draft, (e) => e.child(div().px(4).rounded(3).border_1().border_color(t.accent).text_color(t.accent).child(this.local ? "Note" : "Pending")))
        .child(div().flex_1())
        .when(this.mine(c), (e) => e.child(div().text_color(t.accent).cursor_pointer().child("Edit")))
        .when(draft, (e) => e.child(div().text_color(t.ansi1).cursor_pointer().child("Delete")));
    };
    return outer.child(box.children(it.lines.map(line)));
  }

  composeBox(it, t) {
    const at = this.target, [outer, box] = this.boxFrame(it, t, t.accent);
    const label = this.local ? (at.edit ? "Edit your note" : `Note on line ${at.line} (${at.side === "LEFT" ? "old" : "new"} side) · goes to your agent when you send`)
      : (at.edit ? "Edit your comment" : (at.reply ? "Reply to this thread" : `Comment on line ${at.line} (${at.side === "LEFT" ? "old" : "new"} side)`))
      + (this.pending ? " · goes into your review in progress" : "");
    const btns = [...this.composeBtns()].reverse().map(([id, text, width]) => {
      const add = id === "add" || id === "save";
      return div().w(width).h(BTN_H).flex_none().flex().items_center().justify_center().rounded(6).border_1().cursor_pointer()
        .border_color(add ? t.accent : t.border).bg(add ? t.accent : t.background).text_color(add ? t.background : t.foreground)
        .child(id === "save" && this.posting === "Edit" ? "Saving…" : id === "add" && this.local ? "Add note" : add && this.posting === "Draft comment" ? "Adding…" : id === "now" && this.posting === "Comment" ? "Posting…" : text ?? (at.side === "LEFT" ? "New side" : "Old side"));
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
    const drafted = !!this.pending?.comments.some((c) => c.path === path && c.line === n && c.side === side);
    return h_flex().cursor_pointer().hover((s) => s.bg(t.hover))
      .child(div().w(8).h(ROW).flex_none().text_color(t.accent).child(picked ? "▸" : drafted ? "●" : ""));
  }

  // A clicked row's commentable line. Split rows take the new side; `other` is the old one when it differs.
  clickRow(key, cx) {
    const handled = this.downInText; this.downInText = false; // the press already selected (or hit a box)
    if (!key.startsWith("r")) return;
    const i = Number(key.slice(1));
    const file = this.files[this.pick];
    const r0 = (this.splitView ? file?.split : file?.rows)?.[i];
    if (r0?.gap && gapSize(r0.gap, this.lines(file.path)) !== 0) return this.toggleGap(file, r0, cx);
    // Only a click on the line numbers opens the comment box; a click in the code is for selecting.
    const h = file && this.inDiff(this.hover) ? this.hit({ local_position: this.hover }, file) : null;
    if (!h || h.inText) { if (!handled) this.textClick(h, cx); return; }
    const r = r0;
    if (!r || r.ctx || r.right?.ctx) return;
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

  // A click in the code that the press didn't handle: a plain click clears the selection, a second and
  // third quick one on the same line pick the word and the line.
  textClick(h, cx) {
    if (!h || h.item) return;
    const now = Date.now(), again = this.lastClick && now - this.lastClick.t < 450 && this.lastClick.row === h.row && this.lastClick.side === h.side;
    const n = again ? Math.min(3, this.lastClick.n + 1) : 1;
    this.lastClick = { t: now, row: h.row, side: h.side, n };
    if (this.range() && n === 1) return; // the end of a drag that selected something
    const file = this.files[this.pick], text = sideText((this.splitView ? file.split : file.rows)[h.row], h.side) ?? "";
    let a = Math.min(h.off, text.length), b = a;
    if (n === 2) { while (a > 0 && /\w/.test(text[a - 1])) a--; while (b < text.length && /\w/.test(text[b])) b++; }
    else if (n === 3) { a = 0; b = text.length; }
    this.sel = n === 1 ? null : { side: h.side, a: { row: h.row, off: a }, b: { row: h.row, off: b } };
    this.keys.focus(); cx.notify();
  }

  // A hunk header, which shows or hides the unchanged lines above it; the last one is the rest of the file.
  gapRow(r, t) {
    const path = this.files[this.pick]?.path, n = gapSize(r.gap, this.lines(path)), open = this.files[this.pick]?.open?.has(r.gi);
    const row = div().w_full().px(12).h(ROW).flex_none().truncate().bg(t.raised).text_color(t.dim);
    if (n === 0) return row.child(r.text);
    const label = this.gapLoading === path && open ? "Loading…"
      : open ? `▴ Hide ${n} unchanged line${n === 1 ? "" : "s"}`
      : n === Infinity ? "▾ Show the rest of the file" : `▾ Show ${n} unchanged line${n === 1 ? "" : "s"}${r.end ? " below" : ""}`;
    return row.cursor_pointer().hover((s) => s.text_color(t.foreground))
      .child(h_flex().gap(12).child(div().text_color(t.accent).child(label)).child(r.text));
  }

  diffRow(r, t, i) {
    const { kind, a, b, text } = r;
    if (kind === "@") return r.gap ? this.gapRow(r, t) : div().w_full().px(12).h(ROW).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
    const num = (n) => h_flex().w(38).h(ROW).flex_none().justify_end().text_color(t.dim).child(n === undefined ? "" : String(n));
    const row = (kind === "+" || kind === "-" || kind === " ") && !r.ctx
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
      const el = (side && !side.ctx ? this.line(edge ? "LEFT" : "RIGHT", side.n, t) : h_flex())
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
    if (this.local) {
      const list = this.agentList ?? [], folder = (this.root ?? "").split("/").pop();
      const pickers = list.map((a) => div().id(`rv-to-${a.address}`).h(26).px(8).flex().items_center().gap(5).rounded(6).text_size(11.5).cursor_pointer()
        .border_1().border_color(a.address === this.sendTo ? t.accent : t.border).bg(a.address === this.sendTo ? t.selected : t.background)
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.sendTo = a.address; cx.notify(); })
        .child(div().text_color(a.address === this.sendTo ? t.accent : t.dim).child(a.address === this.sendTo ? "●" : "○"))
        .child(`${a.label} · ${a.status}`));
      return this.reviewFrame(t, drafts, !this.agentList ? "Looking for the agent working in this repo…"
          : list.length ? `Send to the agent working in ${folder}${list.length > 1 ? " (pick one)" : ""}. It gets all ${drafts.length} as one message.`
          : `No agent is running in ${folder}. Copy the notes and paste them yourself.`,
        [...pickers, div().flex_1(),
          this.button("rv-copy", "Copy", t, (cx) => this.sendNotes(cx, { copyOnly: true })),
          ...(this.sendTo ? [this.button("rv-send", this.posting === "Sending" ? "Sending…" : this.posting === "Waiting" ? "Waiting for your draft…" : "Send to agent", t, (cx) => this.sendNotes(cx), { solid: true })] : [])]);
    }
    return this.reviewFrame(t, drafts, null, null);
  }

  // The review panel's frame: drafts you can click to, the summary box, then the buttons.
  reviewFrame(t, drafts, intro, buttons) {
    const submit = (event) => this.button(`rv-${event}`, this.confirm === event ? `Post ${EVENTS[event]}?` : EVENTS[event], t, (cx) => this.submit(event, cx),
      { solid: event === "COMMENT" });
    return v_flex().flex_none().max_h(320).p(10).gap(6).border_t(1).border_color(t.border).bg(t.raised)
      .child(div().text_size(11.5).text_color(t.dim).child(!drafts.length
        ? `No ${this.local ? "notes" : "draft comments"}. Click a line number in the diff to add one.`
        : intro ?? (drafts.length
        ? `Finish your review: ${drafts.length === 1 ? "1 draft comment goes" : `${drafts.length} draft comments go`} out with it. Pick how to post it.`
        : "")))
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
        .when(!!buttons, (e) => e.children(buttons ?? []))
        .when(!buttons, (e) => e.child(submit("COMMENT")).when(!this.pr?.mine, (e) => e.child(submit("REQUEST_CHANGES")).child(submit("APPROVE")))));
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

  // Find: matches across every file of the PR; the current one is shown as a selection, centred.
  openFind(cx) { this.finding = true; this.findInput.focus(); this.search(cx); }
  closeFind(cx) { this.finding = false; this.hits = []; this.hitAt = -1; this.sel = null; this.keys.focus(); cx.notify(); }

  search(cx) {
    const q = this.finding ? this.findInput.value() : "";
    this.hits = findHits(this.files, this.splitView, q);
    // Start at the open file, so a search doesn't jump away from what you're reading.
    const order = new Map(this.files.map((f, i) => [f.path, i]));
    this.hitAt = this.hits.length ? Math.max(0, this.hits.findIndex((h) => order.get(h.path) >= this.pick)) : -1;
    if (this.hitAt >= 0) this.showHit(q.length, cx); else { this.sel = null; cx.notify(); }
  }

  findStep(by, cx) {
    if (!this.hits.length) return;
    this.hitAt = (this.hitAt + by + this.hits.length) % this.hits.length;
    this.showHit(this.findInput.value().length, cx);
  }

  showHit(len, cx) {
    const h = this.hits[this.hitAt], i = this.files.findIndex((f) => f.path === h.path);
    if (i < 0) return;
    this.pick = i;
    this.sel = { side: h.side, a: { row: h.row, off: h.off }, b: { row: h.row, off: h.off + len } };
    if (this.diffW) {
      const k = this.layout(this.files[i]).items.findIndex((it) => it.kind === "row" && it.i === h.row);
      if (k >= 0) this.scroll.scroll_to_item(k, "center");
    }
    cx.notify();
  }

  setView(split, cx) {
    this.splitView = split; this.sel = null;
    try { localStorage.setItem("view", split ? "split" : "unified"); } catch {}
    if (this.finding) this.search(cx);
    cx.notify();
  }

  render(cx) {
    const t = theme(), p = this.p, file = this.files[this.pick], drafts = this.pending?.comments.length ?? 0;
    const add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const step = (d) => (cx) => { if (!this.files.length) return; this.pick = (this.pick + d + this.files.length) % this.files.length; this.sel = null; cx.notify(); };

    const lo = this.local, seg = (id, on, label, onClick) => div().id(id).h(22).px(10).flex().items_center().rounded(5).text_size(11)
      .cursor_pointer().bg(on ? t.selected : t.raised).text_color(on ? t.foreground : t.dim).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => onClick(cx)).child(label);
    const localHeader = lo && h_flex().flex_none().px(12).py(6).gap(8).items_center().border_b(1).border_color(t.border)
      .child(v_flex().flex_1().min_w(0)
        .child(div().font_semibold().text_size(12.5).truncate().child(`Local changes · ${lo.branch ?? "no branch"}`))
        .child(h_flex().gap(6).text_size(11).text_color(t.dim)
          .child(`${(this.root ?? lo.cwd ?? "").split("/").pop()} · ${this.files.length} files · ${this.viewed.size} viewed`
            + (this.scope === "branch" && this.baseLabel ? ` · ${this.commits} commit${this.commits === 1 ? "" : "s"} since ${this.baseLabel}` : "")
            + (this.untrackedLeft ? ` · ${this.untrackedLeft} new files not shown` : ""))
          .child(div().text_color(t.ansi2).child(`+${add}`)).child(div().text_color(t.ansi1).child(`−${del}`))))
      .child(h_flex().flex_none().p(2).gap(2).rounded(7).bg(t.raised).border_1().border_color(t.border)
        .children(Object.entries(SCOPES).map(([k, label]) => seg(`lc-scope-${k}`, this.scope === k, label, (cx) => this.setScope(k, cx)))))
      .child(this.button("pr-review", drafts ? `Send to agent (${drafts})` : "Notes", t,
        (cx) => { this.reviewOpen = !this.reviewOpen; if (this.reviewOpen) this.loadAgents(cx); cx.notify(); }, { solid: drafts > 0 }))
      .child(this.button("pr-refresh", this.loading ? "Loading…" : "Refresh", t, (cx) => this.load(cx)))
      .child(this.button("pr-hide", "Hide  ⌘`", t, () => showFull(false)));

    const header = localHeader || h_flex().flex_none().px(12).py(6).gap(8).items_center().border_b(1).border_color(t.border)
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
        if (e.keystroke === "escape" && this.target) { if (this.target.edit) this.note.set_value(""); this.setTarget(null); cx.notify(); cx.stop_propagation(); }
        else if (e.keystroke === "escape" && this.sel) { this.sel = null; cx.notify(); cx.stop_propagation(); }
      })
      .on_mouse_down("left", (e, cx) => this.press(e, cx))
      .on_window_mouse_move((e, cx) => this.resizing ? this.resize(e, cx) : this.moved(e, cx))
      .on_window_mouse_up("left", () => {
        this.dragging = false; this.pressed = false;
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
      .when(!!file && !!(this.pr || this.local), (e) => e.child(this.button("pr-viewed", this.viewed.has(file.path) ? "✓ Viewed" : "Viewed", t,
        (cx) => this.toggleViewed(file.path, cx))))
      .child(this.button("pr-find", "Find  ⌘F", t, (cx) => this.finding ? this.closeFind(cx) : this.openFind(cx), { solid: this.finding }))
      .child(this.button("pr-view", split ? "Unified" : "Split", t, (cx) => this.setView(!split, cx)))
      .child(this.button("pr-prev", "↑", t, step(-1)))
      .child(this.button("pr-next", "↓", t, step(1)));

    const body = this.error || (this.loading && !this.files.length)
      ? div().flex_1().p(16).text_color(this.error && !/^No |^Nothing /.test(this.error) ? t.ansi1 : t.dim).child(this.error ?? "Loading diff…")
      : v_flex().flex_1().min_h(0).child(bar)
        .when(this.finding, (e) => e.child(h_flex().h(36).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
          .on_key_down((ev, cx) => {
            if (ev.keystroke === "escape") { this.closeFind(cx); cx.stop_propagation(); }
          })
          .child(div().id("pr-find-box").flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(6).border_1().border_color(t.accent)
            .cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .child(Input.new(this.findInput).h_full().text_size(12).text_color(t.foreground)))
          .child(div().flex_none().text_size(11.5).text_color(this.findInput.value() && !this.hits.length ? t.ansi1 : t.dim)
            .child(!this.findInput.value() ? "" : this.hits.length ? `${this.hitAt + 1} of ${this.hits.length}${this.hits.length >= MAX_HITS ? "+" : ""}` : "No matches"))
          .child(this.button("pr-find-prev", "↑", t, (cx) => this.findStep(-1, cx)))
          .child(this.button("pr-find-next", "↓", t, (cx) => this.findStep(1, cx)))
          .child(this.button("pr-find-close", "×", t, (cx) => this.closeFind(cx)))))
        .child(h_flex().flex_1().min_h(0).when(this.showFiles, (e) => e.child(fileList).child(edge)).child(diff))
        .when(this.reviewOpen, (e) => e.child(this.reviewPanel(t)));

    return v_flex().id("github-pr-diff").key_context(KEY_CONTEXT).size_full()
      .on_action("github-prs-diff.copy", (_e, cx) => this.copy(cx))
      .on_action("github-prs-diff.find", (_e, cx) => this.openFind(cx))
      .on_action("github-prs-diff.find-next", (_e, cx) => this.findStep(1, cx))
      .on_action("github-prs-diff.find-prev", (_e, cx) => this.findStep(-1, cx)).min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .child(header).child(body);
  }
}
