# Deploying Nebula Casino to Cloudflare Workers

This is the detailed deployment guide. If you just want to play locally or ship the quick version, start with the [root README](../README.md).

The app is in `casino/`. It deploys as one Cloudflare Worker plus one Durable Object. The Worker serves the pages and routes `/__ws` and `/__station` to the object. There is no build step and no runtime secret.

All commands below start from the `casino/` directory unless stated otherwise.

## The short version

```bash
cd casino
npm test
npx --yes wrangler@latest login
npx --yes wrangler@latest deploy --dry-run
npx --yes wrangler@latest deploy
```

The result is `https://nebula-casino.<your-subdomain>.workers.dev`. That one URL serves the deck and the multiplayer socket. You do not need `?server=` on a Worker deployment.

## Before you start

You need a free Cloudflare account and Node.js 22 or newer. Wrangler is fetched by `npx --yes`, so there is nothing to install into the project. A credit card is not needed.

If you have no local Node, you can use Docker and an API token instead. That path is below.

If the Worker name `nebula-casino` is already in use, change the `name` field in `casino/wrangler.toml` and deploy again. The Durable Object binding and migration do not need to change.

## Deploying from your machine

Log in once, check which account you are using, preflight the bundle, then deploy:

```bash
cd casino
npx --yes wrangler@latest login
npx --yes wrangler@latest whoami
npx --yes wrangler@latest deploy --dry-run --outdir /tmp/casino-dry-run
npx --yes wrangler@latest deploy
```

`wrangler login` opens a browser. On a machine without a browser, use `npx --yes wrangler@latest login --browser false` and paste the printed URL into a browser elsewhere.

If `whoami` shows more than one Cloudflare account, export the account id before every Wrangler command:

```bash
export CLOUDFLARE_ACCOUNT_ID=<account-id>
npx --yes wrangler@latest whoami
npx --yes wrangler@latest deploy
```

The account id appears in the dashboard URL: `https://dash.cloudflare.com/<account-id>/...`.

## Using an API token instead of a browser login

Create a token at **My Profile → API Tokens → Create Token → Edit Cloudflare Workers**. Cloudflare shows it once, so copy it immediately.

```bash
export CLOUDFLARE_API_TOKEN=<token>
export CLOUDFLARE_ACCOUNT_ID=<account-id>   # only if the token sees multiple accounts

cd casino
npx --yes wrangler@latest whoami
npx --yes wrangler@latest deploy --dry-run
npx --yes wrangler@latest deploy
```

## Docker-only path

From the repository root:

```bash
docker build -t nebula-casino:verify casino
docker run --rm nebula-casino:verify npm test
```

To preflight and deploy with a token:

```bash
docker run --rm -e CLOUDFLARE_API_TOKEN -e CLOUDFLARE_ACCOUNT_ID \
  -v "$PWD/casino:/app" -w /app node:24-alpine \
  npx --yes wrangler@latest deploy --dry-run

docker run --rm -e CLOUDFLARE_API_TOKEN -e CLOUDFLARE_ACCOUNT_ID \
  -v "$PWD/casino:/app" -w /app node:24-alpine \
  npx --yes wrangler@latest deploy
```

Leave out `-e CLOUDFLARE_ACCOUNT_ID` if your token only sees one account. Alpine is fine for `deploy` and `--dry-run`; it is not fine for `wrangler dev` because the `workerd` binary is missing there. Use `node:24-bookworm` for local Worker development.

## What the deploy does

| File | Role |
| --- | --- |
| `casino/wrangler.toml` | Worker name, Durable Object binding, SQLite migration, `BURN_MS = "3000"`, static assets from `.`. |
| `casino/cloudflare/worker.mjs` | Worker entry and `StationRoom` Durable Object. |
| `casino/.assetsignore` | Keeps source and config files out of the public site. |

One Durable Object instance named `station` is the whole floor. Wallets travel with their sockets; the object stores only ids, colors, counters, and burn deadlines. The object hibernates when idle and wakes for messages and burn alarms.

No environment secrets are required. `BURN_MS` is a plain variable in `wrangler.toml`.

## Verify the deploy

Replace `<host>` with your `workers.dev` host or custom domain.

```bash
curl -fsS https://<host>/__station
# {"version":1,"players":0,"rooms":{"floor":0,"smoke":0}}

curl -fsSI https://<host>/
curl -fsSL "https://<host>/?g=slots" -o /dev/null -w '%{http_code}\n'
```

The last command should print `200`. A request to `/games/slots.html` may answer `307` to `/games/slots`; following redirects also gives `200`. That is normal asset behavior.

Then check in a browser:

