# Monorepo Migration & Environments Plan

This document captures the agreed decisions and the step-by-step plan for rebuilding the Margaret application (frontend + backend) as a monorepo with dev / staging / production environments. It is written to be executable across multiple working sessions.

## Agreed decisions

| Decision | Choice |
| --- | --- |
| Repository strategy | Brand-new GitHub monorepo; `margaret` and `weeklyreport` remain as reference and are archived after the transition |
| Branching / environments | Trunk-based development; environments live in the platforms, not in git branches |
| Existing data | No migration — the new DB starts clean (seed/test data only) |
| Auth | Supabase Auth directly from the frontend; FastAPI validates the JWT (as today) |
| PR checks on `main` | Lint + typecheck, build check, OpenAPI client freshness check, unit tests (integration tests deferred to the first vertical slice) |
| Staging | A separate user-facing environment for testing release candidates and collecting feedback before production |
| Release automation | Adapt `release.yml` from `margaret`, including separate staging and production updater flows |
| Team workflow | Vertical slices: one PR touches frontend + backend + generated types together |

## Why trunk-based instead of branches-as-environments

The alternative considered was three long-lived branches (`dev` / `staging` / `main`), with code promoted by merging one branch into the next. That model was rejected for this project for the following reasons:

1. **Branches are snapshots of code history; environments are running instances of the app.** Using branches to model environments forces every change to be merged up to three times to reach production, and a hotfix found in staging must additionally be merged back to `dev` or the branches diverge.
2. **Drift is inevitable with a small team.** When `staging` no longer matches what will go to production, "it worked on staging" stops meaning anything. With two developers there is no capacity for that merge choreography.
3. **Repeated conflict resolution.** The same conflict between two features can reappear at the `dev → staging` merge even after being solved once on `dev`.
4. **Vertical slices belong together.** A slice is one PR touching `apps/desktop` and `services/api`, so a commit records a coherent contract. This does not guarantee simultaneous deployments or compatibility with already-installed clients.
5. **Hotfixes need less branch choreography.** Merge a fix into `main` and release a tested commit. If production must be patched from an older release while `main` contains unreleased work, use a temporary hotfix branch from the release tag and ensure the fix also reaches `main`.

With trunk-based development:

- `main` is the only long-lived branch and must always be deployable. The PR checks below support this goal but cannot prove it, especially before integration tests exist.
- Work happens on short-lived feature branches (hours to a couple of days), merged via PR.
- **Environments are configuration in the platforms**: three Railway services and three Supabase projects, plus GitHub Environments holding per-environment secrets. The promotion question becomes "which commit SHA is deployed?", which Railway and GitHub Actions track natively.
- **Dev** deploys automatically on every merge to `main`. **Staging** deploys an identified release candidate from a tested `main` commit for user feedback. **Production** releases an accepted candidate's commit on a version tag, after approval. The production API and desktop build use that same source commit, but installed clients can be older.
- If a genuinely frozen long-running state is ever needed (e.g. a client demo), cut a temporary `release/vX.Y` branch on demand and delete it after release — do not keep three permanent branches.
- Unfinished large features can hide behind simple, temporary configuration or database-backed feature flags instead of sitting on long-lived branches. Record their owners and removal conditions; do not introduce a flag platform unless needed.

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
      release.yml       # Tauri desktop release, adapted from margaret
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
| Staging | `staging` | api-staging | margaret-staging | Manual release-candidate deployment from an identified `main` commit |
| Production | `production` | api-prod | margaret-prod | Tag the accepted candidate's commit and approve deployment |

