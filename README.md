# GitHub PRs for Herdr

A mod for the [Herdr](https://herdr.dev) desktop app for reviewing pull requests without leaving Herdr. It doesn't work in the terminal (TUI) version. It lists open PRs for the repos you choose, with yours and the ones waiting on your review first. Click one to read its diff, expand it to fill the window in unified or split view, select and copy code, and read and write review comments right under the lines they're about, as on GitHub. Your comments stay drafts until you post them as one review.

It also shows work that has no PR yet. Local changes opens the diff of the repo you're working in, uncommitted or the whole branch, and sends your notes to the agent working there. See [Review your changes before there's a PR](#review-your-changes-before-theres-a-pr).

It also works from a second computer that has no GitHub or Jira login. If Herdr there is connected to your main machine, point the mod at that machine and it runs every `gh` and `jira` call there, with the logins you already set up. Nothing gets installed or signed in on the second computer. See [Use another computer's logins](#optional-extras).

![Split diff with a draft comment](screenshots/comment.png)

## Install

You need the [GitHub CLI](https://cli.github.com), signed in with `gh auth login`.

Ask your Herdr agent:

> Add the mod at github.com/mfahad1/herdr-github-prs

It reads [RECIPE.md](RECIPE.md) and the files, copies the mod into `~/.config/herdr-app/mods/`, adds the ⌘\` shortcut and checks that it loads.

Or paste this in a terminal:

```sh
git clone https://github.com/mfahad1/herdr-github-prs ~/herdr-github-prs
cp -R ~/herdr-github-prs/mods/github-prs ~/.config/herdr-app/mods/
```

The GitHub panel appears on the right. It asks which repos to show:

![First run: type the repos to show](screenshots/setup.png)

Type `owner/name` or paste GitHub links, separated by spaces, and click Show PRs. That's it.

### Optional extras

- **A key to show and hide the diff.** Add `` "cmd-`": "github-prs.toggle" `` to the `global` section of `~/.config/herdr-app/keys.json`. Without it, use "GitHub: show or hide the PR diff" in the command palette.
- **Use another computer's logins.** If Herdr on this computer is connected to another machine where `gh` (and `jira`) are already signed in, add `"machine": "<that machine's name in Herdr's sidebar>"` to `~/.config/herdr-app/github-prs.json`. The mod then runs its GitHub and Jira calls there, and nothing needs installing or signing in on this computer.
- **Jira.** Add a `jira` section to `~/.config/herdr-app/github-prs.json` to group the PRs whose tickets you review and move tickets to your review status. A ticket that's already there shows a green label instead of the button. That's "In Review" unless you set `inReview` to your board's name for it. It needs [jira-cli](https://github.com/ankitpokhrel/jira-cli). The panel's first-run screen shows the format, and [RECIPE.md](RECIPE.md) has the details.

### Updating

```sh
cd ~/herdr-github-prs && git pull
cp -R mods/github-prs ~/.config/herdr-app/mods/
```

Your repo list lives in `~/.config/herdr-app/github-prs.json`, outside the mod folder, so updating keeps it.

## What it looks like

The screenshots use public PRs from [facebook/react](https://github.com/facebook/react).

![The PR list in the right panel](screenshots/panel.png)

Split view of [facebook/react#38738](https://github.com/facebook/react/pull/38738):

![Split diff](screenshots/split.png)

Drag the line between the two halves to give either side more room. Double-click it to go back to half and half. The edge between the file list and the diff drags the same way.

The switch above the file list picks the order. By path is git's order. By dependency puts each file after the changed files it imports, so services and queries come before the components that use them. Test files all go last. It reads JavaScript and TypeScript imports, relative paths and aliases like `@/`, from each file at the PR's head.

Tick the box beside a file, or click Viewed in the bar, to mark it reviewed. These are GitHub's own Viewed checkboxes, so they match the PR's Files tab, and the header counts them. A file that changes after you tick it comes back unticked, as on GitHub.

Unified view:

![Unified diff](screenshots/unified.png)

Drag across the code to select it, then press ⌘C or click Copy:

![Selected lines in the diff](screenshots/select.png)

Press ⌘F to search the text of every file in the diff. Enter goes to the next match and Shift+Enter to the previous one.

Click a bar between two changed parts to show the unchanged lines there, and click it again to hide them. You can't comment on those lines, because they aren't part of the PR's diff.

Click a line number and a comment box opens right under that line. Add draft is the default: drafts stay on GitHub as a pending review. When you're done, the solid Finish review button at the top lists your drafts (click one to jump to its line; Drafts (N) in the bar above the diff opens the same list) and posts them all at once as Comment, Request changes or Approve, with an optional summary. Comment now posts a single comment right away instead. It only shows when you have no review in progress, because GitHub refuses single comments while one is pending. The screenshot at the top shows the comment box.

Comments already on the PR show under their lines too, from everyone, with a Reply box at the end of each thread. Your own comments have an Edit link. Resolved threads fold to one line until you click them. This one is from [facebook/react#38032](https://github.com/facebook/react/pull/38032):

![A review thread under its line](screenshots/thread.png)

### Review your changes before there's a PR

Click Local changes in the panel. It opens the repo of the terminal you're in, which doesn't need a PR or a place in your repo list. The row appears once the panel has loaded your PRs. Pick Uncommitted, or Whole branch for everything since the branch left main, including what you haven't committed. New files show too.

It works like a PR's diff, with the same file order, Viewed ticks, search and unchanged lines. Click a line number to write a note. Your notes and ticks stay on your computer.

Send to agent lists the agent sessions running in that repo, with the one you came from picked first. Your notes go to it as one message, each with its file, line and code. If that agent's prompt has text you haven't sent, the notes wait until you send or clear it. Copy puts the same message on your clipboard. Sending is new, so if it fails for you, use Copy and please open an issue.

## License

MIT
