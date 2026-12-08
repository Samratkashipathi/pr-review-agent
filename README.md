# PR Review Agent

Local web UI that explains a GitHub pull request using your own `omp` or Claude Code sign-in. Runs on your machine; nothing is hosted and no keys are shared.

For each PR it explains the change in plain words, draws how the code path flows before and after, walks the diff file by file, and (on request) runs a code review against your repo's and your own agent skills. Every agent run is read-only and its cost is tracked.

## Setup

1. **Install the prerequisites**
   - [Node.js](https://nodejs.org/en/download) 20 or newer, and `git`
   - At least one agent, signed in: [omp](https://omp.sh) (run `omp` once to sign in) or [Claude Code](https://code.claude.com/docs/en/setup) (run `claude` once to sign in)
   - [GitHub CLI](https://cli.github.com), signed in with `gh auth login`. Needed for PR links; pasted diffs work without it.

2. **Install PR Review Agent**

   ```sh
   npm install -g Samratkashipathi/pr-review-agent          # latest from main
   npm install -g Samratkashipathi/pr-review-agent#v0.4.0   # a tagged release
   ```

   npm installs straight from GitHub; nothing is published to the npm registry.

3. **Check the machine**

   ```sh
   pr-review doctor
   ```

   It checks Node.js, git, gh, omp/Claude Code and your repositories folder, and prints how to fix anything missing.

4. **Start it**

   ```sh
   pr-review
   ```

   This opens the browser, signed in. Set your repositories folder (where your git clones live, e.g. `~/code`) under **Agent and repository options** on the home page; it is saved for later runs. `pr-review --repos-root <folder>` sets it for one run. Without a matching local clone, the tool makes its own clone under `~/.pr-review-agent`.

## Usage

Paste a PR link (`https://github.com/owner/repo/pull/123`, `owner/repo#123`) or a unified diff and start the review. Your clones are never modified: the agent reads a separate worktree of the PR head.

| Command | |
|---|---|
| `pr-review` | Start the server and open the browser (or open the one already running) |
| `pr-review open` | Open the running server, signed in, and print its link |
| `pr-review doctor` | Check this machine |

| Option | |
|---|---|
| `--port <n>` | Port; default is the first free one from 4477 |
| `--repos-root <folder>` | Folder holding your local clones |
| `--engine omp\|claude` | Preferred agent when both are installed |
| `--no-open` | Do not open the browser |

Every agent run uses your own omp or Claude Code account, so it counts against your plan or API bill. Reviews, chats and the spend log stay in `~/.pr-review-agent` (set `PR_REVIEW_HOME` to move it). Tested on macOS and Linux.

## Update and uninstall

The home page says when a newer version exists. To update, run the install command again. To remove it:

```sh
npm uninstall -g pr-review-agent
rm -rf ~/.pr-review-agent   # optional: deletes saved reviews and the spend log
```

## Develop

```sh
git clone https://github.com/Samratkashipathi/pr-review-agent.git
cd pr-review-agent
npm start      # prints the http://127.0.0.1:4477/?token=… link to open
npm run open   # opens the running server, signed in
npm test
```

No npm dependencies; front-end libraries and fonts are vendored under `public/vendor/`.

## License

[MIT](LICENSE). Vendored third-party code keeps its own license: marked (MIT), DOMPurify (Apache-2.0 or MPL-2.0) and highlight.js (BSD-3-Clause), noted in their files under `public/vendor/`; Mermaid ([MIT](public/vendor/mermaid.LICENSE)); the IBM Plex Sans ([SIL OFL 1.1](public/vendor/fonts/IBM-Plex-OFL.txt)) and JetBrains Mono ([SIL OFL 1.1](public/vendor/fonts/JetBrains-Mono-OFL.txt)) fonts.
