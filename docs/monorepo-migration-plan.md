# Monorepo Migration & Environments Plan

This document captures the agreed decisions and the step-by-step plan for rebuilding the Margaret application (frontend + backend) as a monorepo with dev / staging / production environments. It is written to be executable across multiple working sessions.

## Agreed decisions

| Decision | Choice |
| --- | --- |
| Repository strategy | Brand-new GitHub monorepo; `margaret` and `weeklyreport` stay archived as reference |
| Branching / environments | Trunk-based development; environments live in the platforms, not in git branches |
| Existing data | No migration — the new DB starts clean (seed/test data only) |
| Auth | Supabase Auth directly from the frontend; FastAPI validates the JWT (as today) |
| PR checks on `main` | Lint + typecheck, build check, OpenAPI client freshness check, unit tests (integration tests deferred to the first vertical slice) |
| Release automation | Port `release.yml` from `margaret`, including the Tauri updater manifest flow |
| Team workflow | Vertical slices: one PR touches frontend + backend + generated types together |

## Why trunk-based instead of branches-as-environments

The alternative considered was three long-lived branches (`dev` / `staging` / `main`), with code promoted by merging one branch into the next. That model was rejected for this project for the following reasons:

1. **Branches are snapshots of code history; environments are running instances of the app.** Using branches to model environments forces every change to be merged up to three times to reach production, and a hotfix found in staging must additionally be merged back to `dev` or the branches diverge.
2. **Drift is inevitable with a small team.** When `staging` no longer matches what will go to production, "it worked on staging" stops meaning anything. With two developers there is no capacity for that merge choreography.
3. **Repeated conflict resolution.** The same conflict between two features can reappear at the `dev → staging` merge even after being solved once on `dev`.
4. **Vertical slices need lockstep.** A slice is one PR touching `apps/desktop` and `services/api`. With branches-as-environments the frontend's `dev` and the backend's `dev` can be merged at different times, and the API contract can silently skew. Trunk-based guarantees frontend and backend move together per commit.
5. **Hotfixes become trivial.** Branch off the release tag, fix, merge to `main`, tag `vX.Y.Z`. One merge, not three.

With trunk-based development:

- `main` is the only long-lived branch and must always be deployable. This is enforced by the PR checks below.
- Work happens on short-lived feature branches (hours to a couple of days), merged via PR.
- **Environments are configuration in the platforms**: three Railway services and three Supabase projects, plus GitHub Environments holding per-environment secrets. The promotion question becomes "which commit SHA is deployed?", which Railway and GitHub Actions track natively.
- **Dev** deploys automatically on every merge to `main`. **Staging** deploys from `main` with a manual trigger or approval. **Production** releases on git tags (`v*.*.*`) — for the desktop app this is the existing tag-push flow, and the API deploys on the same tag so backend and installer versions always match.
- If a genuinely frozen long-running state is ever needed (e.g. a client demo), cut a temporary `release/vX.Y` branch on demand and delete it after release — do not keep three permanent branches.
- Unfinished large features hide behind feature flags instead of sitting on long-lived branches.

## Target monorepo layout

```text
<new-repo>/
  apps/
    desktop/            # Next.js + Tauri (rebuilt scaffold; port features slice by slice)
      src-tauri/
  services/
    api/                # FastAPI (clean rewrite)
  packages/
    api-client/         # TypeScript types/client generated from FastAPI's OpenAPI schema
  supabase/
    migrations/         # the new DB schema, migration-first from day one
    seed.sql
  .github/
    workflows/
      ci.yml            # PR checks
      deploy-api.yml    # dev auto / staging manual / prod on tag
      release.yml       # Tauri desktop release, ported from margaret
  .nvmrc                # Node 22
  package.json          # npm workspaces root
```

Notes:

- Use npm workspaces (no Turborepo/Nx for a two-person team — plain workspaces are enough).
- Node 22 pinned in `.nvmrc`, `engines >=22.20.0` in the root `package.json`, and CI resolves Node via `node-version-file`, mirroring the current setup.
- The FastAPI service lives outside the npm workspace; it gets its own `pyproject.toml`/`requirements` and its own CI job.

## Environment topology

| Environment | GitHub Environment | Railway service | Supabase project | Trigger |
| --- | --- | --- | --- | --- |
| Development | `dev` | api-dev | margaret-dev | Auto-deploy on merge to `main` |
| Staging | `staging` | api-staging | margaret-staging | Manual "deploy" / approval from `main` |
| Production | `production` | api-prod | margaret-prod | Git tag `v*.*.*` (+ GitHub Environment approval) |

