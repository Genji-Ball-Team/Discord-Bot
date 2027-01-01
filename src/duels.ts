// Duels: the 1v1s staff enter on ranked.genjiball.us (genjiball-ranked docs/api.md, "Duels"), posted in
// DUELS_CHANNEL_ID as plain lines, one a duel: "⚔️ EU · **A** beat **B** 15–8 · **+11** / **−11**".
//
// Duels aren't in the match feed, so the cron reads each region's newest page (`/api/duels`, newest
// first) and posts the ones newer than the last it saw, oldest first, in one message: an admin saves
// a night's duels together, so they land together. A duel the page no longer lists while newer ones
// are still there was voided (undone): its line is taken out of its message, and the message deleted
// when it has none left.

import {
  type Budget,
  type Discord,
  type Message,
  lostAccess,
  messageMax,
  noPings,
} from "./discord.ts";
import type { Env } from "./env.ts";
import type { Duel, DuelSide } from "./site-answers.ts";
import { type Site, escapeMarkdown, regionInfo, regions, signed } from "./site.ts";
import { getState, setState } from "./state.ts";
import { setting } from "./time.ts";

/** A row of duel_posts: a posted duel's line and the message it's in. */
interface DuelPost {
  duel_id: number;
  channel_id: string;
  message_id: string;
}

/** The rating change of one side, or null for a duel that changed no rating. */
function change(side: DuelSide): number | null {
  if (side.ratingBefore === undefined) return null;
  if (side.ratingAfter === undefined) return null;
  return Math.round(side.ratingAfter) - Math.round(side.ratingBefore);
}

/** One duel's line, from `/api/duels`. */
export function duelLine(region: string, duel: Duel): string {
  const won = change(duel.winner);
  const lost = change(duel.loser);
  const rating =
    duel.rated === false || won === null || lost === null
      ? "not rated"
      : `**${signed(won)}** / **${signed(lost)}**`;
  return `⚔️ ${regionInfo(region).label} · **${escapeMarkdown(duel.winner.name)}** beat **${escapeMarkdown(duel.loser.name)}** ${duel.winnerScore}–${duel.loserScore} · ${rating}`;
}

/** Lines into as few messages as fit Discord's limit. */
function chunks(lines: string[]): string[][] {
  const out: string[][] = [];
  for (const line of lines) {
    const last = out.at(-1);
    if (last && last.join("\n").length + 1 + line.length <= messageMax) last.push(line);
    else out.push([line]);
  }
  return out;
}

const message = (lines: string[]): Message => ({
  content: lines.join("\n"),
  allowed_mentions: noPings,
});

/** Takes voided duels' lines out of their messages; a message left empty is deleted. */
async function removeVoided(env: Env, discord: Discord, voided: DuelPost[]): Promise<void> {
  // Every line of a message is in its channel.
  const messages = new Map(voided.map((p) => [p.message_id, p.channel_id]));
  for (const post of voided)
    await env.DB.prepare("DELETE FROM duel_posts WHERE duel_id = ?").bind(post.duel_id).run();
  for (const [messageId, channelId] of messages) {
    const { results: left } = await env.DB.prepare(
      "SELECT line FROM duel_posts WHERE message_id = ? ORDER BY duel_id",
    )
      .bind(messageId)
      .all<{ line: string }>();
    const done = left.length
      ? discord.editMessage(channelId, messageId, message(left.map((p) => p.line)))
      : discord.deleteMessage(channelId, messageId);
    // Someone deleted it already: nothing to do.
    await done.catch((e: unknown) => {
      if (!lostAccess(e)) throw e;
    });
  }
}

/** One region: post its new duels and take out the voided ones. */
async function regionDuels(
  env: Env,
  discord: Discord,
  site: Site,
  channelId: string,
  region: string,
): Promise<void> {
  const data = await site.duels(region);
  if (!data) return;
  const duels = data.duels;
  const key = `duel_cursor_${region}`;
  const cursor = await getState(env, key);
  const newest = duels.reduce((max, d) => Math.max(max, d.id), Number(cursor ?? 0));
  // The first run only notes where the duels are, so old ones aren't posted.
  if (cursor === null) {
    await setState(env, key, newest);
    return;
  }

  // Voided: posted, in the range this page covers, and no longer listed.
  const listed = new Set(duels.map((d) => d.id));
  const oldest = data.hasMore ? Math.min(...duels.map((d) => d.id)) : 0;
  const { results: posted } = await env.DB.prepare(
    "SELECT * FROM duel_posts WHERE region = ? AND duel_id >= ?",
  )
    .bind(region, oldest)
    .all<DuelPost>();
  const voided = posted.filter((p) => !listed.has(p.duel_id) && p.duel_id <= Number(cursor));
  if (voided.length) await removeVoided(env, discord, voided);
  // Older than the page: they can't be checked any more, so they're let go.
  if (data.hasMore)
    await env.DB.prepare("DELETE FROM duel_posts WHERE region = ? AND duel_id < ?")
      .bind(region, oldest)
      .run();

  const fresh = duels.filter((d) => d.id > Number(cursor)).sort((a, b) => a.id - b.id);
  for (const group of chunks(fresh.map((d) => duelLine(region, d)))) {
    const sent = await discord.sendMessage(channelId, message(group)).catch((e: unknown) => {
      if (!lostAccess(e)) throw e;
      console.error(`duels: can't post in ${channelId}`);
      return null;
    });
    if (!sent) break;
    const ids = fresh.splice(0, group.length).map((d) => d.id);
    await env.DB.batch(
      ids.map((id, i) =>
        env.DB.prepare(
          "INSERT OR REPLACE INTO duel_posts (duel_id, region, channel_id, message_id, line) VALUES (?, ?, ?, ?, ?)",
        ).bind(id, region, channelId, sent.id, group[i]),
      ),
    );
    const last = ids.at(-1);
    if (last !== undefined) await setState(env, key, last);
  }
  // Nothing was left to post (or none could be): move on past what was listed.
  if (!fresh.length) await setState(env, key, newest);
}

/** On the cron: each region's new duels, while the run's request budget lasts. */
export async function postDuels(
  env: Env,
  discord: Discord,
  site: Site,
  budget: Budget,
): Promise<void> {
  const channelId = setting(env, "DUELS_CHANNEL_ID");
  if (!channelId) return;
  for (const region of Object.keys(regions)) {
    // A site read, a few posts and edits.
    if (budget() < 6) return;
    await regionDuels(env, discord, site, channelId, region);
  }
}
