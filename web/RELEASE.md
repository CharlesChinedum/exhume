# Web release (Vercel)

Spec: `.kiro/specs/web-ui` (Requirement 14, design section "Vercel project settings and release order").

**The Kiro automation never runs `vercel` or `fly`.** Every command below is run by hand by the maintainer.

## 0. Recorded state (task 6.2 done)
- **Production_Host: `https://exhume-ecru.vercel.app`** (`exhume.vercel.app` was taken).
- Project `exhume` in team `charleschinedums-projects`. Root Directory `web`, Framework Next.js, Node.js 24.x, Install Command `pnpm install --frozen-lockfile`.
- `NEXT_PUBLIC_WORKER_URL` is set for Production.
- First static-only deploy was made with the Vercel CLI from the uncommitted working tree.
- Checks: `/`, `/graveyard/bec` and `/graveyard/bec-planted` returned 200; `/graveyard/nope` returned 404; no console errors.

### Task 15 browser check (live séance on production)
- Performed by the user (Claude Code), 1 Dec 2026 08:37 UTC, on `https://exhume-ecru.vercel.app/graveyard/bec`.
- Steps: Hold séance, then the live phase and counts were shown, then "Séance finished."
- Final report: match 7763, reason-modernised 54, exorcised 184, port-bug 0; 8001 calls; first exorcism at fuzz call 2.
- No console errors. Worker version: `1702e38`.
- Afterwards `GET /entries` showed `bec` with `lastReport` source `run`.
- CORS allowed the production origin (the live séance ran from the production host).
- **Result: PASS.**
- Not recorded: `bec-planted` live run, busy state in two tabs, unavailable fallback by blocking the worker URL, live check at 375 px, run duration.

### Worker smoke test against production
- Full smoke test of worker `1702e38` with `--origin https://exhume-ecru.vercel.app`, 1 Dec 2026 09:08 UTC: 19 passed, 0 failed, 1 skipped, CORS preflight 204. See `worker/findings/deploy-smoke-2-1702e38.md`.

### Final checkpoint evidence (task 16)
- Performed by the user (Claude Code), on `https://exhume-ecru.vercel.app`, 1 Dec 2026 about 09:35 UTC, at a 375 px viewport.
- `/`: the live list shows worker counts and the cached-reports note (Requirements 1.2, 1.3).
- `/graveyard/bec-planted`: the planted-bug label, the honesty statement, the removed `allowed[_from][msg.sender]` line in the step-b diff, and Hold séance are present (Requirements 3.3, 3.4).
- No horizontal overflow at 375 px on `/` and `/graveyard/bec-planted`. Tab reaches Hold séance, which shows a visible 2 px solid focus outline (Requirements 11.4, 11.5).
- Busy across tabs and the unavailable fallback: accepted as covered by the reducer and hook tests plus smoke step 07 (429 `BUSY` with `busy.runId` and `cachedReport`). No live two-tab or blocked-worker run was recorded.
- Requirements 13.1 to 13.3 (scope boundary): verified by inspection. No route or control outside scope exists.
- Requirement 14.2 (include files outside the root directory): not applicable to the CLI route, because the upload is the repository root. The Vercel build read `../graveyard` and `worker/seeds` successfully (the production build passed), which is the evidence the inputs were available. The dashboard checkbox state was not verified.
- Counts from the last checkpoint run: web 18 files / 270 tests; worker 29 files / 433 passed / 3 skipped; `build` and `check:bundle` pass.

## 1. Vercel project settings

| Setting | Value |
|---|---|
| Project name | `exhume` |
| Git repository | None connected. Deploys are made with the Vercel CLI from the repository root. |
| Root Directory | `web` |
| Include source files outside of the Root Directory in the Build Step | **ON** |
| Framework Preset | Next.js |
| Node.js Version | 24.x |
| Install Command | Override ON: `pnpm install --frozen-lockfile` |
| Build Command | Not overridden (framework default, `next build`) |
| Output Directory | Not overridden |
| Environment variable | `NEXT_PUBLIC_WORKER_URL` = `https://exhume-worker.fly.dev`, **Production only** |
| Other environment variables | None |
| Custom domain | None (use the Vercel-assigned `*.vercel.app` Production_Host) |
| Preview deployments | None exist: only `vercel --prod` is ever run and no Git connection triggers builds. No preview URL is ever added to the worker's `ALLOWED_ORIGIN`. |

Notes:

