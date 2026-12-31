# Piyush Komali Portfolio

The site is a static Next.js export hosted on Cloudflare Pages. Dynamic APIs live
in `functions/` as Pages Functions. Film reviews are stored in Neon Postgres and
the private review importer uses a native Cloudflare Workers AI binding.

## Local setup

1. Install the pinned Bun CLI once with
   `npm install -g bun@1.4.2-canary.20261008.1`, then run `bun install`.
   `bun --revision` should report `1.4.3-canary.1+620b50f6a`.
   npm is only used to bootstrap this exact Bun release; Bun manages project dependencies.
2. Create a Neon project and copy its pooled connection string.
3. Create `.env.local` with `DATABASE_URL=...`, then run `bun run db:migrate`.
4. Copy `.dev.vars.example` to `.dev.vars` and fill in the Pages Function secrets.
5. Run `bun run cf-typegen`, then `bun run preview:build` to build and test the complete Pages runtime.

After the first build, use `bun run preview` to start Pages Functions against the
existing `out/` directory. Leave it running while editing Functions. Re-run
`bun run build` after editing Next.js pages or components; Wrangler will serve the
updated static output without restarting.

`bun run dev` serves the static Next.js frontend only; API calls require the Wrangler
preview command.

## Cloudflare Pages setup

- Project name in `wrangler.jsonc`: `piyushkomali` (change it if the
  existing Pages project uses a different name).
- Build command: `sh scripts/build-pages.sh`
- `wrangler.jsonc` sets `BUN_VERSION=1.4.2` for Pages’ initial tool detection
  and `SKIP_DEPENDENCY_INSTALL=1` so the explicit frozen Bun install controls dependencies.
  The build command bootstraps the pinned checker, since stable Bun 1.4.2 lacks it.
  The script also verifies the production Pages Functions bundle with Wrangler.
  Do not put this npm-only canary version in `packageManager` or `BUN_VERSION`:
  Pages interprets it as a GitHub release tag and fails before building.
- Build output directory: `out`
- Workers AI binding: `AI`
- Add `DATABASE_URL`, `ADMIN_PASSWORD`, `ADMIN_SESSION_SECRET`, and `TMDB_API_KEY`
  as encrypted variables for both preview and production. Set the public
  `LISTENBRAINZ_USERNAME` in the `vars` section of `wrangler.jsonc`.
- Redeploy after adding or changing bindings.

Run the Neon migration before the first deployment. Schema changes must be added
as new files in `db/migrations`; do not edit an already-applied migration.

## Validation

`bun run lint` runs Oxlint with React, Next.js, TypeScript, accessibility checks,
and the recommended `@interfere/landmines` rules. Warnings also fail the command.
`bun run lint:fix` applies available safe fixes. Landmines requires Node.js
22.18 or newer. Generated Next.js, Cloudflare, and build files are excluded.
The Landmines preset checks for hidden failures and unreliable tests; it does
not attempt to determine whether code was written by AI.
The prefetch caching suites retain file-scoped test-double exceptions for their
browser/storage and Cloudflare cache simulations. Narrow React exceptions preserve
loading, hydration, and clock-based cache freshness behavior.

`bun.lock` is the only project lockfile. Use `bun install --frozen-lockfile`
on build runners and `bun add` / `bun add -d` when adding packages.
The Pages build script pins and verifies the Bun distribution. Stable Bun 1.4.2
cannot run `bun check`, so this project currently uses the canary above.

`bun run typecheck` runs Bun's native checker before the Next.js build.
Next.js development and builds run on Bun via `bun --bun next`; tests still
use Vitest through `bun run test`. Wrangler keeps its supported Node runtime,
so keep Node.js installed for Cloudflare tooling. Production APIs continue to
run as Cloudflare Pages Functions.

TypeScript stays installed for Next.js and editor support. Node, React, and MDX
ambient types are listed explicitly, and CSS imports have a declaration in
`types/assets.d.ts`. The preview script preserves its existing Wrangler 4.141.0 pin through `bunx`;
start, deploy, and type generation use the Wrangler version in `bun.lock`.
Native install scripts are explicitly allowed for Tailwind oxide, esbuild, and workerd.

```sh
bun run lint
bun run test
bun run typecheck
bun run build
bun run cf-typegen
```

## Music setup and migration

1. Create a [MusicBrainz account](https://musicbrainz.org/register), then sign
   in to [ListenBrainz](https://listenbrainz.org/). Use the profile's username
   for `LISTENBRAINZ_USERNAME`. The portfolio reads public ListenBrainz data,
   so its Pages Function needs only the username.
2. In [Connect music services](https://listenbrainz.org/settings/music-services/details/),
   connect Last.fm and select all history for the `piyushk12` import. If Last.fm
   hides recent listening information, the importer needs access to that
   history. Check your ListenBrainz profile for both recent and older listens
   before disconnecting Last.fm. If the connector cannot retrieve your
   history, use a Last.fm data export and convert its timestamps, track names,
   artist names, and optional album names to the
   [ListenBrainz import format](https://listenbrainz.readthedocs.io/en/latest/users/json.html).
3. Connect Spotify for future listening or choose a compatible scrobbler from
   [ListenBrainz's client list](https://listenbrainz.org/add-data/). Use one
   source per player to avoid double-counting. Play a track and confirm it
   shows up as playing now, then in completed listens when the service syncs.
4. Set the username in `wrangler.jsonc` and deploy. Check `/api/now-playing` for the
   expected username and data, then open `/music` and follow a track link.
   The rankings are for the previous calendar month. ListenBrainz computes
   them separately and they may take time to appear after importing history.
   Retire the legacy Last.fm binding after verifying the site uses ListenBrainz.

### Music outage backup

On a fresh database, apply `db/migrations/0002_music_snapshot.sql` with
`bun run db:migrate` before deploying the music API. After deployment, request
`/api/now-playing` while ListenBrainz is healthy to seed the first backup,
then verify the `listenbrainz:<username>` row in `music_snapshots`.

Each complete ListenBrainz response saves one dashboard in Neon. Concurrent
older responses cannot overwrite a newer backup. If any section fails, the API
returns the entire last successful dashboard without an age cutoff, preserving
its timestamp and disabling live playback. Upstream sections are fetched
together, and the backup is scoped to the configured ListenBrainz account.

A first-time browser can use this server backup. If ListenBrainz is unavailable
and no backup can be read, the API returns an error.
Snapshot write failures are logged and do not prevent live music from loading.
