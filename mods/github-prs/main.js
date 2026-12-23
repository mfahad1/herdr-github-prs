// Open pull requests from the repos in ~/.config/herdr-app/github-prs.json, grouped: this worktree's, ones you
// review (only with the optional "jira" section), yours, then each repo. The file is re-read on every refresh.
// Search matches title, author, number, branch or ticket key. Diff shows the PR in this panel (diff.js); its split view has a draggable divider.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input } from "gpui-base";
import { exec, theme, notify, props, shared, setShared, settings, panes, spaces, focused, appHome, home, readTextFile, writeTextFile, nextCommand } from "herdr";
import PrDiff, { openUrl, toggleFull, openFull, where } from "./diff.js";

const REFRESH_MS = 120000;
const CONFIG = `${appHome()}/github-prs.json`;
const CONFIG_SHOWN = CONFIG.startsWith(home()) ? `~${CONFIG.slice(home().length)}` : CONFIG;
// What the panel shows with no config file yet, and the shape the file takes.
const EXAMPLE = `{
  "repos": ["owner/repo", "owner/other-repo"],
  "jira": {
    "projects": ["ABC"],
    "reviewing": "Reviewer = currentUser() AND statusCategory != Done",
    "inReview": "In Review"
  }
}`;

// The config, checked. "jira" is optional: without it there are no ticket keys, no Reviewing group and no move button.
// jira.projects: ticket prefixes found in branches and titles, any case ("abc-123-fix" counts).
// jira.reviewing: JQL for the tickets you review. jira.inReview: the status "→ In Review" moves a ticket to.
function readConfig(text) {
  const c = JSON.parse(text);
  const repos = (c.repos ?? []).filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r));
  if (!repos.length) throw new Error(`"repos" needs at least one "owner/name" in ${CONFIG}`);
  const j = c.jira;
  const jira = j?.projects?.length && j.reviewing ? {
    re: new RegExp(`\\b(?:${j.projects.map((p) => String(p).replace(/[^\w]/g, "")).join("|")})-\\d+\\b`, "gi"),
    reviewing: String(j.reviewing), inReview: String(j.inReview ?? "In Review"),
  } : null;
  const machine = typeof c.machine === "string" && c.machine.trim() ? c.machine.trim() : null;
  return { repos, jira, machine };
}

// What people type on first run: owner/name or GitHub links (https, ssh), separated by spaces or commas.
const parseRepos = (text) => [...new Set(text.split(/[\s,]+/)
  .map((s) => s.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\/|^git@github\.com:/, "").replace(/\.git$/, "").split("/").slice(0, 2).join("/"))
  .filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r)))];

// jira-cli through an interactive run of the user's shell: its token usually lives in the rc file, which exec doesn't load.
// One command line, each argument single-quoted ('\'' for a quote inside), which bash, zsh and fish all read the same.
const quote = (a) => `'${String(a).replace(/'/g, `'\\''`)}'`;
const jira = (args) => exec("sh", ["-c", 'exec "${SHELL:-/bin/sh}" -ic "$1"', "sh", `jira ${args.map(quote).join(" ")}`], { timeout: 60000, on: where() });

const FIELDS = `number title url isDraft updatedAt headRefName additions deletions author { login }
  latestOpinionatedReviews(first: 20) { nodes { state } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;
// One query per repo: all seven in one query nears GitHub's ~10s limit and comes back 502.
const query = (full) => `query { viewer { login } repository(owner: "${full.split("/")[0]}", name: "${full.split("/")[1]}") {
  pullRequests(states: OPEN, first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${FIELDS} } } } }`;

function age(iso) {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}

function shape(n, full, keyRe) {
  const reviews = n.latestOpinionatedReviews?.nodes ?? [];
  const keys = keyRe ? [...new Set((`${n.headRefName} ${n.title}`.match(keyRe) ?? []).map((k) => k.toUpperCase()))] : [];
  const short = full.split("/")[1];
  return {
    key: `${full}#${n.number}`, repo: full, short,
    number: n.number, title: n.title, url: n.url, draft: n.isDraft, updated: n.updatedAt,
    branch: n.headRefName, author: n.author?.login ?? "ghost", add: n.additions, del: n.deletions, keys,
    ci: n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null,
    approvals: reviews.filter((r) => r.state === "APPROVED").length,
    changes: reviews.some((r) => r.state === "CHANGES_REQUESTED"),
    text: `${n.title} #${n.number} ${n.headRefName} ${keys.join(" ")}`.toLowerCase(),
  };
}

// Every word must match: "@name" against the author, anything else against title, #, branch or ticket.
function matches(pr, query) {
  return query.split(/\s+/).every((w) => w.startsWith("@") ? pr.author.toLowerCase().includes(w.slice(1)) : pr.text.includes(w));
}

function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}

