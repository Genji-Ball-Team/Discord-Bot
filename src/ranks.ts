// Rank roles. Staff link a member to their ranked.genjiball.us player (/gr link); the bot then gives them the
// role of their tier, the higher of their EU and NA ones (RANK_ROLES), or UNRANKED_ROLE_ID below the
// first tier or unrated. Every RANK_REFRESH_MINUTES it reads the server's members (one request, with
// the Server Members intent) and, when a match was rated since or an hour went by, every linked
// player's tiers (one site request, `/api/tiers`), and fixes whoever's role is wrong: a climb or
// drop, a role changed by hand, someone who rejoined. Only these roles are ever added or removed,
// one at a time, never the member's whole list. A climb past the member's highest rank so far
// (`peak_rank`) is posted in RANKUP_CHANNEL_ID, pinging nobody: each rank once, and never the first
// tier (Rookie), which only takes a few games.
//
// Titles (God, Demigod) are won in the 1v1 tourney and given by Staff as roles per region
// (GOD_ROLE_IDS, DEMIGOD_ROLE_IDS). The bot doesn't change them: it notes which linked players have
// one, for the leaderboards (where they show as LEADERBOARD_TITLE_ROLES). The site reads them from `GET /titles` (genjiball-ranked
// src/site/titles.ts), and `/gr leaderboard` from the site's `/api/titles`.

import {
  type Budget,
  type Discord,
  type Message,
  lostAccess,
  membersPage,
  noPings,
} from "./discord.ts";
import type { Env } from "./env.ts";
import type { TierPlayer } from "./site-answers.ts";
import { type Site, defaultRegion, escapeMarkdown, shownTier } from "./site.ts";
import { getState } from "./state.ts";
import { minutes, setting } from "./time.ts";

/** A row of links: a member linked to their site player. `rank`: "" for Unranked, null before the first check. */
interface Link {
  user_id: string;
  player_id: number;
  name: string;
  rank: string | null;
  peak_rank: string | null;
}

/** A member as /gr link and /gr unlink see them: their user id and role ids. */
export interface LinkMember {
  userId: string;
  has: string[];
}

/** How often the rank roles are checked, in minutes (RANK_REFRESH_MINUTES). */
export const rankMinutes = (env: Env): number => minutes(env.RANK_REFRESH_MINUTES);

/** `"a=1, b=2"` → [["a", "1"], ["b", "2"]]. */
const pairs = (value: string | undefined): [string, string][] =>
  (value ?? "").split(",").flatMap((part) => {
    const [key = "", id = ""] = part.split("=").map((s) => s.trim());
    return key && /^\d+$/.test(id) ? [[key, id] as [string, string]] : [];
  });

/** RANK_ROLES, lowest tier first: `[{ label, roleId }]`, the labels as the site names its tiers. */
const rankRoles = (env: Env): { label: string; roleId: string }[] =>
  pairs(env.RANK_ROLES).map(([label, roleId]) => ({ label, roleId }));
const unrankedRole = (env: Env): string => setting(env, "UNRANKED_ROLE_ID");
const rankupChannel = (env: Env): string => setting(env, "RANKUP_CHANNEL_ID");
const guildOf = (env: Env): string => setting(env, "DISCORD_GUILD_ID");

/** The title roles: `[{ title, region, roleId }]`, God before Demigod. */
const titleRoles = (env: Env): { title: string; region: string; roleId: string }[] =>
  (
    [
      ["God", env.GOD_ROLE_IDS],
      ["Demigod", env.DEMIGOD_ROLE_IDS],
    ] as const
  ).flatMap(([title, value]) =>
    pairs(value).map(([region, roleId]) => ({ title, region, roleId })),
  );

const ranksOn = (env: Env): boolean => rankRoles(env).length > 0 && guildOf(env) !== "";

/** Every role the bot gives or takes: the tiers' and Unranked. */
const managedRoles = (env: Env): string[] =>
  [...rankRoles(env).map((r) => r.roleId), unrankedRole(env)].filter(Boolean);

/** Where a tier label stands in RANK_ROLES, -1 for none (Unranked) or a tier without a role. */
const tierIndex = (env: Env, label: string | null | undefined): number =>
  rankRoles(env).findIndex((r) => r.label === label);

