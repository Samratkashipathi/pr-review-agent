# PR Review Agent

Local web UI that explains a GitHub pull request using your own `omp` or Claude Code sign-in. Runs on your machine; nothing is hosted.

## Install

Needs Node.js 20+, `git`, `omp` or Claude Code (signed in), and `gh` (signed in) for PR links.

```sh
npm install -g github:Samratkashipathi/pr-review-agent
pr-review doctor   # checks git, gh, omp/claude and your repositories folder
pr-review          # starts the server and opens the browser
```

Run the install command again to update.

| Option | |
|---|---|
| `--port <n>` | Port; default is the first free one from 4477 |
| `--repos-root <folder>` | Folder holding your local clones |
| `--engine omp\|claude` | Preferred agent when both are installed |
| `--no-open` | Do not open the browser |

## Usage

Paste a PR link (`https://github.com/owner/repo/pull/123`, `owner/repo#123`) or a unified diff. Reviews, checkouts and the spend log live in `~/.pr-review-agent`.

## Develop

```sh
npm start      # prints the http://127.0.0.1:4477/?token=… link to open
npm run open   # opens the running server, signed in
npm test
```

## License

[MIT](LICENSE). Vendored third-party code keeps its own license: marked (MIT), DOMPurify (Apache-2.0 or MPL-2.0) and highlight.js (BSD-3-Clause), noted in their files under `public/vendor/`; Mermaid ([MIT](public/vendor/mermaid.LICENSE)); the IBM Plex fonts ([SIL OFL 1.1](public/vendor/fonts/OFL.txt)).
