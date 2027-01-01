// Tournament results: every tournament match the site rates is posted in RESULTS_CHANNEL_ID,
// players ranked as in the tourney standings (most wins, ties broken by kills) with their wins,
// kills and rating change.
//
// The bot follows the site's match feed (`/api/matches?after=<cursor>`, genjiball-ranked
// docs/api.md), which lists a match again whenever a post would show something new: once it's
// rated, voided, a longer copy, linked to a tourney. A post is made once the match is rated, edited
// when what it shows changes, and deleted when the match is voided or stops being a tournament.
// A later recompute that moves ratings isn't in the feed, so a post keeps the numbers it was made with.

import {
  type Budget,
  type Discord,
  DiscordError,
  type Message,
  embedColor,
  lostAccess,
  noPings,
} from "./discord.ts";
import type { Env } from "./env.ts";
import { isFields } from "./parse.ts";
import { type Match, type MatchPlayer, match as parseMatch } from "./site-answers.ts";
import { type Site, SiteError, escapeMarkdown, regionInfo, signed } from "./site.ts";
import { getState, setState } from "./state.ts";
import { discordTime, setting } from "./time.ts";

/** A row of result_posts: a match's post, and what it shows. */
interface ResultPost {
  match_id: number;
  channel_id: string;
  message_id: string;
  shown: string;
}

const resultsChannel = (env: Env): string => setting(env, "RESULTS_CHANNEL_ID");
/** Matches per feed page: each may cost a site request and a Discord one. */
const feedPage = 5;

function ratingText(p: MatchPlayer): string {
  if (p.ratingAfter === undefined) return "not rated";
  const after = Math.round(p.ratingAfter);
  if (p.ratingBefore === undefined) return `new → **${after}**`;
  const before = Math.round(p.ratingBefore);
  return `${before} → **${after}** **${signed(after - before)}**`;
}

/** The post for a rated tournament match, from `/api/matches/:id`. */
export function resultsPost(site: Pick<Site, "base">, match: Match): Message {
  const info = regionInfo(match.region);
  const players = [...(match.players ?? [])].sort(
    (a, b) =>
      (a.place ?? 99) - (b.place ?? 99) ||
      (b.roundWins ?? 0) - (a.roundWins ?? 0) ||
      (b.kills ?? 0) - (a.kills ?? 0),
  );
  const lines = players.map((p) => {
    const wins = p.roundWins ?? p.wins ?? 0;
    const kills = p.kills ?? 0;
    return `\`${p.place ?? "–"}.\` **${escapeMarkdown(p.name)}** — ${wins} ${wins === 1 ? "win" : "wins"} · ${kills} ${kills === 1 ? "kill" : "kills"} · ${ratingText(p)}`;
  });
  const rounds = (match.rounds ?? []).filter((r) => r.result === "WIN").length;
  const title = match.tourney
    ? `${match.tourney.name} · ${match.tourney.lobby}`
    : "Tournament match";
  return {
    embeds: [
      {
        title: title.slice(0, 256),
        url: `${site.base}/match?id=${match.id}`,
        description: [
          `${info.label} · ${rounds} rounds · ${discordTime(Date.parse(match.playedAt ?? ""), "D")}`,
          "",
          ...lines,
        ]
          .join("\n")
          .slice(0, 4096),
        color: embedColor,
        footer: {
          text: `Tournament match: counts 3×, nobody moves more than ±200 · Match #${match.id} on ranked.genjiball.us`,
        },
      },
    ],
    allowed_mentions: noPings,
  };
}

const isRated = (m: Match): boolean => (m.players ?? []).some((p) => p.ratingAfter !== undefined);

async function removePost(env: Env, discord: Discord, post: ResultPost): Promise<void> {
  await discord.deleteMessage(post.channel_id, post.message_id).catch((e: unknown) => {
    if (!lostAccess(e)) throw e;
  });
  await env.DB.prepare("DELETE FROM result_posts WHERE match_id = ?").bind(post.match_id).run();
}