1. Open `/` in two windows. Both avatars should appear and both should start with 1000 chips.
2. Open `?g=slots` in one window and place a bet. The other window's balance changes too.
3. Open `?r=cashier`, convert 1000 chips into ten cigarettes, enter the smoking room, and watch one burn in about three seconds.
4. In DevTools → Network, confirm `/__ws` upgrades successfully. On the Worker URL it is `wss://`.

These paths must return `404`:

```
/server/server.mjs
/cloudflare/worker.mjs
/test/worker-do.test.mjs
/wrangler.toml
```

If one returns `200`, stop and fix `.assetsignore` before sharing the URL.

## Custom domains

The hostname is never written into the repository. Pass it at deploy time:

- From CI: set `CLOUDFLARE_CUSTOM_DOMAIN` (see the CI sections below).
- From your machine: `npx --yes wrangler@latest deploy --domain casino.example.com`

`--domain` attaches the hostname as a Workers Custom Domain. Cloudflare creates the DNS record and the certificate. Because the deploy then has a route and `wrangler.toml` does not set `workers_dev`, Wrangler turns the `*.workers.dev` URL off. A deploy without `--domain` turns it back on.

Requirements:

- The domain's zone is active in the same Cloudflare account as the Worker.
- The hostname has no existing CNAME record. Delete it first if it has one.

## Deploying from CI

Both CI systems run the same deploy steps inline in their config files: `.github/workflows/deploy.yml` and `.gitlab-ci.yml`. They check the settings, run `wrangler deploy` (with `--domain` when a custom domain is set), and print colored banners in the job log. Every deploy run ends in a big ASCII banner: green SUCCESS or red FAILED. GitHub prints it in its own step (`SUCCESS → <url>`, `DEPLOY FAILED`, `TESTS FAILED`) and on the run's summary page. GitLab prints it at the end of the job log, from `after_script`.

| Banner | When | Job result |
| --- | --- | --- |
| Red: FAILED, TESTS FAILED | A test or the dry run failed. Nothing is deployed. | fails |
| Red: FAILED, DEPLOY STOPPED | `CLOUDFLARE_API_TOKEN` missing, `CLOUDFLARE_ACCOUNT_ID` not 32 hex characters, or `CLOUDFLARE_CUSTOM_DOMAIN` not a bare hostname. Lists each problem. Nothing is deployed. | fails |
| Red: FAILED, DEPLOY FAILED (wrangler exit code N) | Wrangler exited with an error, printed above in the log. Wrangler uploads the code before attaching routes and domains, so a late failure can leave the new code live. | fails |
| Red: FAILED, DEPLOY FAILED BEFORE IT STARTED | A setup step (checkout, setup-node) failed before the deploy ran. Nothing is deployed. | fails |
| Yellow: NO CUSTOM DOMAIN SET | No `CLOUDFLARE_CUSTOM_DOMAIN`; deploying to `workers.dev`. | continues |
| Green: SUCCESS | Lists the live URL(s), read from Wrangler's deploy record. | passes |
| Yellow: URL SHOWS \*\*\* ? (GitHub) | `CLOUDFLARE_CUSTOM_DOMAIN` exists as a secret, so GitHub masks the URL. The SUCCESS step is named `SUCCESS (URL masked as ***, see banner)`. The banner lists the fix: add the Variable if missing, delete the Secret, run Deploy again. | passes |
| Yellow: URL SHOWS [MASKED] ? (GitLab) | Any deploy with `CLOUDFLARE_CUSTOM_DOMAIN` set. GitLab cannot tell a job whether a variable is masked, so this note always shows; ignore it if the URL above it is readable. It lists the fix: delete the variable, add it again with Visibility: Visible, press Deploy again. | passes |

Tests run on every push. They start with the same settings check, inlined in `.github/workflows/ci.yml` and `.gitlab-ci.yml`, which prints a yellow banner when a deploy setting is not available to that run. It never fails CI.

Settings:

| Setting | Required | Notes |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | yes | Token template **Edit Cloudflare Workers**. Store as a secret / masked variable. |
| `CLOUDFLARE_ACCOUNT_ID` | only if the token sees more than one account | 32 hex characters: **Workers & Pages → Account Details → Account ID**. Leave it unset, not empty, otherwise. |
| `CLOUDFLARE_CUSTOM_DOMAIN` | no | Bare hostname, e.g. `casino.example.com`. Store as a plain variable: GitHub shows secrets as `***` and GitLab shows masked variables as `[MASKED]` in logs, which would hide the URL in the green banner. A secret still deploys; the Deploy run then prints a yellow banner with the steps to move it. |

### GitHub Actions

The workflows are at the repository root, not under `casino/`. GitHub only reads `.github/workflows/` at the repo root.