- Staging is a complete, isolated environment for real users to evaluate upcoming changes and give feedback. Record the candidate commit, API deployment, desktop build and feedback; changes made in response produce a new candidate that must be tested again.
- Build and distribute a clearly labelled staging desktop app configured for staging. Choose distinct Tauri bundle identifiers, product names and updater endpoints for staging and production before distributing builds; changing an identifier later can disrupt upgrades. Verify side-by-side installation, launch and updates on every supported OS, including that neither app can update through the other channel. A local `next dev` / `tauri dev` session can target staging but does not replace installer and updater testing.
- Production uses the accepted candidate's source commit, not whatever `main` happens to contain later. Because frontend environment values are embedded at build time, production installers are separately built and configured; verify the production-specific build and smoke-test the deployed system before publishing it.
- Keep staging accounts and data separate from production. Start with realistic synthetic data; consider real data only when necessary and after deciding on access, retention, recovery and privacy safeguards before onboarding testers. Do not copy production data into staging without an approved process.
- GitHub Environments (`dev`, `staging`, `production`) scope environment-specific configuration and secrets. `NEXT_PUBLIC_*` values are embedded in desktop builds and are not secrets. Keep privileged database credentials and any service-role key server-side; use scoped deployment credentials and separate them from runtime credentials. Require production approval, and verify that the repository's GitHub plan supports the required environment protection rules.
- Apply Supabase migrations to the matching project in the deployment workflow, before deploying its API; see the migration and release sequence below. Verify current Supabase CLI commands and required credentials when implementing CI.
- Agree a cost ceiling for all three environments before provisioning. Supabase's [billing documentation](https://supabase.com/docs/guides/platform/billing-on-supabase) describes the free-project limit and paid per-project compute costs; check current limits, existing projects across applicable organizations and Railway pricing before creating projects.

## Compatibility, migrations and authorization

- Treat installed desktop versions and the server as independently deployed. Keep API changes backward compatible for supported clients, prefer additive changes, and set a documented deprecation and support window before removing behavior. Test representative supported older clients or their contracts against the new API. Consider a minimum-supported-version check when a breaking change cannot otherwise be avoided, with a clear update path; it does not replace compatibility tests or authorization.
- Use expand / contract database changes: add compatible structures first, migrate data and application behavior, and remove old structures only in a later release after old code no longer needs them. Review data migrations, locks and operational risks, not just schema syntax.
- Before deploying to staging or production, review the migration, confirm a usable backup and recovery procedure appropriate to the data, apply migrations first, then deploy the API and run smoke tests. Stop on failure; do not publish the desktop update. An API rollback must remain compatible with the new schema; database recovery may require a separate, explicitly reviewed procedure.
- Choose and document where authorization is enforced before implementing protected features. If FastAPI is the sole application-data gateway, enforce authorization there and restrict direct Data API exposure; if tables are exposed, configure grants and RLS policies for the actual access model. A service-role key bypasses RLS, so it must never be embedded in the desktop app and must be treated as a high-value server secret.

## CI design

### `ci.yml` — runs on every PR to `main` (all must be green before merge)

1. **Lint + typecheck** — ESLint/tsc for `apps/desktop` and `packages/api-client`; Ruff (or equivalent) + mypy/ty for `services/api`.
2. **Build check** — `next build` for the desktop app; a FastAPI import/startup check (e.g. `python -c "from app.main import app"` or a smoke test via TestClient).
3. **OpenAPI client freshness check** — export the OpenAPI schema from FastAPI, regenerate the TS client into `packages/api-client`, and fail the build if generated files differ. Pin generator and relevant dependency versions, make schema export and generation deterministic, and ensure backend-only changes cannot skip this check. This catches stale generated types, not runtime incompatibility with installed clients.
4. **Unit tests** — job exists from day one even if nearly empty; write tests for business-critical logic as it appears (e.g. rent proration, date-interval logic for the versioned spaces model).

Deferred deliberately until the **first real vertical slice**: integration tests of API endpoints against a real database. Make them a completion criterion for that slice, including an API/database test and migration from the previously released schema using a disposable CI database. Grow coverage with the app; do not treat an almost-empty unit-test job as evidence that `main` is safe to deploy.

### `deploy-api.yml`

- `push` to `main` → apply dev migrations, deploy to Railway `api-dev`, and smoke-test.
- Manual release-candidate deployment → select and record a tested `main` commit, apply staging migrations, deploy `api-staging`, smoke-test, then distribute the staging-configured desktop build.
- Production tag on the accepted candidate's commit → require `production` approval, check recovery readiness, apply production migrations, deploy `api-prod`, and smoke-test before publishing the production desktop release and updater manifest. Failures block publication and are surfaced to the team.
- Start with a documented, manual release checklist if necessary; record the commit, approval, migration, deployment and verification results. Prevent concurrent deployments to the same environment and disable or hold any independent automatic publication while a manual release is in progress. Automate incrementally as the process proves useful.
- When automated, implement these as explicitly dependent jobs or workflows, rather than independent tag-triggered workflows racing each other. Serialize deployments per environment and ensure production approval protects all production deployment and publication steps. Manual and automated flows must enforce the same ordering and publication gates.