- The design does not name an install or build command. The two rows above are the proposal of this file for a pnpm workspace; confirm them on the first deploy (section 3, step 5).
- These settings live in the Vercel project, not in the repository. No `vercel.json` is added: the Node.js version, Install Command and include-outside-root option are set in the dashboard (Settings > Build and Deployment), and the root directory is stored by `vercel link`.
- "Include source files outside of the Root Directory in the Build Step" is required because `web/src/data/planted-port.ts` imports `engine/src/seance/planting.ts`, and the loader reads `graveyard/`, `worker/seeds/`, and `engine/src/seance/schemas/` from the parent of `web/`. Vercel enables this option by default for projects created after 27 Aug 2020, but verify it is ON.
- `next build` fails by design when `NEXT_PUBLIC_WORKER_URL` is unset or not `https://` (Requirement 10.7). The variable must exist in Production before the first deploy.
- The variable is Production only because no preview deployment exists. With the CLI route, `vercel --prod` is the only deploy command, so a Preview build never runs. Do not run plain `vercel` (without `--prod`): it creates a Preview deployment, which has no `NEXT_PUBLIC_WORKER_URL` and fails the build by design.
- The Next.js build step reads `process.cwd()` as `web/`. Do not set a Build Command that changes directory.

## 2. Release order (Requirement 14.4 to 14.8)
0. **Pre-release checks, from the repository root, in this order.** `NEXT_PUBLIC_WORKER_URL=https://exhume-worker.fly.dev pnpm --filter web build`, then `pnpm --filter web check:bundle` (needs the build; fails with "run `pnpm --filter web build` first" if `web/.next/static` is missing), then `pnpm --filter web typecheck` and `pnpm --filter web test` (these two do not need a build).

1. **Web, static-only first.** Create the Vercel project and deploy (section 3). The worker's `ALLOWED_ORIGIN` is still `http://localhost:3000`, so the site shows Static_Data and the "live séances are unavailable" note. This is expected (Requirement 14.8).
2. **Record the Production_Host.** The stable `exhume.vercel.app` style domain of the project, not a per-deployment URL, not a preview URL, no wildcard (Requirement 14.6).
3. **Worker redeploy with `ALLOWED_ORIGIN`** (tasks 14 and 15, maintainer, by hand). Edit `worker/fly.toml` `[env]`:
   ```toml
   ALLOWED_ORIGIN = "https://exhume-ecru.vercel.app,http://localhost:3000"
   ```
   Commit that change. Then, from the repository root:
   ```sh
   fly deploy . --config worker/fly.toml --ha=false --build-arg WORKER_VERSION=$(git rev-parse --short HEAD)
   ```
   One redeploy only. This is the only worker change.
4. **Live check.** In a browser at `https://<Production_Host>/graveyard/bec`, press "Hold séance". The `POST /seances` call and the event stream must succeed, with no `CORS_ORIGIN_NOT_ALLOWED` in the Network tab.

### Clean-and-committed-tree rule

Before the `vercel --prod` deploy and before the `fly deploy` in step 3, the working tree must be clean and committed (commit locally; no push is needed):

```sh
git status --short   # must print nothing
git log -1 --oneline # the commit you intend to ship
```

Reasons: `WORKER_VERSION` is the short commit SHA that the worker's `/healthz` reports (see `worker/RELEASE.md`), so it must name the code that is deployed, which includes the committed `fly.toml` change. The Vercel CLI uploads the working tree, not a commit, so uncommitted files would ship without a matching commit. A push is not required for the Vercel deploy; the local commit only makes the SHA you report meaningful.

## 3. Task 6.2: create the project and deploy (static-only), Vercel CLI only

This is the only route. There is no Git connection, no dashboard import, and no preview deployment: only `vercel --prod` is used. No push is needed.

Prerequisites: tasks 1 to 5 are committed locally, `git status --short` prints nothing, and step 0 of section 2 passed. `web/` must be in the commit (it is untracked at the time this file was written). Vercel CLI 20.1.0 or newer is required for monorepos (Vercel docs: Using Monorepos). Run every command from the **repository root**, never from `web/`.

### CLI sequence

```sh
vercel --version        # expect 20.1.0 or newer; otherwise: pnpm add -g vercel@latest
vercel login
vercel link             # prompts, in order:
                        #   Set up "<repo path>"? -> Y
                        #   Which scope?          -> your team/account
                        #   Link to existing project? -> N (or Y if `exhume` already exists)
                        #   Project name?         -> exhume
                        #   In which directory is your code located? -> ./web
                        #   (accept detected Next.js settings; do not override Build/Output Command)
vercel env add NEXT_PUBLIC_WORKER_URL --environment production
                        # value prompt: https://exhume-worker.fly.dev
                        # (CLI >= 64.6.0; with an older CLI use: vercel env add NEXT_PUBLIC_WORKER_URL production)
vercel env ls           # expect one row: NEXT_PUBLIC_WORKER_URL, Production only
```

Then set the three options the CLI does not set, in the dashboard: project `exhume` > **Settings** > **Build and Deployment**:

1. **Root Directory**: confirm `web` and that **Include source files outside of the Root Directory in the Build Step** is ON. Save.
2. **Node.js Version**: select **24.x**. Save.
3. **Framework Settings** > **Install Command**: Override ON, `pnpm install --frozen-lockfile`. Confirm Framework Preset is Next.js and that Build Command and Output Directory are not overridden. Save.

