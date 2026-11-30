<h1 align="center">Alien Casino</h1>

<p align="center">
  <strong>A tiny multiplayer casino that runs in a browser.</strong><br>
  Seven games spend your buckazoids, and a smoking room on a space station floor.
</p>


---


<p align="center">
  <picture><img src="https://raw.githubusercontent.com/MarcusHoltz/marcusholtz.github.io/refs/heads/main/assets/img/header/header--game--alien-casino-multiplayer-smoking.jpg" alt="Nebula Casino header banner: alien casino floor with multiplayer smoking room"></picture>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/runs%20in-any%20browser-1d99f3" alt="Runs in any browser">
  <img src="https://img.shields.io/badge/deploys%20to-Cloudflare%20Workers-f38020" alt="Deploys to Cloudflare Workers">
  <img src="https://img.shields.io/badge/dependencies-none-green" alt="No dependencies">
</p>

<p align="center">
  <a href="#run-it-locally">Run</a> ·
  <a href="#put-it-online">Deploy</a> ·
  <a href="#the-seven-games">Games</a> ·
  <a href="#buckazoids">Buckazoids</a> ·
  <a href="#where-things-live">Files</a> ·
  <a href="#adding-a-game">Add a game</a>
</p>


---


## 👍 Overview

A tiny multiplayer casino that runs in a browser. Seven games share your buckazoids, players walk around a small station floor, and everything you see is drawn as chunky glyphs on Canvas. No accounts, no signup, no real money, no image files, no JavaScript dependencies.

Open it in two tabs and you are in the same room.

<p align="center">
  <img src="https://raw.githubusercontent.com/MarcusHoltz/marcusholtz.github.io/refs/heads/main/assets/img/posts/game--montage-of-casino.png" alt="Montage of Nebula Casino games">
</p>

## What you can do

- Walk around the floor with the arrow keys or WASD, or click where you want to go.
- Play seven games: slots, roulette, paigow, pachinko, scratchoff, flipacoin, and wheelrotate.
- Win or lose chips against the same shared balance that every other game and every other player uses.
- Trade whole packs of chips for cigarettes at the service window, then take them into the smoking room.
- Watch other players move in real time. Nobody has a name; everyone is a color and a glyph.

The visuals are procedural: symbols, numerals, and wordmarks are generated fresh on every load. Sound is made with WebAudio, and plays only on game actions (no constant background hum). Nothing is fetched from the network except the page itself and the optional multiplayer socket.

## Run it locally

With Docker, from the repository root:

```bash
docker compose -f casino/compose.yml up -d --build casino
```

Then open **http://localhost:8910**. Open it in a second window to see the shared floor.

Or, with Node.js 22+ and no Docker:

```bash
cd casino
npm start
```

The same URL works. Opening `casino/index.html` directly with `file://` gives you a solo version with no network and no other players.

To run the tests:

```bash
cd casino
npm test
```

## Put it online

The whole project deploys to the Cloudflare free tier as one Worker. The pages and the multiplayer socket live at the same address.

```bash
cd casino
npx --yes wrangler@latest login
npx --yes wrangler@latest deploy
```

You will get a URL like `https://nebula-casino.<your-subdomain>.workers.dev`. Send that link to a friend and they are in your casino. No separate relay URL, no server to keep alive.

### Deploy from CI (GitHub Actions or GitLab CI)

Nothing in the repository names your account or your domain. CI reads them from these settings:

| Setting | Required | GitHub (Settings > Secrets and variables > Actions) | GitLab (Settings > CI/CD > Variables) | What it does |
| --- | --- | --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | yes | Secret | Variable, masked | Lets CI deploy. Create it at dash.cloudflare.com > My Profile > API Tokens > Create Token > template "Edit Cloudflare Workers". |
| `CLOUDFLARE_ACCOUNT_ID` | only if the token sees more than one account | Secret | Variable, masked | Picks the account. 32 hex characters, from Workers & Pages > Account Details > Account ID. |
| `CLOUDFLARE_CUSTOM_DOMAIN` | no | Variable (a Secret deploys, but the URL shows as `***`) | Variable, not masked | Serves the casino only at this hostname, e.g. `casino.example.com`. |

