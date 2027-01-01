import assert from "node:assert/strict";
import { test } from "node:test";
import { resultsPost } from "../src/results.ts";
import { match } from "../src/site-answers.ts";
import { Site } from "../src/site.ts";
import { type FakeFeed, installFetch, sent, testEnv } from "./helpers.ts";
import { cron, env, posts } from "./worker.ts";

// ---------- tournament results ----------

/** A player in a match as the site sends it. */
interface RawPlayer {
  id: number;
  name: string;
  roundWins: number;
  kills: number;
  place: number;
  ratingBefore: number | null;
  ratingAfter: number | null;
}

/** A match as `/api/matches/:id` sends it. */
interface RawMatch {
  id: number;
  region: string;
  playedAt: string;
  void: boolean;
  tournament: boolean;
  tourney: { id: number; name: string; lobby: string } | null;
  players: RawPlayer[];
  rounds: { result: string }[];
}

const resultPlayers: RawPlayer[] = [
  {
    id: 2,
    name: "MauMau",
    roundWins: 7,
    kills: 31,
    place: 2,
    ratingBefore: 1962,
    ratingAfter: 2004,
  },
  {
    id: 1,
    name: "DrunkenWiz",
    roundWins: 11,
    kills: 38,
    place: 1,
    ratingBefore: 2043,
    ratingAfter: 2131,
  },
  {
    id: 3,
    name: "Anubis",
    roundWins: 1,
    kills: 12,
    place: 3,
    ratingBefore: 1736,
    ratingAfter: 1689,
  },
  {
    id: 4,
    name: "New_Guy",
    roundWins: 0,
    kills: 2,
    place: 4,
    ratingBefore: null,
    ratingAfter: 1012,
  },
];
const wins = (n: number) => Array.from({ length: n }, () => ({ result: "WIN" }));
const tourneyMatch = (fields: Partial<RawMatch> = {}): RawMatch => ({
  id: 900,
  region: "eu",
  playedAt: "2026-10-10T19:40:00Z",
  void: false,
  tournament: true,
  tourney: { id: 41, name: "EU FFA Tournament", lobby: "Lobby 1" },
  players: resultPlayers,
  rounds: [...wins(19), { result: "NONE" }],
  ...fields,
});
// The feed's own copy of a match, shaped like `GET /api/matches`: players with ratings, no stats,
// and `rounds` / `ratedRounds` as counts (only `GET /api/matches/:id` lists the rounds).
const feedCopy = (m: RawMatch) => ({
  ...m,
  rounds: m.rounds.length,
  ratedRounds: m.rounds.filter((r) => r.result !== "NONE").length,
  players: m.players.map(({ id, name, ratingBefore, ratingAfter }) => ({
    id,
    name,
    ratingBefore,
    ratingAfter,
  })),
});
const resultsMinute = Date.UTC(2026, 9, 10, 20, 2); // a :x2 minute, when results are checked

test("the results post: ranked by place, wins, kills and the rating change, no emojis or pings", () => {
  const message = resultsPost(new Site(testEnv), match(tourneyMatch(), "match"));
  const embed = sent(message).embeds[0];
  assert.equal(embed.title, "EU FFA Tournament · Lobby 1");
  assert.equal(embed.url, "https://ranked.genjiball.us/match?id=900");
  assert.equal(embed.color, 0x1c8888);
  assert.equal(
    embed.description,
    "EU · 19 rounds · <t:1791661200:D>\n\n" +
      "`1.` **DrunkenWiz** — 11 wins · 38 kills · 2043 → **2131** **+88**\n" +
      "`2.` **MauMau** — 7 wins · 31 kills · 1962 → **2004** **+42**\n" +
      "`3.` **Anubis** — 1 win · 12 kills · 1736 → **1689** **−47**\n" +
      "`4.` **New\\_Guy** — 0 wins · 2 kills · new → **1012**",
  );
  assert.deepEqual(message.allowed_mentions, { parse: [] });
  assert.doesNotMatch(JSON.stringify(message), /[\u{1F300}-\u{1FAFF}]/u);
});