- GitHub Environments (`dev`, `staging`, `production`) hold the per-environment secrets: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_API_URL`, service-role keys for migrations, etc. The `production` environment should require manual approval.
- Desktop app builds only happen for production (tags). For dev/staging, developers run `next dev` / `tauri dev` locally against the dev environment's env vars.
- Supabase schema changes are applied via migrations in CI: `supabase db push` (or `supabase migration up`) against the matching project when `main` changes (dev), on approval (staging), and on tag (production).

## CI design

### `ci.yml` — runs on every PR to `main` (all must be green before merge)

1. **Lint + typecheck** — ESLint/tsc for `apps/desktop` and `packages/api-client`; Ruff (or equivalent) + mypy/ty for `services/api`.
2. **Build check** — `next build` for the desktop app; a FastAPI import/startup check (e.g. `python -c "from app.main import app"` or a smoke test via TestClient).
3. **OpenAPI client freshness check** — export the OpenAPI schema from FastAPI, regenerate the TS client into `packages/api-client`, and fail the build if `git diff` is non-empty. This is the guardrail that keeps frontend/backend contracts in lockstep and makes vertical slices safe.
4. **Unit tests** — job exists from day one even if nearly empty; write tests for business-critical logic as it appears (e.g. rent proration, date-interval logic for the versioned spaces model).

Deferred deliberately: **integration tests** of API endpoints against a real database. These are not unit tests — they need a Postgres/Supabase instance in CI (the Supabase CLI runs fine in GitHub Actions). Add them alongside the first real vertical slice, and let them grow with the app.

### `deploy-api.yml`

- `push` to `main` → deploy to Railway `api-dev`, run Supabase migrations on `margaret-dev`.
- `workflow_dispatch` → deploy to `api-staging` (uses the `staging` GitHub Environment).
- Tag push `v*.*.*` → deploy to `api-prod` after `production` environment approval, run migrations on `margaret-prod`.

### `release.yml` — ported from `margaret`

The existing workflow is fully portable. Required edits only:

1. Checkout paths: `cache: npm` and the Rust cache `workspaces` path change from `src-tauri -> target` to `apps/desktop/src-tauri -> target`; dependency install becomes `npm ci` at the workspace root (or `npm ci --prefix apps/desktop` if not using workspaces for the app).
2. Secrets must be recreated in the new repo (or as organization secrets): `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, and the three `NEXT_PUBLIC_*` values (production ones — sourced from the `production` GitHub Environment).
3. Keep the three-job structure (cleanup → build matrix → publish) unchanged; it already handles idempotent reruns and draft-release races.

## Tauri updater migration

The updater manifest (`latest.json`) URL is baked into each installed app and points at the **old** repo's GitHub Pages site. The plan:

1. Keep the `margaret` repo (and its `gh-pages` branch serving `latest.json`) alive during the transition.
2. Publish one **final release on the old repo** whose `latest.json` and app build point users to download the new app once — or simply accept a one-time manual reinstall, which is acceptable pre-production.
3. In the new repo, enable GitHub Pages for the `gh-pages` branch and update `tauri.conf.json`'s updater endpoint to the new Pages URL before the first `v0.1.0` tag.
4. Archive the old repo only after no active installs depend on its updater endpoint.

## Step-by-step execution plan

Each numbered item is intended to be completable in a single working session.

### Phase 0 — skeleton

1. Create the new GitHub repo (private), with the monorepo layout above: npm workspaces root, `apps/desktop` Next.js scaffold (App Router, TypeScript, ESLint), `services/api` FastAPI skeleton with a `/health` endpoint, `packages/api-client` with the generation script, `.nvmrc` (Node 22), and `engines` in `package.json`.
2. Add `ci.yml` with lint + typecheck + build check + OpenAPI freshness check + an (almost empty) unit-test job. Protect `main`: require PRs and green checks.
3. Create the three Supabase projects and the three GitHub Environments with their secrets.

### Phase 1 — database first

1. Write the initial schema as Supabase migrations, starting from the decisions in `projects/building-visualisation/2026.11.02-db-redesign-proposal.md` (dated groupings of versioned physical spaces, dated `lease_units` assignments, valid-time only plus audit fields). Add `seed.sql` with a small realistic dataset.
2. Wire migration deployment into `deploy-api.yml` for the dev project.

### Phase 2 — backend skeleton on Railway

1. Create the Railway project with three environments; deploy the FastAPI skeleton to dev on merge to `main`. Configure staging (manual) and production (tag + approval).
2. Implement JWT validation against Supabase Auth and a trivial authenticated endpoint to prove the auth chain end-to-end.

### Phase 3 — release automation early

1. Port `release.yml` and Tauri config into `apps/desktop`; tag `v0.1.0` and verify installers build, sign, upload, and the updater manifest publishes on the new repo's Pages — **before writing features**. Fixing automation is cheap now and expensive later.
2. Execute the Tauri updater migration steps above for existing installs.

### Phase 4 — vertical slices

1. Build features as slices: DB migration → FastAPI endpoint → regenerate `packages/api-client` → desktop UI — one PR per slice. Add API integration tests (against a CI Supabase instance) with the first slice.
2. Once the new app covers the features in active use, archive `margaret` and `weeklyreport`.

## Local developer onboarding (new repo)

Prerequisites: Node 22 (`nvm use`), Python 3.12+, Rust stable, the Supabase CLI, and the Tauri prerequisites for your OS.

```sh
git clone <new-repo>
cd <new-repo>
nvm use
npm install
cp apps/desktop/.env.example apps/desktop/.env.local   # fill in dev Supabase + API URLs
```

Run the stack (three terminals):

```sh
npm run dev --workspace apps/desktop        # Next.js on localhost:3000
cd services/api && uvicorn app.main:app --reload   # FastAPI on localhost:8000
supabase start                              # optional: fully local DB instead of the dev project
```

- By default the desktop app points at the **hosted dev environment** (Railway api-dev + margaret-dev Supabase), so a new developer needs no local backend at all.
- `.env.local` values come from the `dev` environment settings; never commit real keys — only `.env.example` placeholders.
- Desktop (Tauri) mode: `npm run tauri dev --workspace apps/desktop`.
- Workflow: branch off `main`, keep the branch short-lived, open a PR, all checks green, squash-merge. Releases: `git tag vX.Y.Z && git push origin vX.Y.Z`.

## Open questions to revisit

- Naming of the new repo and the app (the release workflow prints "Margaret" in release names).
- Whether staging desktop installers are ever needed (would use prerelease tags like `v0.5.0-rc.1` with `prerelease: true`).
- Monthly cost ceiling for Railway + Supabase across three environments.
