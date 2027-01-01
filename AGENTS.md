# Genji Ball Discord bot

The Discord bot for the Genji Ball Ranked server: one Cloudflare Worker (TypeScript) with its own D1 database. Free tier only. The [README](README.md) says what each command does and how the bot is set up.

## Commands

| Command                                          | Use                                                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `npm ci`                                         | Install (also installs the pre-commit hook)                                                                               |
| `npm run check`                                  | Typecheck, Prettier, Oxlint, the file-size check, then the tests. What CI runs. **It must pass before a change is done.** |
| `npm test`                                       | The tests only (`node --test` on the `.ts` files, Node 22.18 or newer)                                                    |
| `npm run format`                                 | Prettier on everything                                                                                                    |
| `npm run register`                               | Send `scripts/commands.ts` to Discord. Needed after changing a command's name or options                                  |
| `npm run deploy`                                 | Apply the new migrations to the live database, then deploy the Worker                                                     |
| `npm run db:migrate:local` / `db:migrate:remote` | Apply the migrations to the local / live database only                                                                    |

The tests use an in-memory D1 (`node:sqlite`) and fake Discord and site APIs behind `fetch` (`test/helpers.ts`; signed interactions and cron runs in `test/worker.ts`). They can't open Discord: a PR says what was tried with the real bot.

## Code

The team's [STYLE.md](https://github.com/Genji-Ball-Team/.github/blob/main/STYLE.md) is the rulebook (naming, file size, types, errors, tests); `npm run check` enforces what it can through `@genji-ball-team/style`. What's particular to the bot:

