# mytube on Cloudflare Workers

The app runs as a Cloudflare Worker and serves the existing `public/` UI. A single SQLite-backed Durable Object stores all user state — channel subscriptions, pinned videos, watched/favorite/dismissed history, and the cached video listings themselves. A Cloudflare Cron Trigger replaces the old nightly VPS cron job, calling the YouTube Data API v3 directly from the Worker instead of shelling out to `yt-dlp`. No R2, paid database, or external storage service is used.

Shorts are hidden by default. Each subscribed channel has a **Display shorts** toggle, and its preference is saved with the user's account. Home initially loads up to 12 uploads per channel. Nightly refresh fetches additional upload pages only when needed to fill a channel's 12 regular-video slots; otherwise, more uploads are fetched only when **Load 12 more** is clicked.

The YouTube Data API doesn't label videos as Shorts. The app approximates Shorts by duration (up to three minutes), so some regular short videos may also appear when **Display shorts** is enabled.

You can add a public X post URL from **Videos → +**. Its official X embed appears on Home and can be marked watched, favorited, or dismissed without leaving the app. X controls the embedded player; private, deleted, age-restricted, or non-embeddable posts may show a fallback link instead. Adding X posts does not require an X API key or sign-in.

Share a video or channel with another MyTube user from its **Share** action by entering their username. Shared videos are added to the recipient's Home like manually added videos; shared channels are added to their subscriptions.

The `kurt` account has a **User administration** section in Settings that lists registered accounts and allows deleting other users. Only `kurt` can use its authenticated admin API, and the admin account itself cannot be deleted from this dashboard.

## Local development

Requirements: Node.js 22.12 or newer and an authenticated Cloudflare account for deployment.

```sh
npm install
npm test
npm run typecheck
npm run dev
```

Set local secrets in `.dev.vars` (copy `.dev.vars.example`):

```dotenv
YOUTUBE_API_KEY=your-youtube-data-api-key
REGISTRATION_PAROLE=choose-a-registration-parole
MIGRATION_SECRET=choose-a-temporary-migration-secret
```

`YOUTUBE_API_KEY` is a Google Cloud API key with the YouTube Data API v3 enabled. Without it, channel/video refresh and search fail; login, register, and the rest of the app still work. The migration endpoint is disabled locally unless `MIGRATION_SECRET` is set. Do not commit `.dev.vars`.

## Deployment

Create a Cloudflare account on the Workers Free plan, then set the secrets and deploy:

```sh
npx wrangler login
npx wrangler whoami
npx wrangler secret put YOUTUBE_API_KEY
npx wrangler secret put REGISTRATION_PAROLE
npx wrangler secret put MIGRATION_SECRET
npm run deploy
```

Wrangler creates the Worker, serves the `public/` assets, provisions the SQLite-backed Durable Object, and registers the Cron Trigger — all from `wrangler.jsonc`; no dashboard upload or manual Durable Object creation is needed. The deploy command prints the Worker URL; it also appears under **Workers & Pages** in the Cloudflare dashboard.

Keep `MIGRATION_SECRET` only for the import step below. After a successful import, remove it with `npx wrangler secret delete MIGRATION_SECRET`.

### Deploy automatically from GitHub

Choose either Cloudflare Workers Builds or the GitHub Actions workflow in `.github/workflows/deploy.yml` for automatic deployment. Do not enable both for the same branch, or each push may deploy twice.

To use Workers Builds:

1. In Cloudflare, open **Workers & Pages → Create application → Connect Git repository** and select `Kurt108/mytube-cloudflare`.
2. Set `main` as the production branch and the repository root as the project root.
3. Use `npm test && npm run typecheck` as the build command. Keep the default deploy command, `npx wrangler deploy`.
4. Add `YOUTUBE_API_KEY`, `MIGRATION_SECRET`, and (after import) `REGISTRATION_PAROLE` as runtime secrets in **Workers & Pages → your Worker → Settings → Variables and Secrets**.

Workers Builds installs dependencies from `package-lock.json`, then deploys the Worker, Durable Object, and Cron Trigger configuration on pushes to `main`. You do not need to install or run Wrangler locally for this Git-based deployment.