1. Push the repository to GitHub and make sure Actions are enabled.
2. Go to **Settings → Secrets and variables → Actions**. Add `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID` if needed) on the **Secrets** tab, and `CLOUDFLARE_CUSTOM_DOMAIN` on the **Variables** tab.
3. Every push and pull request runs `.github/workflows/ci.yml`: the settings check, tests, and a dry run. It never needs a token.
4. Deploy only runs by hand: **Actions → Deploy → Run workflow**. It runs `npm test` and `wrangler deploy --dry-run`, then the inline Deploy step in `.github/workflows/deploy.yml`.
5. When it finishes, the green SUCCESS step, named `SUCCESS → <url>`, shows the URL in an ASCII banner. The run's summary page shows it as a link too. If `CLOUDFLARE_CUSTOM_DOMAIN` is a secret, the URL shows as `***`, the step is named `SUCCESS (URL masked as ***, see banner)`, and a yellow banner lists the fix.

### GitLab CI

1. Go to **Settings → CI/CD → Variables**. Add `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID` if needed) with **Mask variable** ticked. Add `CLOUDFLARE_CUSTOM_DOMAIN` with it unticked.
2. Every pipeline runs the `tests` job: the settings check, tests, and a dry run.
3. On `main`, the `deploy` job is a manual job: press its play button. It runs the inline deploy steps in `.gitlab-ci.yml`.
4. The green SUCCESS banner at the end of the `deploy` job log shows the URL. With `CLOUDFLARE_CUSTOM_DOMAIN` set, a yellow note follows it on fixing `[MASKED]`; ignore it if the URL is readable.

If you tick **Protect variable**, GitLab only passes the variable to pipelines on protected branches or tags. The default branch is protected by default, so `deploy` on `main` still gets it; the settings check on other branches will report it as not available.

## Updates and rollback

To update the live game, run the Deploy workflow (GitLab: the `deploy` play button) or repeat the CLI deploy:

```bash
cd casino
npm test
npx --yes wrangler@latest deploy --dry-run
npx --yes wrangler@latest deploy
```

To roll back:

- Dashboard: **Workers & Pages → nebula-casino → Deployments → previous version → Rollback**.
- CLI: `npx --yes wrangler@latest rollback` with an optional `--message "why"`.

A rollback moves the version pointer. It does not undo a Durable Object migration or rewrite stored ids and counters. Do not casually edit the `v1` migration tag in `wrangler.toml`; it is what created the SQLite-backed `StationRoom` class.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| Authentication error | Run `wrangler whoami`. Re-login or replace `CLOUDFLARE_API_TOKEN`. Set `CLOUDFLARE_ACCOUNT_ID` for multi-account tokens. |
| Deployed to the wrong account | `wrangler logout && wrangler login`, or export the correct `CLOUDFLARE_ACCOUNT_ID` for every command. |
| Worker name conflict | Change `name` in `casino/wrangler.toml`. |
| `/__station` returns 404 | You are on a static host or an old URL. Use the Worker URL. |
| WebSocket never upgrades | Use the HTTPS Worker URL. No `?server=` is needed on Workers. |
| Old code after a deploy | Hard-refresh, re-check `/__station`, then use Deployments or rollback. |
| Red DEPLOY STOPPED banner | It lists each missing or invalid setting. Fix them in the CI settings and run Deploy again. |
| `Could not route to /client/v4/accounts/.../workers/services/... [code: 7003]` | The account id is not a 32-character hex id. Copy it again from Account Details, or delete `CLOUDFLARE_ACCOUNT_ID` if the token sees one account. |
| Green banner shows `https://***` or `https://[MASKED]` | `CLOUDFLARE_CUSTOM_DOMAIN` is a secret or masked variable. GitHub: add it on the Variables tab, delete the Secret, run Deploy again. GitLab: delete the variable, add it again with Visibility: Visible, press Deploy again. The yellow banner after SUCCESS lists the same steps. |
| Custom domain deploy fails on an existing record | The hostname already has a CNAME record. Delete that DNS record and deploy again. |
| Docker build fails on `.wrangler/tmp` | `.dockerignore` excludes `.wrangler`; rebuild from the latest code. |
| `wrangler dev` fails on Alpine with `workerd ENOENT` | Use `node:24-bookworm` for `dev`. Alpine is fine for deploy and dry-run. |
| A source path serves 200 | Restore the exact patterns in `casino/.assetsignore` and run `npm test`. |
| Durable Object migration error | Keep the `v1` / `new_sqlite_classes = ["StationRoom"]` entry and deploy with Wrangler, not by pasting code into the dashboard. |

## Local development

```bash
cd casino
npm start           # Node relay on http://localhost:8910
npm run dev:worker  # Worker locally on http://localhost:8787
npm run deploy:dry-run
```

Opening `casino/index.html` with `file://` runs a solo session with no network and no other players.