Then deploy:

```sh
git status --short      # must print nothing
git rev-parse --short HEAD
vercel --prod
```

How this works:

- `vercel link` stores the root directory (`web`) in the project settings and writes `.vercel/project.json` at the repository root (already gitignored). With the root directory set in the project, `vercel --prod` from the repository root uploads the whole working tree and builds inside `web/`. Because include-outside-root is ON, the build can read `../graveyard`, `../worker/seeds` and `../engine/src`.
- If `.vercel/project.json` already exists at the repository root (it did when this file was updated, with project name `exhume`), skip `vercel link` and only verify Root Directory in the dashboard.
- Install Command and Node.js version have no CLI command. They can also be set with `vercel.json` (`installCommand`) and `package.json` `engines`, but this release deliberately adds neither file; use the dashboard.
- Newer CLIs (51.8.0 and later) store variables added with `vercel env add` as sensitive on Production. That is harmless here: the value is a public URL and builds still read it.

### What the upload contains

The CLI uploads the working tree of the repository root. It always skips `.git`, `node_modules`, `.next`, `.vercel`, `.DS_Store`, `.env.local` and `.env.*.local` (Vercel docs: build features, "Ignored files and folders"), so the 400 MB of `node_modules` and `web/.next` are not uploaded. The rest is small (`.git` 6 MB is skipped; `engine/`, `worker/`, `graveyard/` and `.kiro/` total about 6 MB). No `.vercelignore` is needed and none is created. No `.env*` file exists in the repository. Untracked-but-not-ignored files would be uploaded, which is why the tree must be clean.

### Expected output

`vercel --prod` prints upload progress, `Inspect: https://vercel.com/<team>/exhume/<id>`, then the build log: `pnpm install --frozen-lockfile` completes, `next build` prints the Next.js version, `Compiled successfully`, and a route table with `/` and `/graveyard/[id]` (`/graveyard/bec` and `/graveyard/bec-planted` prerendered as static). It ends with lines like:

```
Production: https://exhume-<hash>-<team>.vercel.app
Aliased: https://exhume.vercel.app
```

The `Production:` URL is per-deployment; do not use it. The stable Production_Host is the `.vercel.app` alias on the `Aliased:` line. If no `Aliased:` line is printed, read it from the dashboard (below).

### Find the Production_Host

- From the `vercel --prod` output: the `Aliased:` line (see above). Otherwise the dashboard: project **Overview** > **Domains** card, or **Settings** > **Domains**. Use the `*.vercel.app` domain marked as production. Vercel allocates `.vercel.app` names first-come, first-served, so the name may be `exhume-<something>.vercel.app` rather than `exhume.vercel.app`.
- Check it serves the site: `curl -sI https://<Production_Host>/ | head -1` must print `HTTP/2 200`.

### Browser checks (Requirement 14.8)

- `https://<Production_Host>/` lists both entries (`bec`, `bec-planted`) and the note that live séances are unavailable.
- `/graveyard/bec` and `/graveyard/bec-planted` show the autopsy and the diff.
- `/graveyard/nope` shows 404.

### What to paste back to the automation

1. The Production_Host, exactly as `https://...vercel.app` (no path, no trailing slash).
2. The last 15 lines of the build log (or the `vercel --prod` output).
3. The result of the three browser checks (pass or fail each).
4. From Settings: Node.js Version, Root Directory, and the state of the include-outside-root checkbox, as seen after saving.
5. `git rev-parse --short HEAD` of the deployed commit (the tree was clean when you ran `vercel --prod`).
6. The `vercel env ls` output.

## 4. Troubleshooting

- **`NEXT_PUBLIC_WORKER_URL` error in the build log**: the variable is missing from the environment being built (a Preview deployment from plain `vercel` without `--prod`, or it was not added to Production). Add it to Production and run `vercel --prod` again. Never use plain `vercel`.
- **Build fails because `web/` is not found, or the build runs at the repository root**: Root Directory is not `web` in the project settings (for example `vercel link` was answered with `./`). Set it in Settings > Build and Deployment and run `vercel --prod` again.
- **`vercel` asks to link or create a project every time**: run it from the repository root, where `.vercel/project.json` lives, not from `web/`.
- **Cannot find `../graveyard/...` or `engine/src/...`**: include-outside-root is OFF. Turn it ON and run `vercel --prod` again.
- **`ERR_PNPM_OUTDATED_LOCKFILE` or an unsupported pnpm version**: Vercel picks the pnpm major from `lockfileVersion` in `pnpm-lock.yaml` (9.0 maps to pnpm 9 or 10). The repository pins `pnpm@11.25.0` in the root `package.json`. If install fails for this reason, paste the log back; do not add `ENABLE_EXPERIMENTAL_COREPACK` without approval, since it is another environment variable.