### `release.yml` — adapted from `margaret`

Use the existing workflow as a starting point, not an unchanged portable workflow:

1. Update checkout and cache paths for the workspace layout, including the Rust cache path for `apps/desktop/src-tauri`; install dependencies from the workspace root.
2. Use separate Tauri updater signing keypairs for staging and production. Embed each environment's own public key in its app; scope private keys and build configuration to the appropriate jobs, and store secure backups and recovery procedures for both keys. Losing the production private key prevents already-installed apps from accepting updates signed only with a replacement key. These updater keys are separate from Windows / macOS code-signing certificates. Keep staging and production updater manifests and endpoints separate; test installation, updates and coexistence on each supported OS, including that production rejects an update signed with the staging key.
3. Fix the current cleanup step before porting it: although its comment says it deletes stale drafts, `gh release delete` does not check draft status and can delete a published release on a rerun. If the existing workflow is still used, fix it there before its next rerun too. Check release state explicitly, preserve published releases and their assets, and fail visibly on unexpected errors. Test reruns and concurrent builds without deleting another job's assets.
4. Gate release publication and updater-manifest publication on the approved, successful deployment and smoke test of the matching API. Ensure a failed or partial build cannot publish an incomplete manifest. Preserve an existing working update feed until the new release is ready.
5. **Distribution is a release blocker:** choose a hosting and access model in Phase 0, and prove it works before Phase 3. Private-repository release assets are not anonymously downloadable, and GitHub Pages availability and visibility depend on the plan and settings. A separate public static host or bucket for installers, signatures and manifests is one option if public artifact access is acceptable; otherwise design authenticated distribution that works for testers and the updater without embedding shared private credentials. Keep staging and production feeds separate and verify installer download, manifest retrieval, artifact download and signature verification from a tester's machine.
6. Attach meaningful release notes to staging candidates and production releases. Decide whether tags or GitHub Releases initiate the pipeline, and verify the chosen event flow does not bypass approvals or trigger duplicate deployments.

### Production release verification

The staging and production installers are different artifacts even when built from the same commit. After the approved migration and API deployment, and before making the production release or updater manifest generally available, record the result of these checks on the actual production-configured build:

1. Install and launch the artifact on each supported OS; verify its version, production configuration and connection to the deployed API.
2. Log in using a designated test account and verify one representative read and one controlled, reversible write. Use an approved test record and clean it up; do not modify real business records.
3. Before general publication, test the actual production-signed update artifact without rebuilding it. The initial approach is a canary copy of the previous production version, built with the production updater public key but configured to use a restricted test feed. On an isolated test machine or virtual machine, verify manifest and artifact retrieval, signature verification, installation and launch on each supported OS. The updated artifact must use the normal production configuration and feed.
4. Stop and investigate any pre-publication failure; do not publish the release or update feed until these checks pass. Record the results and approval alongside the candidate commit and release.
5. After publication, immediately check the normal production feed and update path using an actual previous production installation on an isolated test machine for each supported OS. If a check fails, stop further rollout where possible, notify the team and follow the incident / recovery procedure; some users may already have received the update.

The canary copy is not the exact binary already installed by users: its endpoint differs. A static production feed cannot expose a candidate only to testers, so the exact previous production binary's normal feed path is verified only after publication with this approach. If pre-publication verification of that exact path becomes necessary, choose a selective dynamic endpoint or another controlled rollout mechanism before implementing the feed; filtering by version alone does not distinguish testers from other users on the same version.

For the first release or before the relevant feature exists, document checks that are not applicable and verify the available paths instead. Establish an initial production-version test build and controlled update path before general distribution; add login, read and write checks as those features become available.

## Tauri updater migration

The updater manifest (`latest.json`) URL is baked into each installed app and points at the **old** repo's GitHub Pages site. The plan:

