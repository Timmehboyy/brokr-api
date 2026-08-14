# Deploying the BROKR API

This walkthrough deploys the default (development) environment — one
Worker, one D1 database. See `../brokr-app/ENVIRONMENTS.md` for how
staging and production fit in (separate `wrangler --env staging`/
`production` deployments, each with their own database, added in
task #182) — every command below applies to those too, just with
`npm run deploy:staging` / `db:migrate:staging` (or the `:production`
equivalents) in place of the plain commands, and `--env staging` /
`--env production` on any raw `wrangler` command.

This is real, deployable Cloudflare Worker source — but I (Claude) could not
deploy it for you in this session: creating cloud resources under your
Cloudflare account requires your explicit go-ahead (the environment blocked
it by design), and actually pushing Worker code needs `wrangler`, which
needs `npm install`, which the sandbox I was working in can't reach the
registry to run. Both of those are one-time steps on your own machine.

## One-time setup

### 1. Install and authenticate (on your Mac, not in this chat)

```bash
cd "brokr-api"          # this folder
npm install              # installs wrangler + types, ~30s
npx wrangler login       # opens a browser to authorize your Cloudflare account
```

### 2. Create the database

```bash
npx wrangler d1 create brokr-app-db
```

This prints a `database_id`. Copy it into `wrangler.toml`, replacing
`REPLACE_WITH_REAL_DATABASE_ID` (or, for staging/production,
`REPLACE_WITH_REAL_DATABASE_ID_STAGING` / `_PRODUCTION` under the matching
`[env.staging]` / `[env.production]` block).

### 3. Apply the schema

```bash
npm run db:migrate
```

This runs `schema.sql` against the real remote database — creates all
tables (users, sessions, clients, policies, queue items, commission,
appointments, claims, documents, billing, household, assets, support
tickets, notifications, chat history).

### 4. Deploy

```bash
npm run deploy
```

Wrangler prints your live URL, something like
`https://brokr-api.<your-subdomain>.workers.dev`.

### 5. Verify it's actually up

```bash
curl https://brokr-api.<your-subdomain>.workers.dev/health
```

Should return `{"ok":true,"service":"brokr-api"}`. This is a real,
credential-free route (added in task #183 specifically for this check) —
if it doesn't respond, the problem is the Worker deployment itself, not
auth or D1, which narrows where to look first.

### 6. Point the Expo app at it (later step, not done yet)

The app currently has no code calling this API — DataContext is still the
only source of truth, so nothing breaks by deploying this. When you're
ready to wire it up:

1. Add `EXPO_PUBLIC_API_URL=https://brokr-api.<you>.workers.dev` to a `.env`
   file in `brokr-app/` (see `../brokr-app/ENVIRONMENTS.md` for how this
   maps across dev/staging/production).
2. `src/lib/api.ts` (already added to the app) has a thin fetch client
   matching this Worker's routes — swap `DataContext`'s mutators over to
   call it one at a time, screen by screen, rather than all at once, so you
   can verify each flow against the real backend before moving to the next.

## Routine deploys (after the one-time setup above)

Once an environment exists, shipping a code change to it is just:

```bash
npm run deploy               # or deploy:staging / deploy:production
```

But two things are easy to forget on a routine deploy, so check both
first:

1. **Did `schema.sql` change since the last deploy to this environment?**
   If yes, run the matching `db:migrate` variant *before* `deploy` —
   Worker code that expects a new column/table will 500 on every request
   until the migration has actually run. D1 migrations here are just
   `schema.sql` applied via `wrangler d1 execute`, which is safe to
   re-run (existing tables/data are untouched; only genuinely new
   `CREATE TABLE` statements do anything) as long as you haven't
   hand-edited a `CREATE TABLE` for a table that already has real data in
   a way that conflicts with its current shape (renamed/dropped a
   column, for instance — SQLite/D1 won't reconcile that for you).
2. **Which environment am I actually about to hit?** There's no
   confirmation prompt — `npm run deploy` (no suffix) targets the
   default/development environment; `deploy:staging` and
   `deploy:production` are separate Worker deployments entirely (see
   `wrangler.toml`'s `[env.staging]` / `[env.production]` blocks and
   `../brokr-app/ENVIRONMENTS.md`). Running the wrong one doesn't corrupt
   anything — they're fully separate Workers and databases — but it does
   mean the change you meant to ship to staging silently didn't happen.

### Post-deploy smoke test

Beyond the `/health` check in step 5 above, a deploy that changed
anything auth- or data-related is worth a real round trip:

```bash
BASE=https://brokr-api.<your-subdomain>.workers.dev

# 1. Health (no auth)
curl -s "$BASE/health"

# 2. Signup a throwaway account (proves D1 writes work)
curl -s -X POST "$BASE/auth/signup" -H 'content-type: application/json' \
  -d '{"email":"smoketest+'"$(date +%s)"'@example.com","password":"smoketest123","role":"customer","fullName":"Smoke Test"}'
# -> should return {"token": "...", "user": {...}}

# 3. Use that token to hit an authenticated route (proves auth + reads work)
curl -s "$BASE/me" -H "authorization: Bearer <token from step 2>"
```

A failure at step 2 or 3 but not step 1 means the Worker is up but D1
(or the auth logic) is broken — check `wrangler tail` (below) for the
actual error rather than guessing from the HTTP status alone.

### Logs and monitoring

```bash
npx wrangler tail                      # default/dev environment, live logs
npx wrangler tail --env staging        # staging
npx wrangler tail --env production     # production
```

Streams real request logs (including uncaught exceptions) from the live
Worker while it's running — the fastest way to see what actually broke
after a deploy, since there's no error-reporting service wired up here
(this Worker has no Sentry-equivalent; `console.error`/thrown exceptions
only show up via `wrangler tail` or the Cloudflare dashboard's Logs tab).

### Rolling back

Cloudflare Workers keeps a history of recent deployments per environment,
so a bad deploy doesn't need a git revert + redeploy cycle to undo:

```bash
npx wrangler deployments list              # find the last-known-good deployment id
npx wrangler rollback [deployment-id]      # instantly serves that version again
```

Add `--env staging` / `--env production` to both commands for those
environments. Rollback reverts the Worker's *code* instantly — it does
**not** undo a D1 schema migration. If a deploy included a breaking
schema change, rolling back the code without also reversing the schema
change can leave the (now-reverted) old code pointed at a database shape
it doesn't expect — which is the real argument for keeping schema
changes backward-compatible with the previous Worker version whenever
possible (additive columns/tables, not renames/drops, in the same
deploy that starts relying on them).

## Costs

D1 and Workers both have a generous free tier (D1: 5GB storage / 25M row
reads per day free; Workers: 100k requests/day free). Workers AI is
pay-per-request beyond a small free daily allowance — check current pricing
at https://developers.cloudflare.com/workers-ai/platform/pricing/ before
relying on it for real traffic volume. Running three environments
(dev/staging/production, see ENVIRONMENTS.md) multiplies D1 storage/read
usage roughly by 3, but all three should comfortably sit inside the free
tier for a prototype's traffic volume.

## What this does NOT cover yet

- File uploads for real policy documents (R2 bucket is stubbed out,
  commented, in `wrangler.toml` — uncomment and wire up `policy_documents.r2_key`
  when you're ready to store real PDFs instead of metadata).
- Password reset / email verification flows.
- Rate limiting on `/ai/chat` (worth adding before this is public-facing —
  Cloudflare has a native Rate Limiting binding for this. `/auth/login` now
  has a basic 8-attempts-per-15-minutes-per-email guard baked into the
  Worker itself — see `login_attempts` table / `checkLoginRateLimit()` in
  `src/worker.ts` — but it doesn't cover signup abuse or the AI endpoint.)
- Broker ↔ customer real-time sync (a broker approving something and a
  customer's app updating live needs either polling or a push mechanism —
  not included here).
- Automated deploys — there's no CI wiring `deploy`/`deploy:staging`/
  `deploy:production` to a git push (brokr-api isn't even under version
  control in this workspace yet — see the note in
  `../brokr-app/ENVIRONMENTS.md`). Every deploy above is a manual command
  run by hand, which is an honest reflection of where a solo-maintained
  prototype actually is, not an oversight to silently paper over.
- Automated rollback triggers (health checks that auto-rollback on
  failure) — the rollback command above is real and works, but nothing
  watches for a bad deploy and runs it for you.

## Note: schema changed after the database was first created

The live D1 database (`brokr-app-db`, id in `wrangler.toml`) was created and
migrated earlier from an older `schema.sql`. Since then a `login_attempts`
table (rate limiting) was added and the client/queue/appointment mutation
endpoints were hardened to check row ownership — no schema change for that
second part, just Worker logic. Before deploying, re-run:

```bash
npm run db:migrate
```

D1 migrations in this setup are just `schema.sql` applied via
`wrangler d1 execute` — re-running is safe (existing tables are untouched;
only the new `login_attempts` table gets created) as long as you haven't
manually edited `schema.sql`'s `CREATE TABLE` statements for tables that
already have data in them.
