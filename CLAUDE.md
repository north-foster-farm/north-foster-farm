# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

North Foster Farm website - a static site built with Hugo (v0.171.2) and hosted on Netlify. The site uses Bootstrap 5.3.9, custom SCSS styling, and vanilla JavaScript with ES modules.

## Workflow: read this first

Before anything else, read one file and follow it for the whole
session: `<root>/dist/<place>/<role>.md`.

- `<root>` is `.workflow` on a GitHub runner and
  `~/Code/nff/nff-agentic-workflow` on James's Mac.
- `<place>` is `cloud` on a GitHub runner and `local` on the Mac.
- `<role>` is the role your dispatch names: `implementer`,
  `test-author`, `reviewer` or `coordinator`. With no role named, on
  the Mac James is talking to you directly and you are the `lead`,
  and on a GitHub runner you are the `implementer`.

Every workflow rule lives there and nowhere else. If the file is
missing, stop and say so.

## This site's own rules

True of this project only (2026-12-21: the workflow rules that stood
here, and in the cloud lanes document, moved to the workflow file above).

### Branches, checks and logs

- **Branches.** `next` takes every reviewed change, by pull request.
  `staging` is the deployed staging site. `main` is production and
  moves only by `bin/nff promote`, on James's `LGTM` label and his
  word. Only the coordinator or lead moves the three.
  `docs/release.md` is the runbook: e2e for a branch, promotion, the
  release cut and hotfixes.
- **Work has landed when it is on `next`.** Check `next`'s history
  before calling anything stalled: a pull request squashed onto
  `next` by hand shows as "closed", and one the `LGTM` label merges
  (`lgtm-automerge.yml`) shows as merged.
- **A parked branch** (`parked/<name>`) holds work kept out of the
  release, with no pull request. `docs/release.md` says how it is
  kept up to date.
- **Checks:** `npm run lint`, `npm test` and
  `hugo --gc --quiet -d .ignored/build` (Hugo is Homebrew's:
  `npx hugo` fails), with the worktree's `node_modules/.bin` first on
  `PATH` for the pinned Dart Sass. The commit hook runs
  `npm run check`. Run `npm ci` first when `next`'s lockfile has moved
  since the worktree last installed. While rebasing, check each commit
  with
  `git rebase --exec 'run-heavy.sh npm run check' origin/next`.
- **Criteria tests** are written as `test/<name>.criteria.mjs`, which
  the runner skips, and turned on by renaming to `.test.mjs`. A change
  to an existing test that fails today comes as a patch: on the Mac
  in `.ignored/<name>.patch` in the test author's worktree, named in
  its report, and from a cloud run as a diff block in its report.
- **e2e:** `bin/nff e2e` picks and dispatches the specs a branch
  touches (`docs/release.md`). Checks that need a real phone or
  production are James's.