/** A player's rank: their highest tier in any region (`/api/tiers`), or "" for Unranked. */
export function rankOf(env: Env, player: Pick<TierPlayer, "regions">): string {
  const labels = Object.values(player.regions).map((r) => shownTier(r)?.label);
  const best = labels.reduce<string>(
    (top, label) =>
      label !== undefined && tierIndex(env, label) > tierIndex(env, top) ? label : top,
    "",
  );
  return tierIndex(env, best) >= 0 ? best : "";
}

const roleFor = (env: Env, rank: string | null): string =>
  rankRoles(env).find((r) => r.label === rank)?.roleId ?? unrankedRole(env);

/** The role changes that give a member with `has` the rank role `want` and none of the others. */
function changesFor(env: Env, has: string[], want: string): { add: string[]; remove: string[] } {
  const remove = managedRoles(env).filter((id) => id !== want && has.includes(id));
  return { add: want && !has.includes(want) ? [want] : [], remove };
}

async function applyChanges(
  env: Env,
  discord: Discord,
  userId: string,
  { add, remove }: { add: string[]; remove: string[] },
): Promise<void> {
  for (const roleId of remove) await discord.removeRole(guildOf(env), userId, roleId);
  for (const roleId of add) await discord.addRole(guildOf(env), userId, roleId);
}

const rankUpMessage = (name: string, rank: string): Message => ({
  content: `**${escapeMarkdown(name)}** has ranked up to **${rank}** 🏆`,
  allowed_mentions: noPings,
});

/** Members of the server by user id: their role ids. Null when the run's budget can't read them all. */
async function members(
  env: Env,
  discord: Discord,
  budget: Budget,
): Promise<Map<string, string[]> | null> {
  const roles = new Map<string, string[]>();
  let after = "0";
  for (;;) {
    if (budget() < 2) return null;
    const page = await discord.listMembers(guildOf(env), after);
    for (const m of page) roles.set(m.userId, m.roles);
    const last = page.at(-1);
    if (page.length < membersPage || !last) return roles;
    after = last.userId;
  }
}

/** `/api/tiers` for these players, by asked id. */
async function tiersOf(site: Site, ids: number[]): Promise<Map<number, TierPlayer>> {
  const found = new Map<number, TierPlayer>();
  for (let i = 0; i < ids.length; i += 200) {
    for (const p of await site.tiers(ids.slice(i, i + 200))) found.set(p.id, p);
  }
  return found;
}

/** A full tiers read at least this often: a ratings recompute or an admin's change isn't in the match feed. */
const tiersMaxAgeMs = 60 * 60 * 1000;

/**
 * Whether the tiers need reading from the site. Tiers only move when a match is rated or voided, and
 * then the match feed (src/results.ts) has moved on. So the site is asked when the feed has moved
 * since the last full check, when it's an hour old, or when a link has never been checked. Without
 * the feed (no RESULTS_CHANNEL_ID), every time.
 */
async function tiersStale(
  env: Env,
  links: Link[],
  cursor: string | null,
  nowMs: number,
): Promise<boolean> {
  if (links.some((l) => l.rank === null)) return true;
  if (cursor === null || cursor !== (await getState(env, "ranks_tiers_cursor"))) return true;
  return nowMs - Number((await getState(env, "ranks_tiers_at")) ?? 0) >= tiersMaxAgeMs;
}

/** A full check finished: where the feed was when its tiers were read. */
function tiersChecked(env: Env, cursor: string | null, nowMs: number): Promise<D1Result[]> {
  return env.DB.batch([
    env.DB.prepare(
      "INSERT OR REPLACE INTO bot_state (key, value) VALUES ('ranks_tiers_cursor', ?)",
    ).bind(cursor ?? ""),
    env.DB.prepare(
      "INSERT OR REPLACE INTO bot_state (key, value) VALUES ('ranks_tiers_at', ?)",
    ).bind(String(nowMs)),
  ]);
}

/**
 * The rank check. A run that runs out of budget before everyone is right says so (`ranks_pending` in
 * bot_state), and the next minute's run goes on.
 */
