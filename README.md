# GitHub PRs for Herdr

A [Herdr](https://herdr.dev) mod that lists open pull requests for the repos you choose. Click one to read its diff. Expand the diff to fill the window, select and copy code, and leave draft review comments.

The screenshots use public PRs from [facebook/react](https://github.com/facebook/react).

![The PR list in the right panel](screenshots/panel.png)

Split view of [facebook/react#38738](https://github.com/facebook/react/pull/38738):

![Split diff](screenshots/split.png)

Unified view:

![Unified diff](screenshots/unified.png)

Drag across the code to select it, then press ⌘C or click Copy:

![Selected lines in the diff](screenshots/select.png)

Click a line number to start a draft comment. Drafts stay on GitHub as a pending review until you post it with Comment, Request changes or Approve:

![A draft review comment](screenshots/comment.png)

## Install

1. Copy `mods/github-prs` into `~/.config/herdr-app/mods/`.
2. Add the ⌘` binding from `keys.json` to your own `~/.config/herdr-app/keys.json`.
3. Create `~/.config/herdr-app/github-prs.json` with your repos:

   ```json
   { "repos": ["facebook/react", "reactjs/react.dev"] }
   ```

You need the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`). The optional Jira section and the full build notes are in [RECIPE.md](RECIPE.md).

## License

MIT