export default class GithubPrs extends View {
  init(_props, cx) {
    if (props()?.full) {
      // The full-size modal: follows shared "github-prs.full" (set by Expand); toggle and Expand find it by "github-prs.modal".
      this.full = true; this.fullKey = null;
      this.listen(cx);
      setShared("github-prs.modal", props().overlay);
      this.syncFull(cx);
      cx.timer.every(300, (cx) => this.syncFull(cx));
      return;
    }
    this.prs = []; this.byRepo = {}; this.reviewKeys = []; this.me = null; this.cfg = null; this.cfgError = null;
    this.expanded = new Set(load("expanded", ["reviewing", "mine"]));
    this.query = ""; this.open = null; this.confirming = null; this.busy = null; this.status = {};
    this.error = null; this.jiraError = null; this.loaded = false;
    this.input = InputState.new({ placeholder: "Search title, #, branch or ticket · @author" });
    this.input.on("change", (_e, cx) => { this.query = this.input.value().trim().toLowerCase(); cx.notify(); });
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.setupInput = InputState.new({ placeholder: "owner/repo, or a GitHub link" });
    this.setupInput.on("submit", (_e, cx) => this.saveRepos(cx));
    this.setupError = null;
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (cx) => this.refresh(cx));
    // Until there's a config, look for it often, so a new file shows up without a click.
    cx.timer.every(5000, (cx) => { if (!this.cfg) this.refresh(cx); });
    this.listen(cx);
    this.here = null; this.hereKey = null; this.repoOf = {};
    this.syncHere(cx);
    cx.timer.every(1000, (cx) => this.syncHere(cx));
  }

  // First run: writes the config from the setup box. Only offered while the file doesn't exist (null = create).
  saveRepos(cx) {
    const repos = parseRepos(this.setupInput.value());
    if (!repos.length) { this.setupError = "Type at least one repo as owner/name or a GitHub link."; cx.notify(); return; }
    cx.spawn(async (cx) => {
      try { await writeTextFile(CONFIG, JSON.stringify({ repos }, null, 2) + "\n", null); this.setupError = null; this.refresh(cx); }
      catch (e) { this.setupError = `Couldn't write ${CONFIG}: ${e.message ?? e}`; cx.notify(); }
    });
  }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(CONFIG);
        this.cfg = text === null ? null : readConfig(text);
        this.cfgError = null;
      } catch (e) { this.cfgError = `${CONFIG}: ${e.message ?? e}`; } // keeps the last good config
      const cfg = this.cfg;
      setShared("github-prs.machine", cfg?.machine ?? null);
      if (!cfg) { this.prs = []; this.byRepo = {}; this.loaded = false; this.loading = false; cx.notify(); return; }
      const [reviewing, ...repos] = await Promise.allSettled([
        cfg.jira ? jira(["issue", "list", "-q", cfg.jira.reviewing, "--plain", "--columns", "key", "--no-headers"]) : null,
        ...cfg.repos.map(async (repo) => {
          const r = await exec("gh", ["api", "graphql", "-f", `query=${query(repo)}`], { timeout: 60000, on: where() });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
          return JSON.parse(r.stdout).data;
        }),
      ]);
      const failed = [];
      repos.forEach((res, i) => {
        // A failed repo keeps its last list rather than emptying.
        if (res.status !== "fulfilled") { failed.push(`${cfg.repos[i]}: ${res.reason?.message ?? res.reason}`); return; }
        this.me = res.value.viewer.login;
        this.byRepo[cfg.repos[i]] = (res.value.repository?.pullRequests?.nodes ?? []).map((n) => shape(n, cfg.repos[i], cfg.jira?.re));
      });
      this.prs = cfg.repos.flatMap((r) => this.byRepo[r] ?? []);
      this.error = failed.length ? failed.join("\n") : null;
      this.loaded = this.loaded || failed.length < cfg.repos.length;
      // jira-cli exits non-zero with "No result found" when the list is empty.
      const j = reviewing.status === "fulfilled" ? reviewing.value : null;
      if (!cfg.jira) { this.reviewKeys = []; this.jiraError = null; }
      else if (j && (j.code === 0 || /No result found/.test(j.stderr + j.stdout))) {
        this.reviewKeys = j.code === 0 ? (j.stdout.match(cfg.jira.re) ?? []).map((k) => k.toUpperCase()) : [];
        this.jiraError = null;
      } else this.jiraError = j ? (j.stderr || j.stdout).trim() : String(reviewing.reason);
      this.loading = false; cx.notify();
    });
  }

  toggle(id, cx) {
    if (this.expanded.has(id)) this.expanded.delete(id); else this.expanded.add(id);
    try { localStorage.setItem("expanded", JSON.stringify([...this.expanded])); } catch {}
    cx.notify();
  }

  diff(pr, cx) {
    this.current = { repo: pr.repo, number: pr.number, title: pr.title, url: pr.url };
    this.viewer = cx.new(PrDiff, this.current);
    setShared("github-prs.last", this.current); // cmd-` with nothing expanded yet shows this one
    cx.notify();
  }

  copy(pr, cx) {
    cx.write_to_clipboard(pr.url);
    notify({ title: "Link copied", body: pr.key, level: "success", timeout: 2000 });
  }

  // Key commands. "toggle" (cmd-`) goes to the modal's copy once it exists, else to the panel, which opens it.
  // Commands reach shown copies only: the modal stays open (drawing nothing while hidden), so it always hears it.
  listen(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "toggle" && (this.full || !shared("github-prs.modal"))) toggleFull();
        if (c === "refresh" && !this.full) this.refresh(cx);
      }
    });
  }

  // The Jira status of a PR's tickets, fetched when its row opens. A key Jira doesn't know is left out.
  loadStatus(keys, cx) {
    cx.spawn(async (cx) => {
      const r = await jira(["issue", "list", "-q", `key in (${keys.join(", ")})`, "--plain", "--columns", "key,status", "--no-headers"]).catch(() => null);
      if (r?.code !== 0) return;
      for (const line of r.stdout.split("\n")) {
        const [key, status] = line.split("\t").map((x) => x.trim());
        if (key && status) this.status[key.toUpperCase()] = status;
      }
      cx.notify();
    });
  }

  moveToReview(pr, keys, cx) {
    this.busy = pr.key; this.busyLabel = "Moving ticket…"; cx.notify();
    cx.spawn(async (cx) => {
      for (const key of keys) {
        const status = this.cfg.jira.inReview;
        const r = await jira(["issue", "move", key, status]).catch((e) => ({ code: 1, stderr: String(e) }));
        if (r.code === 0) this.status[key] = status;
        notify(r.code === 0 ? { title: `Moved to ${status}`, body: key, level: "success" }
          : { title: `Couldn't move ${key}`, body: (r.stderr || r.stdout).trim(), level: "error" });
      }
      this.busy = null; cx.notify();
    });
  }

  approve(pr, cx) {
    this.confirming = null; this.busy = pr.key; this.busyLabel = "Approving…"; cx.notify();
    cx.spawn(async (cx) => {
      const r = await exec("gh", ["pr", "review", String(pr.number), "-R", pr.repo, "--approve"], { timeout: 60000, on: where() });
      this.busy = null;
      if (r.code === 0) { notify({ title: "Approved", body: pr.key, level: "success" }); this.refresh(cx); }
      else notify({ title: "Approve failed", body: (r.stderr || r.stdout).trim(), level: "error" });
      cx.notify();
    });
  }

  action(id, label, t, onClick, opts = {}) {
    return div().id(id).h(24).px(9).flex().items_center().rounded(6).text_size(11.5).cursor_pointer()
      .bg(opts.solid ? t.solid : t.raised).text_color(opts.solid ? t.solid_foreground : opts.danger ? t.ansi1 : t.foreground)
      .border_1().border_color(opts.solid ? t.solid : t.border).hover((s) => s.opacity(0.85))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  row(pr, group, t) {
    const id = `${group}-${pr.key}`, open = this.open === id, mine = pr.author === this.me;
    // Tickets already in the review status show as a green label; the rest get the move button, with their status once known.
    const inReview = this.cfg?.jira?.inReview ?? "", jiraOn = pr.keys.length > 0 && !this.jiraError;
    const reviewed = pr.keys.filter((k) => this.status[k]?.toLowerCase() === inReview.toLowerCase());
    const toMove = pr.keys.filter((k) => !reviewed.includes(k));
    const ci = pr.ci === "SUCCESS" ? t.ansi2 : pr.ci === "FAILURE" || pr.ci === "ERROR" ? t.ansi1 : pr.ci ? t.blocked : t.dim;
    const meta = h_flex().gap(6).items_center().text_size(11).text_color(t.dim)
      .child(div().size(7).flex_none().rounded(4).bg(ci))
      .child(div().flex_none().child(`${pr.short}#${pr.number}`))
      .child(div().min_w(0).truncate().text_color(t.muted).child(pr.author))
      .when(pr.draft, (e) => e.child(div().flex_none().px(4).rounded(3).border_1().border_color(t.border).text_size(10).child("draft")))
      .when(pr.approvals > 0, (e) => e.child(div().flex_none().text_color(t.ansi2).child(`✓${pr.approvals}`)))
      .when(pr.changes, (e) => e.child(div().flex_none().text_color(t.ansi1).child("changes")))
      .child(div().flex_1())
      .child(div().flex_none().text_color(t.ansi2).child(`+${pr.add}`))
      .child(div().flex_none().text_color(t.ansi1).child(`−${pr.del}`))
      .child(div().flex_none().child(age(pr.updated)));
    const actions = h_flex().gap(5).pt(6).flex_wrap()
      .child(this.action(`diff-${id}`, "Diff", t, (cx) => this.diff(pr, cx), { solid: true }))
      .child(this.action(`open-${id}`, "Open", t, (cx) => cx.spawn(async () => { await openUrl(pr.url); })))
      .child(this.action(`copy-${id}`, "Copy link", t, (cx) => this.copy(pr, cx)))
      // Hidden while the Jira query fails (jira-cli missing or signed out): the Reviewing group shows why.
      .when(jiraOn && reviewed.length > 0, (e) => e.child(h_flex().h(24).px(9).gap(5).items_center().rounded(6).text_size(11.5)
        .border_1().border_color(t.ansi2 + "88").bg(t.ansi2 + "1f").text_color(t.ansi2).child(`✓ ${reviewed.join(", ")} · ${inReview}`)))
      .when(jiraOn && toMove.length > 0 && this.busy !== pr.key, (e) => e.child(this.action(`jira-${id}`,
        `${toMove.map((k) => this.status[k] ? `${k} (${this.status[k]})` : k).join(", ")} → ${inReview}`, t, (cx) => this.moveToReview(pr, toMove, cx))))
      .when(!mine && this.busy !== pr.key, (e) => this.confirming === id
        ? e.child(this.action(`yes-${id}`, "Confirm approve", t, (cx) => this.approve(pr, cx), { danger: true }))
          .child(this.action(`no-${id}`, "Cancel", t, (cx) => { this.confirming = null; cx.notify(); }))
        : e.child(this.action(`approve-${id}`, "Approve", t, (cx) => { this.confirming = id; cx.notify(); })))
      .when(this.busy === pr.key, (e) => e.child(div().text_size(11).text_color(t.dim).child(this.busyLabel)));
    return v_flex().id(`pr-${id}`).flex_none().px(10).py(7).gap(3).rounded(8).cursor_pointer()
      .when(open, (e) => e.bg(t.selected)).hover((s) => s.bg(open ? t.selected : t.hover))
      .on_click((_e, cx) => {
        this.open = open ? null : id; this.confirming = null;
        if (!open && this.cfg?.jira && pr.keys.length && !this.jiraError) this.loadStatus(pr.keys, cx);
        cx.notify();
      })
      .child(div().text_size(12.5).when(!open, (e) => e.truncate()).child(pr.title))
      .child(meta)
      .when(open, (e) => e.child(div().text_size(11).text_color(t.muted).truncate().child(pr.branch)).child(actions));
  }

  group(id, label, prs, t, extra = []) {
    const searching = Boolean(this.query);
    const shown = searching ? prs.filter((p) => matches(p, this.query)) : prs;
    if (searching && !shown.length) return [];
    const expanded = searching || id === "worktree" || this.expanded.has(id);
    const header = h_flex().id(`group-${id}`).flex_none().h(30).px(8).gap(6).items_center().rounded(7).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.toggle(id, cx))
      .child(svg(`mods/files/chevron-${expanded ? "down" : "right"}.svg`).size(12).text_color(t.dim))
      .child(div().font_semibold().text_size(12.5).child(label))
      .child(div().text_size(11).text_color(t.dim).child(String(shown.length)));
    if (!expanded) return [header];
    const empty = !shown.length && !extra.length
      ? [div().flex_none().pl(26).pb(4).text_size(11.5).text_color(t.dim).child("None open")] : [];
    return [header, ...extra, ...empty, ...shown.map((pr) => this.row(pr, id, t))];
  }

  // The repo and branch of the focused pane (the agent you're talking to), for the "This worktree" group.
  // A branch name can exist in several repos, so the repo comes from the folder's origin remote (cached per folder).
  syncHere(cx) {
    const f = focused();
    const pane = panes().find((p) => p.pane === f?.pane) ?? panes().find((p) => p.focused && p.terminal);
    const cwd = pane?.cwd ?? null, branch = pane?.branch ?? null;
    // A terminal in a space on another machine: its git runs there.
    const machine = spaces().find((s) => s.tabs.some((t) => t.id === pane?.tab))?.machine ?? null;
    // Local changes open on this folder, and send notes to this terminal (the agent you were talking to).
    this.hereLoc = cwd && branch ? { cwd, on: machine, branch, terminal: pane?.terminal ?? null, title: pane?.name || pane?.title || null } : null;
    const key = `${machine}|${cwd}|${branch}`, at = `${machine}|${cwd}`;
    if (key === this.hereKey) return;
    this.hereKey = key;
    if (!cwd || !branch) { this.here = null; cx.notify(); return; }
    cx.spawn(async (cx) => {
      if (!(at in this.repoOf)) {
        const r = await exec("git", ["-C", cwd, "remote", "get-url", "origin"], { timeout: 10000, on: machine }).catch(() => null);
        this.repoOf[at] = r?.code === 0 ? /([^/:]+?)(?:\.git)?$/.exec(r.stdout.trim())?.[1] ?? null : null;
      }
      if (this.hereKey !== key) return;
      this.here = this.repoOf[at] ? { repo: this.repoOf[at], branch } : null;
      cx.notify();
    });
  }

  // Opens the focused terminal's repo, uncommitted or whole branch, in the full modal.
  localRow(t) {
    const loc = this.hereLoc;
    return h_flex().id("gh-local").flex_none().mx(2).mb(4).px(10).py(7).gap(8).items_center().rounded(8).cursor_pointer()
      .border_1().border_color(t.border).hover((s) => s.bg(t.hover))
      .on_click(() => openFull({ local: loc, title: "Local changes" }))
      .child(div().flex_none().text_color(t.accent).child("◆"))
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_size(12.5).child("Local changes"))
        .child(div().text_size(11).text_color(t.dim).truncate().child(`${loc.cwd.split("/").pop()} · ${loc.branch}`)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child("Review"));
  }

  async close() {
    if (this.full) setShared("github-prs.modal", null);
  }

  syncFull(cx) {
    const pr = shared("github-prs.full");
    const key = pr?.local ? `local:${pr.local.on}|${pr.local.cwd}|${pr.local.terminal}` : pr?.repo ? `${pr.repo}#${pr.number}` : null;
    if (key === this.fullKey) return;
    this.fullKey = key;
    this.viewer = key ? cx.new(PrDiff, { ...pr, full: true }) : null;
    cx.notify();
  }

  render(cx) {
    const t = theme();
    if (this.full) {
      // Hidden, it draws nothing, so the overlay is 0×0 and blocks nothing. Shown, it fills the window less a margin.
      if (!shared("github-prs.shown")) return div();
      const zoom = settings().zoom ?? 1, view = window.viewport_size();
      return v_flex().id("gh-full").w(view.width / zoom - 40).h(view.height / zoom - 40)
        .rounded(10).overflow_hidden().border_1().border_color(t.border).shadow_lg().bg(t.background).text_color(t.foreground)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()) // a window overlay drags on presses it doesn't stop
        .child(this.viewer ?? div().p(16).text_color(t.dim).child("Open a PR's diff in the GitHub panel and click Expand."));
    }
    const keys = new Set(this.reviewKeys), here = this.here;
    const isHere = (p) => !!here && p.short === here.repo && p.branch === here.branch;
    const isReviewing = (p) => p.keys.some((k) => keys.has(k));
    // Every group lists the focused worktree's PR first, then PRs you review on Jira, then the rest (newest update first).
    const rank = (p) => isHere(p) ? 0 : isReviewing(p) ? 1 : 2;
    const prs = [...this.prs].sort((a, b) => rank(a) - rank(b));
    const reviewing = prs.filter(isReviewing), herePrs = prs.filter(isHere);
    const orphans = this.reviewKeys.filter((k) => !reviewing.some((p) => p.keys.includes(k)));
    const note = (text, color) => div().flex_none().pl(26).pb(4).text_size(11.5).text_color(color).child(text);
    const reviewExtra = this.jiraError ? [note(`Jira: ${this.jiraError}`, t.ansi1)]
      : orphans.map((k) => note(`${k} · no open PR found`, t.dim));

    const problem = [this.cfgError, this.error].filter(Boolean).join("\n");
    const errorNote = problem ? [div().flex_none().p(8).text_size(11.5).text_color(t.ansi1).child(problem)] : [];
    const setup = [div().flex_none().p(10).gap(8).flex().flex_col().text_size(11.5).text_color(t.dim)
      .child(div().text_size(12.5).text_color(t.foreground).child("Which repos should this panel show?"))
      .child(h_flex().gap(6).items_center()
        .child(div().id("gh-setup").flex_1().h(30).px(10).flex().items_center().rounded(8).border_1().border_color(t.border)
          .cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.setupInput).h_full().text_size(12).text_color(t.foreground)))
        .child(this.action("gh-setup-save", "Show PRs", t, (cx) => this.saveRepos(cx), { solid: true })))
      .when(!!this.setupError, (e) => e.child(div().text_color(t.ansi1).child(this.setupError ?? "")))
      .child("Several at once: separate them with spaces or commas. Needs the GitHub CLI signed in (gh auth login).")
      .child(`The list is saved to ${CONFIG_SHOWN}. Edit it there later to add repos, or the optional "jira" part:`)
      .child(div().p(8).rounded(6).bg(t.raised).font_family(settings().font_family ?? "JetBrains Mono").text_color(t.muted).child(EXAMPLE))];
    const items = !this.cfg && !this.loading ? [...errorNote, ...(this.cfgError ? [] : setup)] : !this.loaded ? [...errorNote, ...(this.error ? [] : [div().p(8).text_color(t.dim).child("Loading pull requests…")])]
      : [
        ...errorNote,
        ...(herePrs.length ? this.group("worktree", `This worktree · ${here.branch}`, herePrs, t) : []),
        ...(this.hereLoc && !this.query ? [this.localRow(t)] : []),
        ...(this.cfg.jira ? this.group("reviewing", "Reviewing (Jira)", reviewing, t, this.query ? [] : reviewExtra) : []),
        ...this.group("mine", "Mine", prs.filter((p) => p.author === this.me), t),
        ...this.cfg.repos.flatMap((r) => this.group(`repo:${r}`, r.split("/")[1], prs.filter((p) => p.repo === r), t)),
      ];
    if (this.loaded && this.query && !items.length) items.push(div().p(8).text_color(t.dim).child("No matching pull requests"));

    const panel = v_flex().id("github-prs").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background)
      .border_1().border_color(t.border).text_color(t.foreground).text_size(13);
    if (this.viewer) return panel
      .child(h_flex().h(34).flex_none().px(8).items_center().border_b(1).border_color(t.border)
        .child(div().id("gh-back").h(26).px(8).flex().items_center().rounded(6).text_size(12).text_color(t.muted).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.viewer = null; cx.notify(); }).child("← Pull requests")))
      .child(div().flex_1().min_h(0).child(this.viewer));

    return panel
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("GitHub"))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(`${this.prs.length} open`))
        .child(div().flex_1())
        .child(div().id("gh-refresh").text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => this.refresh(cx)).child(this.loading ? "Loading…" : "Refresh")))
      .child(div().flex_none().p(8).border_b(1).border_color(t.border)
        .child(div().id("gh-search").h(30).px(10).flex().items_center().rounded(8).border_1().border_color(this.typing ? t.accent : t.border)
          .cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground))))
      // overflow_y_scrollbar() wraps the list and loses its flex size; scroll an absolute child instead (as Changes does).
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("gh-list").absolute().inset_0().overflow_y_scroll().p(6).gap(1).children(items))
        .child(Scrollbar.vertical("gh-list").absolute().inset_0()));
  }
}