export async function runRanks(
  env: Env,
  discord: Discord,
  site: Site,
  budget: Budget,
  nowMs = Date.now(),
): Promise<void> {
  if (!ranksOn(env)) return;
  const { results: links } = await env.DB.prepare(
    "SELECT * FROM links ORDER BY linked_at",
  ).all<Link>();
  await setPending(env, false);
  if (!links.length) return saveTitles(env, []);
  // Read before the tiers: a feed move during the check is caught by the next one.
  const cursor = await getState(env, "match_feed_cursor");
  const fresh = await tiersStale(env, links, cursor, nowMs);
  const roles = await members(env, discord, budget);
  if (!roles || budget() < 2 + (fresh ? Math.ceil(links.length / 200) : 0)) {
    await setPending(env, true);
    return;
  }
  // Nothing rated since the last read: each link's rank is the one it was given then. The members
  // are still read, for roles changed by hand and members who came back.
  const tiers = fresh
    ? await tiersOf(
        site,
        links.map((l) => l.player_id),
      )
    : null;

  const titles: { playerId: number; region: string; title: string }[] = [];
  const updates: Pick<Link, "user_id" | "player_id" | "name" | "rank" | "peak_rank">[] = [];
  let done = true;
  for (const link of links) {
    const player: Pick<TierPlayer, "playerId" | "name" | "regions"> | undefined = tiers
      ? tiers.get(link.player_id)
      : { playerId: link.player_id, name: link.name, regions: {} };
    const has = roles.get(link.user_id);
    // Gone from the site (an admin deleted the player): left as it is until relinked.
    if (!player) continue;
    for (const t of titleRoles(env))
      if (has?.includes(t.roleId))
        titles.push({ playerId: player.playerId, region: t.region, title: t.title });
    // Not in the server now: their role is put right when they're back.
    if (!has) continue;
    const rank = tiers ? rankOf(env, player) : link.rank;
    const changes = changesFor(env, has, roleFor(env, rank));
    // Linked before peak_rank was kept: their rank then is the highest we know of.
    const peak = link.peak_rank ?? link.rank;
    const higher = tierIndex(env, rank) > tierIndex(env, peak);
    const climbed = link.rank !== null && higher && tierIndex(env, rank) > 0 && rankupChannel(env);
    const cost = 2 * (changes.add.length + changes.remove.length) + (climbed ? 2 : 0);
    if (cost && budget() < cost + 1) {
      done = false;
      break;
    }
    try {
      await applyChanges(env, discord, link.user_id, changes);
    } catch (e) {
      // Above the bot's role, or the server's owner: nothing to do but log it.
      if (!lostAccess(e)) throw e;
      console.error(`can't change the rank role of ${link.user_id}`, e);
    }
    const name = player.name ?? link.name;
    if (climbed) {
      await discord
        .sendMessage(rankupChannel(env), rankUpMessage(name, rank ?? ""))
        .catch((e: unknown) => {
          if (!lostAccess(e)) throw e;
          console.error(`can't post in ${rankupChannel(env)}`, e);
        });
    }
    const peakRank = higher ? rank : peak;
    if (
      rank !== link.rank ||
      name !== link.name ||
      player.playerId !== link.player_id ||
      peakRank !== link.peak_rank
    ) {
      updates.push({
        user_id: link.user_id,
        player_id: player.playerId,
        name,
        rank,
        peak_rank: peakRank,
      });
    }
  }
  if (updates.length) {
    await env.DB.prepare(
      `UPDATE links SET player_id = json_extract(u.value, '$.player_id'), name = json_extract(u.value, '$.name'), rank = json_extract(u.value, '$.rank'),
         peak_rank = json_extract(u.value, '$.peak_rank')
       FROM json_each(?) u WHERE links.user_id = json_extract(u.value, '$.user_id')`,
    )
      .bind(JSON.stringify(updates))
      .run();
  }
  if (!done) {
    await setPending(env, true);
    return;
  }
  if (fresh) await tiersChecked(env, cursor, nowMs);
  await saveTitles(env, titles);
}

function setPending(env: Env, pending: boolean): Promise<D1Result> {
  return pending
    ? env.DB.prepare(
        "INSERT OR REPLACE INTO bot_state (key, value) VALUES ('ranks_pending', '1')",
      ).run()
    : env.DB.prepare("DELETE FROM bot_state WHERE key = 'ranks_pending'").run();
}

/** Whether the last rank check didn't finish, so this minute's run should go on with it. */
export async function ranksPending(env: Env): Promise<boolean> {
  return Boolean(
    await env.DB.prepare("SELECT 1 FROM bot_state WHERE key = 'ranks_pending'").first(),
  );
}

async function saveTitles(
  env: Env,
  titles: { playerId: number; region: string; title: string }[],
): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM titles"),
    env.DB.prepare(
      `INSERT OR IGNORE INTO titles (player_id, region, title)
       SELECT json_extract(value, '$.playerId'), json_extract(value, '$.region'), json_extract(value, '$.title') FROM json_each(?)`,
    ).bind(JSON.stringify(titles)),
  ]);
}