test("results follow the match feed: posted once rated, edited on a change, deleted when voided", async () => {
  const e = env();
  const feed: FakeFeed = { entries: [], details: new Map() };
  const calls = installFetch({ feed });
  const old = tourneyMatch({ id: 800 });
  feed.entries.push({ seq: 1, match: feedCopy(old) });
  feed.details.set(800, old);

  // The first run only takes the cursor: matches from before the bot are never posted.
  await cron(e, resultsMinute);
  assert.equal(posts(calls, "results").length, 0);

  // A ranked (not tournament) match and an unrated tournament match: nothing.
  const ranked = tourneyMatch({ id: 901, tournament: false, tourney: null });
  const unrated = tourneyMatch({
    players: resultPlayers.map((p) => ({ ...p, ratingBefore: null, ratingAfter: null })),
  });
  feed.entries.push({ seq: 2, match: feedCopy(ranked) }, { seq: 3, match: feedCopy(unrated) });
  feed.details.set(901, ranked);
  feed.details.set(900, unrated);
  await cron(e, resultsMinute + 5 * 60_000);
  assert.equal(posts(calls, "results").length, 0);

  // Rated: the feed lists it again, and it's posted.
  const rated = tourneyMatch();
  feed.details.set(900, rated);
  feed.entries.push({ seq: 4, match: feedCopy(rated) });
  await cron(e, resultsMinute + 10 * 60_000);
  const [post] = posts(calls, "results");
  assert.match(
    post.body.embeds[0].description,
    /DrunkenWiz\*\* — 11 wins · 38 kills · 2043 → \*\*2131\*\* \*\*\+88\*\*/,
  );

  // Listed again with nothing new: no second post, no edit.
  feed.entries.push({ seq: 5, match: feedCopy(rated) });
  await cron(e, resultsMinute + 15 * 60_000);
  assert.equal(posts(calls, "results").length, 1);
  assert.equal(
    calls.filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/results/")).length,
    0,
  );

  // A longer copy changes the numbers: the post is edited.
  const longer = tourneyMatch({
    players: resultPlayers.map((p) =>
      p.id === 1 ? { ...p, roundWins: 12, ratingAfter: 2140 } : p,
    ),
  });
  feed.details.set(900, longer);
  feed.entries.push({ seq: 6, match: feedCopy(longer) });
  await cron(e, resultsMinute + 20 * 60_000);
  const edit = calls
    .filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/results/"))
    .slice(-1)[0];
  assert.ok(edit);
  assert.match(
    edit.body.embeds[0].description,
    /12 wins · 38 kills · 2043 → \*\*2140\*\* \*\*\+97\*\*/,
  );

  // Voided: the post is deleted.
  feed.entries.push({ seq: 7, match: { ...feedCopy(longer), void: true } });
  await cron(e, resultsMinute + 25 * 60_000);
  assert.ok(
    calls.some((c) => c.method === "DELETE" && c.path.startsWith("/channels/results/messages/")),
  );
  assert.equal(posts(calls, "results").length, 1);
});

test("a busy feed is read a page at a time and nothing is skipped", async () => {
  const e = env();
  const feed: FakeFeed = { entries: [], details: new Map() };
  const calls = installFetch({ feed });
  await cron(e, resultsMinute);
  for (let i = 0; i < 12; i++) {
    const m = tourneyMatch({ id: 1000 + i });
    feed.details.set(m.id, m);
    feed.entries.push({ seq: 10 + i, match: feedCopy(m) });
  }
  await cron(e, resultsMinute + 5 * 60_000);
  await cron(e, resultsMinute + 10 * 60_000);
  assert.deepEqual(
    posts(calls, "results").map((p) => p.body.embeds[0].url.split("=")[1]),
    Array.from({ length: 12 }, (_, i) => String(1000 + i)),
  );
});

test("a match that keeps failing is skipped after 3 tries; one the site can't answer is kept", async () => {
  const e = env();
  const feed: FakeFeed = { entries: [], details: new Map() };
  let detailDown = false;
  const calls = installFetch({
    feed,
    siteDown: (url) => detailDown && url.pathname === "/api/matches/950",
  });
  await cron(e, resultsMinute);
  // 950 can't be drawn (a bad answer from the site): it fails the same way every time.
  const bad = tourneyMatch({ id: 950 });
  feed.entries.push(
    { seq: 10, match: feedCopy(bad) },
    { seq: 11, match: feedCopy(tourneyMatch({ id: 951 })) },
  );
  feed.details.set(950, { ...bad, players: 42 });
  feed.details.set(951, tourneyMatch({ id: 951 }));
  const posted = () => posts(calls, "results").map((p) => p.body.embeds[0].url.split("=")[1]);
  await cron(e, resultsMinute + 5 * 60_000);
  await cron(e, resultsMinute + 10 * 60_000);
  assert.deepEqual(posted(), []);
  await cron(e, resultsMinute + 15 * 60_000);
  assert.deepEqual(posted(), ["951"]);
  assert.equal(
    await e.DB.prepare("SELECT 1 FROM bot_state WHERE key = 'match_feed_failure'").first<
      Record<string, unknown>
    >(),
    null,
  );

  // The site failing for a match (a 500): retried every run, never skipped.
  feed.details.set(950, tourneyMatch({ id: 950 }));
  feed.entries.push({ seq: 12, match: feedCopy(bad) });
  detailDown = true;
  for (let i = 4; i <= 8; i++) await cron(e, resultsMinute + i * 5 * 60_000);
  assert.deepEqual(posted(), ["951"]);
  detailDown = false;
  await cron(e, resultsMinute + 9 * 5 * 60_000);
  assert.deepEqual(posted(), ["951", "950"]);
});
