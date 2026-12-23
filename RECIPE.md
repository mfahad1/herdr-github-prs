# GitHub PRs

A right-hand panel that lists the open pull requests of the repos you name, with the PR for your current branch and the ones waiting on your review first. Pick one and its diff opens in the panel. Expand it to fill the window, in unified or split view with a divider you can drag, and press Cmd+backtick to hide or bring it back without losing your place. Select and copy code, read everyone's review threads under the lines they're on, click a line number or Reply to write a draft right there, and post your drafts as one review. Local changes shows the focused terminal's repo the same way before there's a PR, and sends your notes to the agent working there. Optional Jira grouping, and it can run gh on another computer in your Herdr setup.

![GitHub PRs](preview.png)

## What you see

**The panel** (docks right, 380px):

- A 42px header: "GitHub", a small bordered badge with the open count ("168 open"), and a dim "Refresh" link on the right. It reads "Loading…" while a refresh runs.
- A 30px search field with 8px corners. Its border turns `accent` while you type. Placeholder: "Search title, #, branch or ticket · @author".
- Collapsible groups. Each has a 30px header with a 12px chevron, a semibold 12.5px label and a dim count:
  1. **This worktree · `<branch>`**: the PR whose repo and branch match the focused pane. Always open, and only there when such a PR exists.
  2. **Reviewing (Jira)**: PRs whose ticket key is in your Jira review query. Only shown when Jira is configured. Keys with no open PR appear as dim notes, and a Jira failure appears as a red note.
  3. **Mine**: PRs you authored.
  4. One group per configured repo, labeled with the repo name.
- **Local changes**, a bordered row under the worktree's group (first when there is none): an `accent` ◆, the folder and branch in `dim`, and "Review" on the right. It shows once the PR list has loaded and the focused terminal is on a git branch, and hides while you search.
- PR rows with 8px corners. The title is 12.5px and truncated. Under it, an 11px line: a 7px CI dot (`ansi2` passing, `ansi1` failed or errored, `blocked` pending, `dim` none), `repo#123`, the author, a "draft" badge, `✓N` approvals, a red "changes" when changes were requested, then `+adds` in `ansi2`, `−dels` in `ansi1` and the age (`12m`, `3h`, `2d`).
- With no config file, the panel asks "Which repos should this panel show?" above a 30px text field and a solid "Show PRs" button. It takes `owner/name` or GitHub links (https, ssh, even a PR link), separated by spaces or commas. Enter or the button writes `{"repos": [...]}` to the config file with `writeTextFile` (expected `null`, so it only ever creates the file) and loads the list. Below it: a dim note that the GitHub CLI must be signed in, the config path shown with `~`, and the full example config including the optional `jira` part. A bad entry shows a red line.

**The diff** (in the panel, or the modal):

