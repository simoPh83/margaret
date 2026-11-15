# Monorepo Migration & Environments Plan

This document captures the agreed decisions and the step-by-step plan for rebuilding the Margaret application (frontend + backend) as a monorepo with dev / staging / production environments. It is written to be executable across multiple working sessions.

## Reference repositories

| Repository | URL | Reference use |
| --- | --- | --- |
| Margaret | [simoPh83/margaret](https://github.com/simoPh83/margaret) | Existing application and release workflow |
| WeeklyReport | [simoPh83/weeklyreport](https://github.com/simoPh83/weeklyreport) | Existing application and relevant implementation patterns |

Use these repositories as references during the rebuild; the new monorepo will be the source of truth for the new implementation.

## Agreed decisions

| Decision | Choice |
| --- | --- |
| Repository strategy | Brand-new GitHub monorepo; `margaret` and `weeklyreport` remain as reference and are archived after the transition |
| Branching / environments | Trunk-based development; environments live in the platforms, not in git branches |
| Existing data | No migration — the new DB starts clean (seed/test data only) |
| Auth | Supabase Auth directly from the frontend; FastAPI validates the JWT (as today) |
| Data authorization | FastAPI forwards the user's access token to the Supabase Data API so Postgres RLS enforces row access; FastAPI also enforces application-level rules |
| Desktop distribution | Public updater feeds and release assets in a separate public GitHub repository under the same owner; the application source repository remains private |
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
- Keep staging accounts and data separate from production. During early development, the company-maintained Excel workbook is the source for imported business data; import it manually when needed and let staging drift between imports rather than synchronizing it continuously with production. `seed.sql` contains only non-sensitive lookup and bootstrap values, not workbook contents or real business records. Keep the workbook and any exports out of Git. The imported staging records and their backups are still sensitive data: restrict access, use staging-specific accounts and credentials, and never copy production passwords, sessions, API keys or secrets.
- GitHub Environments (`dev`, `staging`, `production`) scope environment-specific configuration and secrets. `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` and `NEXT_PUBLIC_API_URL` are embedded in desktop builds and are not secrets. Keep any Supabase secret key server-side and out of user-scoped data requests; use it only for explicitly privileged operations because it bypasses RLS. Keep Supabase CLI access tokens and database passwords / connection credentials used by migrations in deployment environments, separate from runtime credentials. Require production approval, and verify that the repository's GitHub plan supports the required environment protection rules.
- Apply Supabase migrations to the matching project in the deployment workflow, before deploying its API; see the migration and release sequence below. Verify current Supabase CLI commands and required credentials when implementing CI.

### Initial platform plans and monthly estimate

Plan for one Supabase Pro organization containing three projects, and one Railway Pro account containing the three environment services. Pricing below was checked on 15 November 2026; confirm it again before provisioning because platform prices and quotas can change.

| Platform | Plan to use | Initial monthly estimate |
| --- | --- | ---: |
| Supabase | One Pro organization with three projects, each on Micro compute | About $45 |
| Railway | One Pro account with one small, always-on API service per environment | About $20–$30 |
| Total | Supabase and Railway only | About $65–$75 |

- **Supabase:** Pro starts at $25/month and includes $10/month in compute credits. Three Micro instances cost about $10 each, so the estimate is $25 + (3 × $10) − $10 = **$45/month**. Micro provides 1 GB RAM per project. Pro includes 8 GB disk per project, daily backups retained for 7 days, and 100,000 monthly active users. This is ample to start for the expected database-only workload and about 40 application users. The Free plan is unsuitable for these always-on environments: it is limited to two active projects and can pause projects after inactivity. The estimate assumes the three projects are in one Pro organization and excludes overages and add-ons.
- **Railway:** Pro is $20/month and includes the first $20 of measured resource usage; usage above that amount increases the bill. For three single-replica FastAPI services with low traffic, an illustrative average of 0.25–0.5 GB RAM and 0.02–0.05 vCPU per service works out to roughly $9–$18/month of resource usage, so the expected bill remains at the $20 plan price. Higher memory, CPU or egress usage can raise it; for example, around $29/month of resource usage would mean a Railway bill of about $29, not $49.
- **Budget:** Use **$100/month as the initial planning ceiling** for Supabase and Railway, and review actual usage after staging has real users. This is a budget target, not a guaranteed maximum or hard spend cap.
- **Not included:** taxes, external encrypted-backup storage, domains, email, monitoring, other services, or usage above included quotas. Supabase lists Point-in-Time Recovery as an additional $100/month per 7 days of retention; it is not part of the initial plan and should be considered only if the agreed recovery objectives require it. Supabase Team, which starts at $599/month, is also not included; consider it only if platform-side features such as dashboard SSO or compliance controls are required.
- **Sources:** [Supabase pricing](https://supabase.com/pricing) and [Railway pricing](https://docs.railway.com/pricing/plans). Recheck the plan, compute prices, quotas and add-on costs before purchasing.

## Compatibility, migrations and authorization

- Treat installed desktop versions and the server as independently deployed. Keep API changes backward compatible for supported clients, prefer additive changes, and set a documented deprecation and support window before removing behavior. Test representative supported older clients or their contracts against the new API. Consider a minimum-supported-version check when a breaking change cannot otherwise be avoided, with a clear update path; it does not replace compatibility tests or authorization.
- Use expand / contract database changes: add compatible structures first, migrate data and application behavior, and remove old structures only in a later release after old code no longer needs them. Review data migrations, locks and operational risks, not just schema syntax.
- Before deploying to staging or production, review the migration, confirm a usable backup and recovery procedure appropriate to the data, apply migrations first, then deploy the API and run smoke tests. Stop on failure; do not publish the desktop update. An API rollback must remain compatible with the new schema; database recovery may require a separate, explicitly reviewed procedure.
- The frontend signs in with Supabase Auth using the public publishable key. FastAPI validates each user's access token, then forwards that token when it calls the Supabase Data API, so database queries run with the user's authenticated identity and RLS policies apply. Use the publishable key for the Data API application identity; do not use a secret key for ordinary user-scoped queries.
- Treat Postgres RLS as the database-level authorization boundary and defense in depth against missing or incorrect checks in an API endpoint. Enable RLS on every exposed table, configure least-privilege grants, and write policies for the actual user / tenant boundary and each operation. Authentication alone is not authorization: test that a user cannot read or modify another user's or tenant's rows, including update ownership changes. Add FastAPI authorization and validation for business rules; RLS does not replace them.
- Do not use a Supabase secret key for normal user-scoped Data API requests: it bypasses RLS. Keep it server-side only for explicitly privileged operations, with those operations separately authorized and audited. Use the Supabase CLI's required access token and database connection credentials for migrations; do not substitute the API secret key for migration credentials. If implementation later chooses direct Postgres connections instead of the Data API, explicitly establish and test the authenticated database role and request-claim context so RLS evaluates the end user's identity.

## Backup and recovery

- **Schema history:** Ordered SQL migrations in `supabase/migrations/` define the schema. To create a clean database at a particular Git commit, check out that commit and apply every migration present there in order, then apply its non-sensitive seed data. Normal deployment to an existing project applies only migrations that have not yet run. Checking out an older commit does not undo migrations already applied to a database.
- **Historical schema recovery:** Record the Git commit and latest applied migration alongside every data snapshot. To reconstruct a historical schema, create a fresh project or database from the corresponding commit by replaying its migrations. Restore only data compatible with that schema, then apply later migrations deliberately if returning to the current version. Test this process; do not treat Git checkout alone as a database rollback.
- **Staging refresh and recovery:** The Excel workbook is a way to rebuild or reconcile the imported baseline, not a backup of application-created or tester-created data. Before implementing refresh, define whether imports update only spreadsheet-managed fields, how they handle rows removed from the workbook, and how they avoid overwriting application-managed records. Preview and approve destructive changes, record the workbook version or import date, and take a backup first if staging-only changes need to be retained. As the application accumulates data that cannot be recreated from Excel, make periodic encrypted exports to a private external bucket; record the schema commit and migration version, set a retention window, and rehearse a restore.
- **Production baseline:** Use Supabase's managed backups as one recovery layer and verify the chosen plan's current backup retention, restore behavior and cost. Add scheduled, encrypted database backups to a private external object-storage bucket in a separately controlled account or provider, with narrowly scoped credentials, versioning or deletion protection, alerts for failed or missed backups, and a documented retention period. Do not use Git or a bucket in the same Supabase project as the only off-site copy.
- **Recovery scope:** Database backups do not include objects stored through the Supabase Storage API. If the application stores files there, define a separate backup and restore process for those objects. Inventory other project configuration that must be recreated, such as Auth settings, API keys, functions and database extensions; do not assume restoring database data restores the whole project.
- **Restore procedure:** Prefer restoring into a separate recovery project first, validate schema and migrations, data, Auth, RLS and application behavior, then approve any production cutover. Document who can access backups, who can authorize a restore, and how credentials, DNS / API configuration and user communications are handled. Test restores periodically; a backup that has never been restored is not a verified recovery plan.
- **Production recovery objectives:** Before production data is relied on, agree the maximum acceptable data loss (recovery point objective, RPO), the target time to restore service (recovery time objective, RTO), backup frequency and retention. A daily external backup implies up to roughly a day's data loss; if that is unacceptable, evaluate Supabase Point-in-Time Recovery or a more frequent backup design. PITR is a separate paid option and does not replace independent off-site backups.

## CI design

### `ci.yml` — runs on every PR to `main` (all must be green before merge)

1. **Lint + typecheck** — ESLint/tsc for `apps/desktop` and `packages/api-client`; Ruff (or equivalent) + mypy/ty for `services/api`.
2. **Build check** — `next build` for the desktop app; a FastAPI import/startup check (e.g. `python -c "from app.main import app"` or a smoke test via TestClient).
3. **OpenAPI client freshness check** — export the OpenAPI schema from FastAPI, regenerate the TS client into `packages/api-client`, and fail the build if generated files differ. Pin generator and relevant dependency versions, make schema export and generation deterministic, and ensure backend-only changes cannot skip this check. This catches stale generated types, not runtime incompatibility with installed clients.
4. **Unit tests** — job exists from day one even if nearly empty; write tests for business-critical logic as it appears (e.g. rent proration, date-interval logic for the versioned spaces model).

Deferred deliberately until the **first real vertical slice**: integration tests of API endpoints against a real database. Make them a completion criterion for that slice, including an API/database test, positive and negative RLS access tests, and migration from the previously released schema using a disposable CI database. Grow coverage with the app; do not treat an almost-empty unit-test job as evidence that `main` is safe to deploy.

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
5. **Public distribution repository:** keep application source in the private repository; create a separate public repository under the same GitHub owner for the updater manifests and release assets. Use its GitHub Pages site for static manifests and its GitHub Releases for signed installers. A public Pages site from a public repository does not require GitHub Enterprise Cloud; Enterprise Cloud is needed for private Pages visibility, which this design does not use. Anyone can fetch the public manifests and installers, so do not publish secrets, private data or sensitive release notes there. This does not grant access to the application or its data, which remain protected by authentication and RLS. Use a narrowly scoped GitHub App or fine-grained token in the private release workflow to publish to the distribution repository; verify manifest and asset downloads and signature checks without signing in.
6. Attach meaningful release notes to staging candidates and production releases. Decide whether tags or GitHub Releases initiate the pipeline, and verify the chosen event flow does not bypass approvals or trigger duplicate deployments.

### Production release verification

The staging and production installers are different artifacts even when built from the same commit. After the approved migration and API deployment, and before making the production release or updater manifest generally available, record the result of these checks on the actual production-configured build:

1. Install and launch the artifact on each supported OS; verify its version, production configuration and connection to the deployed API.
2. Log in using a designated test account and verify one representative read and one controlled, reversible write. Use an approved test record and clean it up; do not modify real business records.
3. Before general publication, developers test the actual production-signed update artifact without rebuilding it. Build a canary copy of the previous production version with the production updater public key but configured to use a separate canary feed. On an isolated developer test machine or virtual machine, verify manifest and artifact retrieval, signature verification, installation and launch on each supported OS. The updated artifact must use the normal production configuration and feed. This is a developer-only test path, not a rollout to selected users. The canary feed and artifacts are public too; keep them free of sensitive information and do not treat an unadvertised URL as access control.
4. Stop and investigate any pre-publication failure; do not publish the release or update feed until these checks pass. Record the results and approval alongside the candidate commit and release.
5. After publication, immediately check the normal production feed and update path using an actual previous production installation on an isolated test machine for each supported OS. If a check fails, stop further rollout where possible, notify the team and follow the incident / recovery procedure; some users may already have received the update.

The canary copy is not the exact binary already installed by users: its endpoint differs. A static production feed cannot expose a candidate only to selected users, so the exact previous production binary's normal feed path is verified only after publication with this approach. A user-targeted rollout or pre-publication test through that exact binary would require a separately designed selective update mechanism; neither is part of the initial architecture.

For the first release or before the relevant feature exists, document checks that are not applicable and verify the available paths instead. Establish an initial production-version test build and controlled update path before general distribution; add login, read and write checks as those features become available.

## Tauri updater migration

The updater manifest (`latest.json`) URL is baked into each installed app and points at the **old** repo's GitHub Pages site. The plan:

1. Prefer a one-time manual reinstall for existing pre-production installs rather than building a bridge release, subject to confirming this with affected users.
2. Keep the `margaret` repo and its existing updater endpoint available until affected installs have transitioned or no longer need updates.
3. Configure and verify the new production updater endpoint, developer-only canary feed and staging channel against the public distribution repository before distributing their first builds.
4. Archive the old repo only after no active installs depend on its updater endpoint.

## Step-by-step execution plan

The numbered items describe the execution order; larger items may span multiple working sessions. Independent scaffolding may proceed while open decisions are resolved, but app identity and distribution must be settled before distributing builds, and the download and update path must be proven before Phase 3.

### Phase 0 — skeleton

1. Confirm staging and production app names and identifiers, the initial $100/month Railway + Supabase planning ceiling, GitHub protection-rule availability and public distribution repository name. Check existing Supabase projects and current pricing, then provision the planned Supabase Pro organization and Railway Pro account. Create the public distribution repository under the same GitHub owner, configure Pages and Releases, and set up narrowly scoped publishing credentials; validate the download and developer-canary update paths before Phase 3.
2. Create the new GitHub repo (private), with the monorepo layout above: npm workspaces root, `apps/desktop` Next.js scaffold (App Router, TypeScript, ESLint), `services/api` FastAPI skeleton with a `/health` endpoint, `packages/api-client` with the generation script, `.nvmrc` (Node 22), and `engines` in `package.json`.
3. Add `ci.yml` with lint + typecheck + build check + OpenAPI freshness check + an (almost empty) unit-test job. Protect `main`: require PRs and green checks.
4. Create the three Supabase projects and GitHub Environments with appropriately scoped configuration and credentials.

### Phase 1 — database first

1. Write the initial schema as Supabase migrations, starting from the decisions in `projects/building-visualisation/2026.11.02-db-redesign-proposal.md` (dated groupings of versioned physical spaces, dated `lease_units` assignments, valid-time only plus audit fields). Add `seed.sql` with non-sensitive lookup/bootstrap values and define explicit grants, exposed schemas, RLS policies and the authorization boundary. Keep the Excel import separate from source-controlled seed data.
2. Wire migration deployment into `deploy-api.yml` for the dev project, with migration-before-API ordering and explicit failure reporting.

### Phase 2 — backend skeleton on Railway

1. Create the Railway project with three environments; deploy the FastAPI skeleton to dev on merge to `main`. Configure staging candidate deployment and production promotion, including migrations, approval and smoke-test gates.
2. Implement JWT validation against Supabase Auth and a trivial authenticated endpoint to prove the auth chain end-to-end.

### Phase 3 — release automation early

1. Establish a manual release checklist first if that is the simplest reliable approach, then adapt `release.yml` and Tauri config into `apps/desktop` incrementally. Verify staging and production installers build, sign, distribute and update through separate channels; test production updates using the developer-only canary copy; and ensure production publication waits for the approved API deployment — **before writing features**.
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
- Staging Excel import and refresh semantics: how imports reconcile spreadsheet-managed records, preserve application-owned data, and handle backups and retention before destructive refreshes.
- Production RPO, RTO, backup frequency and retention, external bucket/provider, and the required restore-test schedule; confirm these against business needs, data-retention requirements and cost before production data is relied on.
- API client support / deprecation window and criteria for a minimum-version check.
- Detailed RLS policy model for user / tenant access, Data API grants and exposure, plus any FastAPI business-level authorization rules.
- GitHub plan support for required deployment approvals and hosting; review actual Railway and Supabase usage against the initial $100/month planning ceiling after staging is in use.
- Candidate/tag naming and whether release notes and automation start from tags or GitHub Releases.