- **TypeScript, run as it is.** Wrangler bundles `src/` for the Worker, and Node runs the tests and scripts straight from the `.ts` files by stripping the types. So only syntax that can be erased (no `enum`, no parameter properties), and imports name the `.ts` file. Three tsconfigs: the root one (`src/`, the Workers' types), `test/` (adds Node's) and `scripts/` (Node's only).
- **Data at the edges.** `Env` (`src/env.ts`) lists every binding, var and secret. The site's answers are read by the parsers in `src/site-answers.ts`, Discord's interactions by `src/interaction.ts`, both with the helpers in `src/parse.ts`: a site answer of the wrong shape throws `BadAnswer`, which the usual error paths handle. D1 rows are typed where they're read (`first<Row>()`), from the bot's own migrations.
- **Tourneys** are four files: the cron (`src/tournament.ts`), the buttons (`src/tourney-signup.ts`), the messages (`src/tourney-messages.ts`, no D1 or Discord calls) and what both share (`src/tourney-store.ts`).

## How it works

- **Interactions.** Discord sends slash commands, button presses and autocomplete to `POST /interactions`, signed with Ed25519 (`verifyRequest` in `src/discord.ts`). Discord wants an answer within 3 seconds: anything that calls the site or Discord answers "deferred" at once and finishes in `ctx.waitUntil`, editing the reply (`src/index.ts`).
- **Commands.** Everything is under one `/gr` command (`scripts/commands.ts`), registered in the Genji Ball server (`DISCORD_GUILD_ID`).
- **Cron.** Every minute: the tourneys' Confirm DMs and lists (`src/tournament.ts`) and the lobby status (`src/lobbies.ts`); every `TOURNEY_REFRESH_MINUTES` the site's new or changed tourneys; every 5 minutes the tournament match results (`src/results.ts`) and the duels (`src/duels.ts`); every `LEADERBOARD_REFRESH_MINUTES` the live leaderboards; every `RANK_REFRESH_MINUTES` the rank roles (`src/ranks.ts`). What the cron keeps between runs is in `bot_state` (`src/state.ts`).
- **Tourneys** are made on the site (lobbies, hosts, standings). The bot posts each one with Register / Unregister buttons, DMs the registered players a Confirm button `CONFIRM_MINUTES` before the start, then replaces the post with the list of confirmed players. With `SITE_TOKEN`, the sign-ups are one list with the site's (`signup`, README "One list with the site"): Register asks for the in-game name and signs the player up there too, and `entrants` keeps what only Discord has (the user, Confirm, the DM). Without it, the bot keeps its own list.
- **Rank roles** (`src/ranks.ts`). Staff link members to their site player (`/gr link`); every `RANK_REFRESH_MINUTES` the bot reads the members and their tiers (the tiers only when the match feed has moved, or hourly) and keeps one rank role on each linked member, and notes who has a God or Demigod role (the 1v1 tourney's titles) for the leaderboards. The site reads those from the bot's `GET /titles`, through a service binding.
- **Tourney pictures** (`src/screenshot.ts`). When a tourney is marked done, or with `/gr results`, Cloudflare's browser (the `BROWSER` binding) takes a picture of its site page, posted in `TOURNEY_RESULTS_CHANNEL_ID`.
- **The site.** Every number comes from ranked.genjiball.us's public API (`src/site.ts`), documented in genjiball-ranked's [`docs/api.md`](https://github.com/Genji-Ball-Team/genjiball-ranked/blob/main/docs/api.md) ("Site"). The only writes are the tourney sign-ups, through the bot's own routes ("Discord bot sign-ups"), behind `SITE_TOKEN`.

## Limits

- **Outgoing requests.** A Worker run on the free plan makes at most 50 requests. The cron's `Discord` client gets a budget (`new Discord(env, 45)`) and counts site requests too: cron work checks what's left before each step and carries on in the next minute rather than running out halfway.
- **genjiball-ranked's D1 is on the free tier too.** Each site request costs it reads, and some are expensive (a player search reads every alias, `/gr stats` reads every rated round). Don't call the site more than needed: render once and reuse (the live boards share one drawing), and cache what autocomplete and repeated commands ask for (`Site.get`'s `cache` option: a minute, for players and the leaderboard; never for tourneys, sign-ups or the match feed).
- **Timeouts.** Every site request has a time limit (`SITE_TIMEOUT_SECONDS`, 2 s for autocomplete) and every Discord one 10 s. A timeout is an error like any other: the same error paths handle it.
- **Discord rate limits.** `Discord.call` retries a 429 once, when the wait is 5 s or less; a longer one is thrown, and the cron carries on next minute. A global limit ends the run's requests. A 502–504 is retried once, except a POST (it may have gone through). Bulk work (DMs) is spread over cron runs.

## Discord habits

- **No pings unless meant.** Every message sets `allowed_mentions` (`noPings` by default). The tourney posts, lists and results ping nobody.
- **Staff commands** are checked in the bot (`isStaff`: the `STAFF_ROLE_ID` role or Administrator), not only hidden in Discord's settings. Their replies are ephemeral.
- **Regions.** EU and NA are separate everywhere, like on the site: a region option or button, never a mixed list.
- Escape player names for markdown (`escapeMarkdown`) and keep messages under Discord's limits (2000 characters, 25 embed fields, 25 autocomplete choices).

## Config and data

- Settings are `[vars]` in `wrangler.toml`, read through a small helper with a default. The bot token (`DISCORD_TOKEN`) and the site's (`SITE_TOKEN`) are `wrangler secret`s, never in the repo.
- Every setting, secret, route and table is listed in the README ("Settings and data"): keep it in step.
- The schema is the D1 migrations in `migrations/` (`0001_initial.sql`, ...), applied by `npm run deploy` before the Worker goes out, like genjiball-ranked. The tests build their database from the same files.
- **A schema change** is a new file, `migrations/NNNN_what.sql` (next number, plain `CREATE TABLE` / `ALTER TABLE ... ADD COLUMN`). **Never edit a migration that was merged**: production has already run it. A migration can't be undone by rolling the Worker back, so keep it compatible with the previous code. Update the table list in the README, and say in the PR what the migration does.

## Deploying

Deploy only to the Genji Ball Cloudflare account, the one genjiball.us is on (pinned as `account_id` in `wrangler.toml`; the migration commands use it too): check `npx wrangler whoami` first, never a personal account. After a change to `scripts/commands.ts`, also `npm run register`.

## PR habits

- One topic per PR, branched from `main`. Fill in `.github/PULL_REQUEST_TEMPLATE.md`, and link the issue (`Fixes #12`).
- Follow STYLE.md (above) and the surrounding code: small modules, a comment saying why where it isn't obvious, a test for each behaviour.
- Commits are made as `GenjiBallTeam`.

## Other repos

The bot is one of five repos in the Genji-Ball-Team org, cloned side by side in the same parent folder:

| Repo                     | What it is                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `GenjiBall-CE`           | The game (OverPy Workshop mode). Ranked logging is on its `v1.3.3R` branch                                 |
| `genjiball-ranked`       | Cloudflare Worker: upload API, log parser, ratings, website at ranked.genjiball.us. The API this bot reads |
| `genjiball-host-tool`    | Tauri app: watches the host's Workshop log folder and uploads matches                                      |
| `Discord-Bot` (this one) | The Discord bot                                                                                            |
| `genjiball-ui`           | The UI library `@genji-ball-team/ui`: tokens, icons and web components for the site and host tool          |

- A feature the API doesn't have yet is an issue (and PR) in genjiball-ranked first, linked from here (`Genji-Ball-Team/genjiball-ranked#12`). Posting to Discord is this bot's job: the ranked server only offers the API it reads.
- Each repo has its own `AGENTS.md`; follow it when working there.