To use GitHub Actions, add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as repository Actions secrets. The workflow runs tests and typechecking before deploying on pushes to `main`, and can also be started manually with **Actions → Deploy to Cloudflare Workers → Run workflow**. Keep runtime secrets such as `YOUTUBE_API_KEY` configured in Cloudflare; they are not needed as GitHub Actions secrets for deployment.

The old VPS `run.sh` nightly cron (`python3 generate.py` + `git commit`/`push`) is not part of the Worker deployment; do not run it after moving traffic to Cloudflare. The Cron Trigger (`triggers.crons` in `wrangler.jsonc`, currently `5 3 * * *` UTC) calls the Worker's `scheduled()` export, which refreshes every user's channels and pinned videos via one Durable Object call per user.

The project targets Workers Free: Durable Objects currently include 100,000 requests/day and 13,000 GB-s/day, with 5 GB of SQLite storage across the account. Each YouTube search costs 101 quota units (100 for `search.list`, 1 for the follow-up `videos.list` duration lookup) against the default 10,000 units/day YouTube Data API v3 quota. These limits can change; confirm current [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [platform limits](https://developers.cloudflare.com/durable-objects/platform/limits/), and the [YouTube Data API quota](https://developers.google.com/youtube/v3/getting-started#quota) before deploying. Free plan storage is account-wide, so other Durable Objects in the account use the same allowance.

## Import existing data

The importer reads the VPS's `state.json`, drops the per-user `data_file` field (channel/pinned-video data now lives inline in the Durable Object instead of in separate Basic-Auth-protected JSON files), and sends the result to the protected import API.

1. Deploy the Worker and set `MIGRATION_SECRET` as a Wrangler secret.
2. Run the import once, from the VPS or any machine that can read `state.json`:

   ```sh
   read -s -p "Temporary migration secret: " MIGRATION_SECRET
   export MIGRATION_SECRET
   node scripts/import-legacy.mjs https://<worker-name>.<account>.workers.dev /home/kurt/mytube/state.json
   unset MIGRATION_SECRET
   ```

3. Trigger a refresh once (click **Trigger** on the Worker's **Cron Triggers** tab in the Cloudflare dashboard, or wait for the next scheduled run) to populate `channels`/`pinned_channels` for every imported user.
4. Add the registration parole, then delete `MIGRATION_SECRET`:

   ```sh
   npx wrangler secret put REGISTRATION_PAROLE
   npx wrangler secret delete MIGRATION_SECRET
   ```

Import endpoints require the secret and become permanently unavailable after `/complete` succeeds. The import refuses to overwrite a Durable Object that already has users. Do not expose the temporary secret in shell history or logs.

## API compatibility

| Route | Notes |
| --- | --- |
| `POST /api/login`, `/api/register`, `/api/check-username` | `/api/register` is now a single step: username, password, confirmPassword, and parole all submit together (the old client-side parole gate is gone — the parole is checked server-side against the `REGISTRATION_PAROLE` secret). |
| `POST /api/reset-password` | New. Resets a user's password given the registration parole, mirroring kauftracker's reset flow. |
| `POST /api/account` | `delete` / `change_password`, authenticated via `X-Mytube-User` / `X-Mytube-Pass` headers, same as before. |
| `POST /api/channels`, `/api/videos` | `add` / `remove`, same request/response shape as before, minus the `data_file` field — `channels`/`pinned_channels` now come back inline on every response. |
| `POST /api/share-recipients` | Authenticated. Returns the sorted usernames of other registered users for the share dropdown. |
| `POST /api/share` | Authenticated. Takes `recipient`, `type` (`video` or `channel`), and `url`; adds a shared video or channel subscription to another MyTube user's account. |
| `POST /api/admin/users` | Authenticated as `kurt` only. `list` returns registered usernames; `delete` removes a specified user's account and data. |
| `POST /api/watched`, `/api/favorite`, `/api/dismissed` | Unchanged. |
| `POST /api/search` | Now backed by the YouTube Data API v3 (`search.list` + `videos.list`) instead of `yt-dlp`, which can't run inside a Worker. |

## Password-hash fix

Cloudflare Workers' Web Crypto implementation caps PBKDF2 at 100,000 iterations. The old VPS `api.py` used 200,000 iterations. **Every imported user's old password stops working** — PBKDF2 at 100,000 iterations never reproduces a hash that was computed at 200,000. After import, each user must use **Reset** with the registration parole once to pick a new password; from then on they log in normally.