/** `GET /titles`, for the site: `{ titles: [{ playerId, region, title }] }`. */
export async function listTitles(
  env: Env,
): Promise<{ titles: { playerId: number; region: string; title: string }[] }> {
  const { results } = await env.DB.prepare(
    "SELECT player_id AS playerId, region, title FROM titles ORDER BY region, title, player_id",
  ).all<{ playerId: number; region: string; title: string }>();
  return { titles: results };
}

/**
 * The role each rank and title shows as on the leaderboards, by label: the rank roles, Unranked's, and
 * LEADERBOARD_TITLE_ROLES for God and Demigod (one role each, not the per-region ones Staff give).
 */
export function leaderboardRoles(env: Env): Map<string, string> {
  return new Map<string, string>([
    ...rankRoles(env).map((r): [string, string] => [r.label, r.roleId]),
    ...(unrankedRole(env) ? [["Unranked", unrankedRole(env)] as [string, string]] : []),
    ...pairs(env.LEADERBOARD_TITLE_ROLES),
  ]);
}

/**
 * Each rank's and title's icon on the leaderboards, by label: LEADERBOARD_EMOJIS, `label=emoji id`
 * (the server's custom emojis; `\:God:` in Discord shows `<:God:id>`).
 */
export const leaderboardEmojis = (env: Env): Map<string, string> =>
  new Map(pairs(env.LEADERBOARD_EMOJIS));

const cantChangeRoles =
  "I can't change their roles. In **Server Settings → Roles**, drag my role above the rank roles and give it **Manage Roles**. " +
  "(Nobody can change the server owner's roles.)";

/**
 * /gr link: links the member to the site player and gives them their rank role at once. `has`: the
 * member's roles, from the command. A player is linked to one member, and a member to one player.
 */
export async function link(
  env: Env,
  discord: Discord,
  site: Site,
  { userId, has, playerId }: LinkMember & { playerId: number | null },
  nowMs = Date.now(),
): Promise<string> {
  if (!ranksOn(env)) return "Rank roles aren't set up: `RANK_ROLES` in wrangler.toml is empty.";
  if (!playerId)
    return "I couldn't find that player on ranked.genjiball.us. Pick them from the list as you type.";
  const [player] = await site.tiers([playerId]);
  if (!player) return "That player isn't on ranked.genjiball.us.";
  const taken = await env.DB.prepare(
    "SELECT user_id FROM links WHERE player_id = ? AND user_id != ?",
  )
    .bind(player.playerId, userId)
    .first<{ user_id: string }>();
  const name = `**${escapeMarkdown(player.name ?? `#${player.playerId}`)}**`;
  if (taken) return `${name} is already linked to <@${taken.user_id}>. \`/gr unlink\` them first.`;
  const rank = rankOf(env, player);
  try {
    await applyChanges(env, discord, userId, changesFor(env, has, roleFor(env, rank)));
  } catch (e) {
    if (!lostAccess(e)) throw e;
    return cantChangeRoles;
  }
  // Their rank now counts as reached: it's never posted as a rank-up.
  await env.DB.prepare(
    "INSERT OR REPLACE INTO links (user_id, player_id, name, rank, peak_rank, linked_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(userId, player.playerId, player.name ?? "", rank, rank, nowMs)
    .run();
  return `Linked <@${userId}> to ${name} (${site.playerUrl(player.playerId, Object.keys(player.regions)[0] ?? defaultRegion)}). Rank role: **${rank || "Unranked"}**.`;
}

/** /gr unlink: takes the link and the rank role away, back to Unranked. */
export async function unlink(
  env: Env,
  discord: Discord,
  { userId, has }: LinkMember,
): Promise<string> {
  const row = await env.DB.prepare("SELECT player_id FROM links WHERE user_id = ?")
    .bind(userId)
    .first<{ player_id: number }>();
  if (!row) return `<@${userId}> isn't linked.`;
  try {
    await applyChanges(env, discord, userId, changesFor(env, has, unrankedRole(env)));
  } catch (e) {
    if (!lostAccess(e)) throw e;
    return cantChangeRoles;
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM links WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM titles WHERE player_id = ?").bind(row.player_id),
  ]);
  return `Unlinked <@${userId}>: they're back on Unranked.`;
}