1. Add the settings above.
2. Push. Tests run on every push (and on GitHub pull requests). If a deploy setting is missing, the CI log shows a yellow warning banner; it never fails CI.
3. Start the deploy by hand. GitHub: Actions > Deploy > Run workflow. GitLab: the play button on the `deploy` job of a `main` pipeline.
4. Check the result. Every deploy run ends in a big ASCII banner. Success: a green SUCCESS banner with the live URL. GitHub shows it in a step named `SUCCESS → <url>` and on the run's summary page with the URL as a link. Failure (tests, settings, Wrangler, or a setup step): a red FAILED banner with the reason. GitHub shows it in a red `TESTS FAILED` or `DEPLOY FAILED` step and on the summary page. GitLab prints both at the end of the job log (after_script). DEPLOY STOPPED in the banner means missing or invalid settings; nothing was deployed. DEPLOY FAILED (wrangler exit code N) means Wrangler failed; its error is in the log just above.

With `CLOUDFLARE_CUSTOM_DOMAIN` set, the deploy runs `wrangler deploy --domain <that value>`. Cloudflare creates the DNS record and certificate, and the `workers.dev` URL is turned off, so only your domain serves the casino. The domain's zone must be active in the same Cloudflare account, and the hostname must not already have a CNAME record. Without it, the deploy uses the `workers.dev` URL.

Store the domain as a plain variable, not a secret or masked variable: GitHub shows secrets as `***` and GitLab shows masked variables as `[MASKED]` in logs, which would hide the URL in the green banner. If the domain is a GitHub secret, the Deploy run warns with a yellow banner and the steps to move it to a variable. GitLab cannot tell a job whether a variable is masked, so with a custom domain set its deploy log always ends with a short note on fixing `[MASKED]`.

If you want API tokens, GitHub Actions, custom domains, rollback, or help with deployment problems, see [docs/deployment.md](docs/deployment.md).

## The seven games

Each game can also be opened directly:

| Game | Link |
| --- | --- |
| Slots | `?g=slots` |
| Roulette | `?g=roulette` |
| Paigow | `?g=paigow` |
| Pachinko | `?g=pachinko` |
| Scratchoff | `?g=scratchoff` |
| Flip a coin | `?g=flipacoin` |
| Wheel | `?g=wheelrotate` |

For example: `http://localhost:8910/?g=slots`.

## Buckazoids

Everyone starts with 1000 chips. Every bet and payout moves that one shared wallet. There are no free-chip buttons, gifts, or refills. If a bet would leave you short, the floor quietly puts you back at 1000 chips and lets the bet proceed.

The cashier converts 1000 chips into one pack of ten cigarettes. In the smoking room each cigarette burns for about three seconds; leaving early keeps your remaining time for the next visit. Reloading the page makes you a new visitor with a fresh wallet. Nothing is saved and nothing is real money.

## Where things live

| Path | What it is |
| --- | --- |
| `casino/index.html` | The page you open. |
| `casino/casino.js` | The floor, routing, avatars, and wallet bridge. |
| `casino/games/` | The seven game pages. |
| `casino/games.js` | The list of games shown in the lobby. |
| `casino/station.js` | The wallet and smoking-room rules. |
| `casino/server/server.mjs` | The tiny local WebSocket server. |
| `casino/cloudflare/worker.mjs` | The same server as a Cloudflare Worker. |
| `.github/workflows/deploy.yml` | GitHub CI deploy: checks settings, deploys, ends in an ASCII SUCCESS step with the live URL or a FAILED step with the reason (`.gitlab-ci.yml` has the same steps). |
| `docs/deployment.md` | Full deployment guide. |
| `casino/README.html` | Developer manual: glyph engine, machine API, and rendering rules. |

## Adding a game

Put a page in `casino/games/`, include `casino-api.js`, and add one entry to `GAMES` in `casino/games.js`. The developer manual in `casino/README.html` explains the `Casino.get()` / `Casino.add()` contract and the drawing rules.

## More details

- [Deploying to Cloudflare Workers](docs/deployment.md) — tokens, CI, domains, rollback, verification, troubleshooting.
- [Developer manual](casino/README.html) — glyph engine, game bridge, deep links, rendering rules.