- A header with the PR title, `repo#123 · N files +adds −dels`, and the buttons Review (N), Refresh, GitHub, and "Expand ⌘`" (in the panel) or "Hide ⌘`" (in the modal).
- A 34px bar. On the left, a file button with a chevron, `i/N` and the file's path; it shows or hides the file list. On the right: "Copy ⌘C" (while code is selected), Drafts (N) while you have drafts ("Hide drafts" while the review panel is open; it toggles that panel), Viewed ("✓ Viewed" when ticked), Split or Unified, ↑ and ↓ (previous and next file). Viewed ticks are GitHub's own: `files(first:100){ nodes{ path viewerViewedState } }` in the threads query (only VIEWED counts; DISMISSED means the file changed since), and `markFileAsViewed` / `unmarkFileAsViewed` with the PR id and path. The tick changes at once and reverts with an error notice if GitHub refuses. The header adds "· N viewed" after the file count.
- A file list, 210px by default. The 5px edge to its right (a 1px `border` line) drags it between 140px and 520px, `accent` tint on hover and while dragging; double-click goes back to 210px; the width is kept in localStorage. On top, a two-way switch in a `raised` box: "By path" (git's order) and "By dependency", remembered in localStorage. By dependency fetches each changed file's text at the PR head in one GraphQL query per 50 files (`object(expression:"<oid>:<path>"){ ... on Blob{ text } }`), reads its `import`/`from`/`require` specifiers, matches relative ones by resolved path and others by path suffix after stripping `@/`, `~/` or `#/` (extension and `/index` ignored), then sorts so each file follows the changed files it imports. Test files (in `__tests__/`, `test/` or `tests/`, or named `*.test.*` or `*.spec.*`) all go last. Among files that are free to go next, it picks one that imports the file just placed, then fewer added import lines, then path order. In an import cycle it takes the file with the fewest unplaced imports. Changing the order keeps the picked file. Each file shows a 14px Viewed tick box (filled `ansi2` with ✓ when ticked; its click doesn't pick the file; a ticked file's name is `dim`), its status letter (A `ansi2`, D `ansi1`, R `accent`, M `blocked`), its name, `+`/`−` counts and its folder.
- The diff in the settings font at 11.5px, 20px per line. Line numbers, a `+`/`−` sign, and added and removed lines tinted `ansi2` or `ansi1` at alpha `18`. Hunk headers sit on a `raised` row. Long lines wrap. Split view pairs each run of deletions with the additions after it. A 7px divider between the halves shows a column-resize cursor and an `accent` tint on hover. Dragging it moves the split between 15% and 85% of the width, each half wraps at its own width, and the position is saved (`localStorage` "split-at"). Double-click it for 50/50.
- Selected code is shaded `#67a5e8`.
- A ▸ marks the line you're commenting on, and a ● marks lines that already have a draft.
- The modal fills the window less 40px, with 10px corners, a border and a large shadow.

## How it behaves

- The PR list refreshes every 2 minutes and on Refresh. The config file is read again on every refresh. While there's no config, the panel checks for it every 5 seconds.
- The "This worktree" group follows the focused pane within a second. Inside every group, the worktree's PR sorts first, then PRs you review, then the rest by last update.
- Search matches every word: `@name` against the author, anything else against title, number, branch or ticket key. Groups with no match disappear.
- Clicking a group header opens or closes it, and the panel remembers which ones are open. Clicking a PR opens it to show its branch and the actions: **Diff**, **Open** (system browser), **Copy link**, **`KEY` → In Review** (moves the Jira ticket to the `inReview` status, so the label shows your board's name for it; only with Jira, and hidden while the Jira query fails, for example when jira-cli is missing or signed out). Opening a PR fetches its tickets' statuses (`jira issue list -q "key in (…)" --columns key,status`). A ticket already in the `inReview` status shows as a green "✓ KEY · In Review" label instead of the button, and the button names each other ticket's status: "KEY (In Progress) → In Review", and **Approve**, which asks "Confirm approve" first and isn't offered on your own PRs.
- **Diff** shows the PR in the panel, with "← Pull requests" to go back. **Expand** opens it in the modal.
- ⌘` hides and shows the modal. Hidden, it draws nothing, so the window works normally underneath, and showing it again returns the same file, scroll and selection. The first ⌘` opens the modal on the last PR you viewed.
- In the code, drag to select across lines. Double-click selects a word and triple-click a line. Shift-click extends the selection, ⌘C copies it, and Esc clears it. In split view a selection stays on the side where it started. Copied text has no line numbers or `+`/`−` signs.
- ⌘F opens a search row that finds text in every file of the diff. Enter or ⌘G goes to the next match, ⇧Enter or ⇧⌘G to the previous one, and Esc closes it. ⌘C, ⌘F and ⌘G are bound with `cx.bind_keys` in the diff's own key context, so they beat the global keys only while the diff has focus.
- Clicking a hunk header shows the unchanged lines it stands for, and clicking again hides them. The text is the file at the PR's head, fetched the first time (from disk in Local changes). A PR takes no comments on those lines.
- Your own comments, drafts and posted ones, have an Edit link that opens the comment box with the text in it (`updatePullRequestReviewComment`).
- Clicking a line number picks that line for a comment. A comment box opens right under that line, inside the diff, as on GitHub: a dim "Comment on line N (new side)" label, a bordered 84px text box, and Cancel, Comment now and a solid Add draft on the right (⌘↩ adds a draft, Esc cancels). Changed lines in split view also get an Old side / New side switch. Drafts go into your pending GitHub review right away, but others can't see them until you post. Comment now posts at once through REST (`pulls/N/comments`, or `comments/ID/replies` in a thread). GitHub refuses that while you have a pending review, so with drafts the button is gone and the label adds "· goes into your review in progress".
- Review threads sit under the lines they're on: on that side's half in split view, full width in unified. Each is a bordered box (accent border, `raised` background) with every comment's author in semibold, its age, and the text wrapped in the code font. Your drafts carry an accent "Pending" badge and a red Delete on the right. A "Reply…" field ends each thread and opens the comment box under it; a reply goes into your pending review too. Resolved threads fold to one dim line ("▸ Resolved · 2 comments · author: first words") and open on click. Outdated threads, whose line is gone from the current diff, stay on GitHub.
- List rows can't have their own click handlers in Herdr, so the diff places a press in a thread or comment box by position. That's also why those boxes draw in the code font: their wrapped height is known before they're drawn.
- **Review** in the header turns into a solid **Finish review (N)** once you have drafts. It opens a panel with "Finish your review: N draft comments go out with it", your drafts with × to delete each one (each row's `file:line` in `accent`; clicking a row picks that file, unfolds its thread if resolved, and scrolls the thread to the middle of the diff with `scroll_to_item(index, "center")`), a bordered summary box (optional when you have drafts), and a solid Comment, Request changes and Approve. If GitHub wants a summary, it says so and the panel shows its error. Each button turns into "Post Comment?" (and so on) and posts on the second click. Request changes and Approve aren't offered on your own PRs.
- **Local changes** opens the modal with `{ local: { cwd, on, branch, terminal } }`. A switch picks Uncommitted (`git diff HEAD`) or Whole branch (from the merge base with the default branch to the working tree), plus up to 300 untracked files. Git runs on the terminal's machine with `--no-optional-locks`. A Viewed tick holds until that file's diff changes. Notes and ticks are kept in localStorage per repo, machine and scope. **Send to agent (N)** lists the live agent sessions (`hc ls --json`) in that repo, the one you came from first, and sends all notes as one message with `hc send`. Copy puts the message on the clipboard.
- The palette has "GitHub: show or hide the PR diff" and "GitHub: refresh pull requests".

## Built from

- `mods/github-prs/main.js`, the panel. With `props.full` it is the modal instead: a window overlay (`kind: "window"`, `frame: "none"`, `key: "github-pr-full"`, `keep: true`) that renders an empty `div()` while hidden.
- `mods/github-prs/diff.js`, the diff view (`PrDiff`), plus `openFull`, `toggleFull` and `openUrl`.
- Config: `~/.config/herdr-app/github-prs.json`, outside the mod folder so updates don't overwrite it:

  ```json
  {
    "repos": ["owner/repo", "owner/other-repo"],
    "jira": {
      "projects": ["ABC"],
      "reviewing": "Reviewer = currentUser() AND statusCategory != Done",
      "inReview": "In Review"
    }
  }
  ```

  `repos` is required. `jira` is optional: `projects` are the ticket prefixes found in branch names and titles, `reviewing` is the JQL for tickets you review, and `inReview` is the status the move button sets. `machine` is optional too: the name of a machine Herdr is connected to (as its sidebar shows it). With it, every `gh` and `jira` call runs there through `exec`'s `on`, so a laptop can use another computer's logins. Without it they run on this computer.
- Programs: `gh` (signed in), `git`, and optionally [jira-cli](https://github.com/ankitpokhrel/jira-cli) as `jira`. Open uses `open`, `xdg-open` or `rundll32` by platform.
- GitHub data comes from `gh api graphql`: one query per repo for open PRs, plus `reviewThreads` for the comments on a PR, and `addPullRequestReview`, `addPullRequestReviewThread`, `addPullRequestReviewThreadReply`, `deletePullRequestReviewComment` and `submitPullRequestReview` for drafts and reviews. Diffs come from `gh pr diff`, and approving from the list uses `gh pr review --approve`.
- Shared state: `github-prs.full` (the PR the modal shows), `github-prs.last`, `github-prs.shown`, `github-prs.modal` and `github-prs.machine` (the config's `machine`, set on each refresh, so the modal's `gh` calls run in the same place).
- Commands: `github-prs.toggle` and `github-prs.refresh`, read with `nextCommand()`. `keys.json` binds ⌘` to the first.
- The "This worktree" check runs `git remote get-url origin` on the machine of the focused terminal's space (`spaces()[i].machine`), so it also works for terminals on another machine. Open links always run on this computer.
- Uses the shipped `files` mod's `chevron-down.svg` and `chevron-right.svg`. `pr.svg` is the panel icon.

## Watch out

- Rows in a virtual list can't register `on_click` or hold a text selection. Clicks go through the list's `on_item_click`. Selection is drawn by the mod: lines wrap at a column count from the measured width of 100 characters of the code font, and the pointer is mapped to a row and character through the list's `VirtualListScrollHandle`. Event and size positions are window px, so divide them by `settings().zoom`.
- `<mod>.<command>` reaches shown copies only. That's why the modal never closes and only hides: its copy keeps hearing ⌘`. Until the modal exists, the panel has to be in the layout to open it.
- Closing an overlay loses its copy's state. Hiding by rendering nothing keeps it.
- `hc send` waits while the agent's prompt holds unsent text, and Herdr's own `hc()` stops after 30 seconds. So notes go through `~/.local/bin/hc` with a 30 minute limit, and `hc()` is only the fallback. After 3 seconds a notice says what it's waiting for.
- Herdr's `exec` doesn't load your shell's rc file, so `jira` runs through `$SHELL -ic` with each argument single-quoted. That works in bash, zsh and fish.
- GitHub times out (502) when one GraphQL query covers several repos, so it's one query per repo. A repo that fails keeps its last list.
- Lists show the 50 most recently updated open PRs per repo, and a diff shows up to 5,000 lines per file. Asking for 100 with review and CI fields makes GitHub return a 502 on busy repos such as facebook/react.

## Done when

- With no config file, typing `https://github.com/facebook/react, reactjs/react.dev.git` in the setup field and pressing Show PRs writes `{"repos": ["facebook/react", "reactjs/react.dev"]}` and lists their PRs.
- With a config naming two public repos and no `jira`, the panel lists their open PRs under Mine and one group per repo, with no Reviewing group.
- Adding a `jira` section with your project key and review JQL makes Reviewing (Jira) list your review tickets' PRs, and "KEY → In Review" moves a ticket. Set `inReview` if your board calls that status something else, such as "Code Review".
- Diff shows a PR with split and unified views, and ↑/↓ moves between files.
- Expand opens the modal. ⌘` hides it with the window usable underneath, and ⌘` again brings it back on the same file and scroll.
- Dragging over code shades it `#67a5e8`, and ⌘C puts exactly that text on the clipboard.
- Clicking a line number opens a comment box under that line. Typing and pressing ⌘↩ adds a draft, which shows in a thread box under the line with a Pending badge, and Delete or × removes it. With a draft pending, the header shows Finish review (N) and the comment box has no Comment now.
- A PR with review comments shows them under their lines, and Reply… on a thread adds a draft reply to it.
- Focusing a terminal in a checked-out PR branch shows "This worktree · branch" at the top.
- Local changes on a branch with an edited file and a new file lists both under Uncommitted, and the branch's commits too under Whole branch. A note shows under its line, and Copy puts it on the clipboard with its file and line.
- `herdr-app check ~/.config/herdr-app/mods/github-prs` passes.