/** One match from the feed: post, edit or delete its results. */
async function handleMatch(
  env: Env,
  discord: Discord,
  site: Site,
  channelId: string,
  raw: unknown,
): Promise<void> {
  // Read here, not with the page: a match the bot can't read counts towards skipping it.
  const item = parseMatch(raw, "feed match");
  const post = await env.DB.prepare("SELECT * FROM result_posts WHERE match_id = ?")
    .bind(item.id)
    .first<ResultPost>();
  const gone = item.removed || item.void || !item.tournament;
  if (gone) {
    if (post) await removePost(env, discord, post);
    return;
  }
  if (!isRated(item)) return; // listed again once it's rated
  const match = await site.match(item.id);
  if (!match || match.void || !match.tournament) {
    if (post) await removePost(env, discord, post);
    return;
  }
  const message = resultsPost(site, match);
  const shown = JSON.stringify(message);
  if (post?.shown === shown) return;
  if (post) {
    try {
      await discord.editMessage(post.channel_id, post.message_id, message);
      await env.DB.prepare("UPDATE result_posts SET shown = ? WHERE match_id = ?")
        .bind(shown, item.id)
        .run();
    } catch (e) {
      // Someone deleted the post: leave it deleted.
      if (!lostAccess(e)) throw e;
    }
    return;
  }
  const sent = await discord.sendMessage(channelId, message).catch((e: unknown) => {
    if (!lostAccess(e)) throw e;
    console.error(`can't post results in ${channelId}`, e);
    return null;
  });
  if (!sent) return;
  await env.DB.prepare(
    "INSERT OR REPLACE INTO result_posts (match_id, channel_id, message_id, shown) VALUES (?, ?, ?, ?)",
  )
    .bind(item.id, channelId, sent.id, shown)
    .run();
}

/** Times a match may fail before it's skipped, so one bad match can't hold up the feed. */
const skipAfterTries = 3;

/**
 * An error worth retrying as it is: no answer in time (or out of budget), a rate limit, or a server
 * error, from the site or Discord. Those never count towards skipping a match: the site or Discord
 * being down for a while mustn't lose results. Anything else (Discord refusing the post, a match the
 * bot can't read) would fail the same way every time.
 */
function transient(e: unknown): boolean {
  if (!(e instanceof SiteError || e instanceof DiscordError)) return false;
  return e.status === 0 || e.status === 429 || e.status >= 500;
}

/** The match that failed last, and how often, as bot_state keeps it. */
function failureOf(saved: string | null): { id: unknown; tries: number } | null {
  const failure: unknown = JSON.parse(saved ?? "null");
  if (!isFields(failure) || typeof failure.tries !== "number") return null;
  return { id: failure.id, tries: failure.tries };
}

/** A feed match's id, read on its own so even a match the bot can't read can be counted. */
const idOf = (raw: unknown): unknown => (isFields(raw) ? raw.id : undefined);

/**
 * Follows the match feed from where it left off. The first run only takes the current cursor, so
 * old matches aren't posted. A page is only started when the budget covers all of it, so the cursor
 * never moves past a match that wasn't handled. A match that fails stops the run (the next one tries
 * the page again); after skipAfterTries failures that aren't `transient`, it's logged and skipped.
 */
export async function postResults(
  env: Env,
  discord: Discord,
  site: Site,
  budget: Budget,
): Promise<void> {
  const channelId = resultsChannel(env);
  if (!channelId) return;
  let cursor = await getState(env, "match_feed_cursor");
  if (cursor === null) {
    const start = await site.matchFeed("latest");
    if (start) await setState(env, "match_feed_cursor", start.cursor);
    return;
  }
  // The match that failed last, and how often: `{ id, tries }`.
  let failure = failureOf(await getState(env, "match_feed_failure"));
  for (let page = 0; page < 4; page++) {
    if (budget() < feedPage * 2 + 3) return;
    const data = await site.matchFeed(cursor, feedPage);
    if (!data) return;
    for (const raw of data.matches) {
      const id = idOf(raw);
      try {
        await handleMatch(env, discord, site, channelId, raw);
      } catch (e) {
        if (transient(e)) throw e;
        // `failure &&`: a match without an id isn't the one that failed when nothing has.
        const tries = (failure && failure.id === id ? failure.tries : 0) + 1;
        if (tries < skipAfterTries) {
          await setState(env, "match_feed_failure", JSON.stringify({ id, tries }));
          throw e;
        }
        console.error(`results: skipping match ${String(id)} after ${tries} tries`, e);
      }
    }
    cursor = data.cursor;
    await setState(env, "match_feed_cursor", cursor);
    // Past the match that failed (handled or skipped): its count goes.
    if (failure) {
      await env.DB.prepare("DELETE FROM bot_state WHERE key = 'match_feed_failure'").run();
      failure = null;
    }
    if (!data.hasMore) return;
  }
}