1. Prefer a one-time manual reinstall for existing pre-production installs rather than building a bridge release, subject to confirming this with affected users.
2. Keep the `margaret` repo and its existing updater endpoint available until affected installs have transitioned or no longer need updates.
3. Configure and verify the new production updater endpoint and staging channel before distributing their first builds; select hosting after checking private-repository access.
4. Archive the old repo only after no active installs depend on its updater endpoint.

## Step-by-step execution plan

The numbered items describe the execution order; larger items may span multiple working sessions. Independent scaffolding may proceed while open decisions are resolved, but app identity and distribution must be settled before distributing builds, and the download and update path must be proven before Phase 3.

### Phase 0 — skeleton

1. Confirm staging and production app names and identifiers, the three-environment cost ceiling, GitHub protection-rule availability and private-repository distribution approach. Check existing Supabase projects and current pricing. Decide whether release artifacts may be public, select hosting and access for both staging and production, and settle the canary-feed or alternative controlled-rollout approach; validate the chosen download and update path before Phase 3.
2. Create the new GitHub repo (private), with the monorepo layout above: npm workspaces root, `apps/desktop` Next.js scaffold (App Router, TypeScript, ESLint), `services/api` FastAPI skeleton with a `/health` endpoint, `packages/api-client` with the generation script, `.nvmrc` (Node 22), and `engines` in `package.json`.
3. Add `ci.yml` with lint + typecheck + build check + OpenAPI freshness check + an (almost empty) unit-test job. Protect `main`: require PRs and green checks.
4. Create the three Supabase projects and GitHub Environments with appropriately scoped configuration and credentials.

### Phase 1 — database first

1. Write the initial schema as Supabase migrations, starting from the decisions in `projects/building-visualisation/2026.11.02-db-redesign-proposal.md` (dated groupings of versioned physical spaces, dated `lease_units` assignments, valid-time only plus audit fields). Add `seed.sql` with a small realistic dataset and define the authorization and Data API exposure model.
2. Wire migration deployment into `deploy-api.yml` for the dev project, with migration-before-API ordering and explicit failure reporting.

### Phase 2 — backend skeleton on Railway

1. Create the Railway project with three environments; deploy the FastAPI skeleton to dev on merge to `main`. Configure staging candidate deployment and production promotion, including migrations, approval and smoke-test gates.
2. Implement JWT validation against Supabase Auth and a trivial authenticated endpoint to prove the auth chain end-to-end.

### Phase 3 — release automation early

1. Establish a manual release checklist first if that is the simplest reliable approach, then adapt `release.yml` and Tauri config into `apps/desktop` incrementally. Verify staging and production installers build, sign, distribute and update through separate channels, and that production publication waits for the approved API deployment — **before writing features**.
2. Test the candidate-to-production promotion, production release verification checklist, side-by-side installations and reruns, and execute the updater migration steps above for existing installs.

### Phase 4 — vertical slices

1. Build features as slices: DB migration → FastAPI endpoint → regenerate `packages/api-client` → desktop UI — one PR per slice. The first slice is not complete without API/database integration tests and a previous-schema migration test in CI.
2. Share a staging candidate with users, record feedback, and repeat with a new candidate if changes are made. Promote the accepted source commit through the approved production release process.
3. Once the new app covers the features in active use and existing installs have transitioned, archive `margaret` and `weeklyreport`.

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
- Workflow: branch off `main`, keep the branch short-lived, open a PR, all checks green, squash-merge. Deploy a selected commit as a staging candidate; after user acceptance, tag that same commit for production and follow the approval and verification gates.

## Open questions to revisit

- Final naming of the new repo, app and staging / production identifiers in Phase 0 (the release workflow prints "Margaret" in release names).
- Phase 0 release-distribution decision: public static hosting versus an authenticated alternative for the private repository, and the canary-feed or alternative controlled-rollout approach. Account for separate updater endpoints and keypairs and side-by-side installation; prove the chosen download and update path before Phase 3.
- Whether a justified use of real data in staging is needed beyond the initial synthetic data, and the associated access, retention and recovery requirements.
- API client support / deprecation window and criteria for a minimum-version check.
- Authorization boundary and how database access and Data API exposure are restricted.
- Monthly cost ceiling for Railway + Supabase across three environments, and GitHub plan support for required deployment approvals and hosting.
- Candidate/tag naming and whether release notes and automation start from tags or GitHub Releases.