- **Fakes** of Square, PayPal and Resend are recorded with
  `bin/fixtures/record` (#496).
- **Every parameter is decoded, sanitized and validated on the
  server** (James, 2026-11-21, #778): decoded once, types strict
  with no coercion, a bad one refused with a 400 and a clear message
  (a non-zero exit from the CLI), and every value sent out encoded
  once for where it goes. The page validates first, with the same
  rules. An implementer builds this into any parameter it adds or
  changes, and a reviewer checks it, until the build enforces it.
  `docs/server-on-hono.md` has the whole rule.
- **CI changes** land as needed. One that needs a new permission,
  secret or trigger plans that change too.
- **Screenshots** for James go on the issue or pull request with
  `bin/gh-shot`, a few at a time, never left only in a file. Only
  mock-ups and development or staging screens go up.
- **Issues labeled `out of band`** are the coordinator's to triage.
- **One trailer:** a commit that changes the shape of a stored record
  (Blobs keys, record fields, a data migration) carries
  `Record-shape: <what changed>`, and a branch that touches record
  code without changing a shape carries `Record-shape: none`
  (`bin/check-record-shape.mjs`, in the pre-push hook and CI).
- **Limits:** the workflow's defaults, except that function and file
  length are off in `test/` and `e2e/` (James, 2026-11-23).
- **Logs:** rule exceptions on #791 (Rule exceptions log) and the
  coordinator's actions on
  north-foster-farm/nff-agentic-workflow#18 (Coordinator log). Every
  conflict resolved is one comment on #478 (Conflict log): the
  files, what met, which side was kept and why. For drafts, the most
  recent update wins.
- **Site rules with a home of their own:** dependencies and the
  logging of production writes in `docs/security.md`.

### Checking a page on the Mac

- Verify locally, never on staging: staging is for James's review.
- Serve a build with `python3 ~/Code/nff/bullpen/serve.py
  .ignored/build <port>` (plain `http.server` resets connections under
  parallel Playwright workers).
- For flows that need the functions, never run bare `netlify dev`.
  Once per worktree `cp .env.development.sample .env`, then
  `npm run start:functions -- --offline --port <port>` in the
  background, on a port no other agent uses. Wait until
  `curl -s localhost:<port>/api/dates` answers, and stop it when done.
- A real browser is the agents' Firefox profile:
  `open -na "Firefox Developer Edition" --args -no-remote -profile
  ~/Code/nff/.ignored/firefox-agents/<role> <url>`. Quit it when done.
- To see whether staging has a change, compare the `commit` in
  `https://staging--north-foster-farm.netlify.app/version.json` with
  the pushed SHA. Every other path answers a bare request with 401.

### Customer copy

The workflow's writing rules hold. On top of them, this site has
its #400 house rules:

- "Pickup days", never "scheduled pickup";
- drop sites are plural and unnamed unless the line is about one site;
- you **pay** on the order page and the order is **placed**;
- every rate-limit message names what was tried;
- a busy button says "Submitting" on a form and "Sending" on an
  email link (a sign-in, join, new email address or Farm news link).
  The contact form, which sends a message, also says "Sending"
  (James, 2026-11-18, #558);
- "pick-up", hyphenated, when it modifies another word ("Pick-up
  days", "pick-up time"), and "pickup", one word, as the noun
  ("On-farm pickup"). Identifiers, keys, classes, ids, URLs and log
  events keep "pickup" (James, 2026-11-21, #737;
  `test/pickup-hyphen.test.mjs`);
- contact links go to sales@ (`company.email`). info@ is deliberately
  less public (#410).

### Things that bite

- `llms.txt` is generated from the site's content. Every repeated
  fact has one source in `data/` or the site config, read through a
  shortcode, partial or import, and a unit test fails on a literal
  copy outside its source.
- `/api/orders` allows 12 posts per 10 minutes per IP and
  `/api/contact` 5, shared by every agent and the e2e suite on one
  machine. Send no test orders or messages you don't need, and
  announce a lockout test.
- Scheduled jobs never run on staging: `bin/nff jobs run --staging`
  runs them. Staging data is shared, so clean up what you create.
- PurgeCSS strips classes that appear only in JavaScript. Markup a
  script inserts goes in a `<template>` element in a partial.
- The `storage` event fires only in other tabs. A same-tab update
  needs an event of its own.
- To test code that races a fetch, hold the request with Playwright's
  `page.route` and fulfill it on cue.

## Development Commands

Env files: `.env.development.sample`, `.env.staging.sample` and
`.env.production.sample` (tracked) name each environment's keys.
`.env.development`, `.env.staging` and `.env.production` (ignored)
each hold all of their sample's keys; `.env` is a symlink to
`.env.development`. `bin/nff` reads `.env`; `--production` and
`--staging` read their own file only, and `--preview` reads
`.env.staging` (there is no `.env.preview`). Never read, print or copy
any of the ignored ones.

```bash
# Install dependencies (npm, not yarn -- package-lock.json is the
# lockfile and Netlify picks its package manager from it)
npm install

# Start local development server (default)
npm start
# or: bin/dev

# Start server bound to local IP (requires /etc/hosts configuration)
npm run start:bind

# Run linters over every tracked file (#782); a warning fails them
npm run lint                # lint:code, then test:gates (CI runs this)
npm run lint:code           # The three linters below
npm run lint:shell          # ShellCheck, every tracked shell script
npm run lint:scripts        # ESLint, every tracked script
npm run lint:styles         # Stylelint, every tracked stylesheet
npm run test:gates          # The gates' own tests: what lint reads

# lint:code and the unit tests; the pre-commit hook in .githooks/ (set
# up by `npm install`) runs it before every commit, and CI's
# `lint-and-test` runs `npm run lint` and `npm test`
npm run check

# Netlify's build step: the pinned Dart Sass (see Dart Sass below), a
# no-op wherever npm install already put it. Netlify runs it inside its
# build command (see Netlify Configuration below). It runs no tests.
bin/prod
```

To check a production build locally, run the linters and then
`hugo --environment production` with `node_modules/.bin` first on
`PATH` (see Dart Sass below), skipping `bin/prod`.

### Node

Node 24.22.3, pinned in `.nvmrc`, the only pin (#504). GitHub's
workflows set Node up from it and Netlify reads it.
`npm run check:node` (`bin/check-node.mjs`) fails on any other Node and
runs first in `npm run check` and every Netlify build, and
`package.json`'s `devEngines` makes `npm ci` and `npm install` refuse
one (EBADDEVENGINES). Bump `.nvmrc` and `devEngines` together.

On James's Mac, Homebrew's Node stays the system's and this repo gets
its own through mise's shims, with no global mise Node:

- `brew install mise`;
- `~/.config/mise/config.toml` holds
  `idiomatic_version_file_enable_tools = ["node"]`, so mise reads
  `.nvmrc`; there is no `mise.toml` or `.tool-versions` in the repo;
- `eval "$(mise activate zsh --shims)"` in `~/.zprofile` (shims only,
  no `mise activate zsh` in `.zshrc`), so git hooks, `bin/nff`, npm
  scripts and tmux panes get the pinned Node too;
- `mise install` in the repo after `.nvmrc` changes.

Check it: `node --version` prints `.nvmrc`'s version inside the repo
and Homebrew's outside it. A command run in a folder outside the repo
gets Homebrew's Node, so one that runs npm there writes `.nvmrc` beside
the `package.json` it copies (`bin/promote.mjs`, `auditCommit`).

### Dart Sass

Local Dart Sass comes from the repository, never from Homebrew
(2026-12-21, #1128: Homebrew's Dart Sass 2 cannot compile Bootstrap
5.3.9). `dart-sass.json` holds the version and the SHA-256 of each
release archive the site uses, Linux x64 for Netlify and CI and macOS
arm64 for the Mac, and nothing else names either. `npm install` and
`npm ci` run `bin/dart-sass.mjs` (the `postinstall` script), which
downloads this machine's archive, refuses it unless its checksum
matches, and unpacks it into `node_modules/.dart-sass`, linked as
`node_modules/.bin/sass`. npm scripts, the commit hook, the tests and
`bin/dev` find that `sass` before Homebrew's. `bin/prod` on Netlify and
`.github/actions/setup-hugo` in CI run the same script, and `bin/prod`
then refuses a PATH that puts another `sass` first. To move to a
new release, put its version and both archives' SHA-256 in
`dart-sass.json` and run `npm install`.

### Screenshots in issues and comments

`gh` can't attach images, so `bin/gh-shot [--issue N] FILE...` uploads
them to the `screenshots` branch (no shared history with `main`, never
merged or deployed) and prints a markdown line for each to paste into
`gh issue comment --body` or a body file. `--repo
north-foster-farm/nff-dashboard` posts to the dashboard's branch. The
branch is public and permanent: mockups and development or staging
screens only, never customer data or production.

### Development Server Modes

The `bin/dev` script supports two modes via environment variables:
- **Default**: Standard Hugo server on localhost:1313, or on
  `HUGO_PORT`. `npm run start:functions -- --port <port>` picks a free
  one, so one can run per worktree (`docs/order-form.md`)
- **`HUGO_BIND_TO_IP=true`**: Binds to local network IP (requires /etc/hosts entries for `northfosterfarm.local`)

## Architecture

### Hugo Configuration

Configuration is environment-specific using Hugo's layered config system:
- `config/_default/hugo.toml` - Base configuration
- `config/development/hugo.toml` - Dev overrides (title prefix)
- `config/production/hugo.toml` - Production settings (baseURL)

Key Hugo settings:
- Uses Hugo Pipes for asset processing
- Mounts `hugo_stats.json` to assets for PurgeCSS
- Requires Hugo >= 0.164.0 (0.170.0 dropped the extended edition;
  any edition from 0.170 on builds the site)
- Timezone: America/New_York

### Directory Structure

Top level only; `ls` the folders for the rest (2026-11-01, #494: the
deeper tree here had fallen years behind, naming `company.yaml` and a
`ctas/` partials folder that no longer exist).

```
assets/
  images/          # Image assets processed by Hugo
  scripts/         # JS: main.js, one folder per feature (order/,
                   # map/, session/, search/ ...), report.js
  styles/          # SCSS: main.scss, components/, mixins/, utilities/
config/            # Hugo configuration (layered by environment)
content/           # Markdown pages; news/ holds one post each
data/              # JSON data (catalog, company, delivery, groups,
                   # series ...) and socialMedia.yaml
layouts/           # Templates: _default/, partials/ (heavily reused),
                   # shortcodes/, one folder per section
netlify/           # Functions (functions/, lib/ inside) and edge
                   # functions
static/            # Copied as-is to the output
bin/               # nff (the farm's CLI), dev, prod and the checks
test/  e2e/        # Unit tests (node --test) and Playwright specs
docs/              # Runbooks and design notes
```

### Build Process

**Development** (`bin/dev`):
- Hugo server runs with live reload
- Builds drafts, expired, and future content
- Disables fast render and HTTP cache for accurate previews
- Template metrics and debug output enabled

**Production** (`bin/prod` + `hugo --gc`):
1. Installs the Dart Sass `dart-sass.json` pins to `node_modules/.bin`
   (all `bin/prod` does; lint and tests run in GitHub Actions)
2. Hugo processes SCSS via Dart Sass Embedded
3. PostCSS runs autoprefixer and PurgeCSS
4. JavaScript bundled via Hugo Pipes
5. Output to `public/` directory

### Styling Architecture

Bootstrap 5.3.9 forms the foundation with extensive customization:
- Custom variables in `_variables.scss` override Bootstrap defaults
- Component styles organized by feature in `components/`
- Utility classes extend Bootstrap utilities
- PurgeCSS removes unused CSS in production using `hugo_stats.json`

Import order in `main.scss`:
1. Custom fonts
2. Bootstrap functions → custom variables → Bootstrap variables/maps/mixins
3. Utilities (Bootstrap's utility API → custom utilities)
4. The rest of Bootstrap
5. Custom mixins
6. Global styles
7. Component styles, then `debug`

### JavaScript Architecture

ES modules with explicit imports, bundled and minified by Hugo's
`js.Build` (esbuild; `layouts/partials/footer/scripts.html`), not
served as native modules (2026-11-01, #494: this said "no build step"
and listed a `main.js` of four modules):
- Bootstrap components imported individually (Dropdown and Offcanvas
  in `main.js`)
- `main.js` wires one module per feature folder (cart badge, search,
  session, video and so on); a page that sets `pageScript` in its front
  matter also gets `scripts/<name>/main.js`, and the error reporter and
  staging toolbar are bundled on their own

## Netlify Configuration

Deployment configured in `netlify.toml`:
- Build command: the `command` lines in `netlify.toml`, one per
  context, are the source (2026-11-01, #494: the copy quoted here had
  lost `check:node` and the last three checks). In order: the
  `check:node`, `check:env`, `check:schedule` and `check:events`
  guards, `bin/prod`, `hugo --gc`, then `build:orphans`,
  `check:grid`, `check:schema`, `check:fresh` and `check:news`.
  `build:orphans` keeps the
  last two words of every paragraph, heading and list item on one
  line (see `bin/orphans/wrap.mjs`); `hugo server` skips it.
  `check:grid` holds the built HTML to Bootstrap's grid
  rules (see `bin/grid/check.mjs`), and `check:schema` the built
  JSON-LD to schema.org's types and Google's required properties
  (`bin/schema/check.mjs`), and `check:fresh` the sitemap, llms.txt
  and web app manifest to the pages beside them (`bin/fresh/check.mjs`;
  Hugo writes all three in the render, so none is a step to skip). The local build plugin
  `plugins/source-maps` then moves the source maps out of `public/`
  into Blobs (`docs/monitoring.md`). The build runs
  no lint or tests: those run in GitHub Actions (`lint-and-test`,
  `.github/workflows/ci.yml`), which `staging` and `main` require.
  CI's `build` job repeats the Hugo build, `check:grid`, `check:schema`,
  `check:fresh` and `check:news` on every push, so a template error
  shows on the commit.
- Hugo version: 0.171.2, held exactly in `netlify.toml` and the CI
  action, because Netlify installs only a named version and CI
  checks the tarball's SHA-256; raise both to each new release
  once it clears the 7-day cooldown. Node 24.22.3 from `.nvmrc` (see
  Node above; `NODE_VERSION` is gone from `netlify.toml`)
- Deploy previews and branch deploys (`staging`) build
  drafts/future/expired content and run `bin/install-gate.mjs`
- Custom redirects (e.g., `/venmo` → Venmo profile)
- Security headers: CSP, HSTS, nosniff, etc.

## Data Management

Site data stored in JSON files under `data/`, plus
`socialMedia.yaml` (2026-11-01, #494: this said YAML throughout):
- Access in templates via `hugo.Data.company` or `hugo.Data.socialMedia`
- Company info includes phone (display + plain formats), email, address
- Centralized data avoids hardcoding in templates

## Important Notes

- **Sass**: Every build needs the pinned Dart Sass (see Dart Sass above)
- **Images**: Use Hugo's image processing in templates; originals go in `assets/images/`
- **Content**: Markdown files in `content/` are processed by Hugo
- **Linting**: Must pass ShellCheck, ESLint (JS) and Stylelint (SCSS
  and CSS) over every tracked file, with no warning and no unused
  disable directive (2026-11-22, #782), before
  promotion to `staging` and `main`, which require `lint-and-test`;
  Netlify itself runs no lint (2026-11-01, #494: this said "before
  deployment", which a branch deploy never checked)
- **Bootstrap**: Customizations made via variables, not direct Bootstrap file edits
- **Templates**: Partials are heavily reused; check `layouts/partials/` before creating new ones
