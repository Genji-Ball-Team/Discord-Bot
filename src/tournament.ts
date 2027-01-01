// Tournaments. Admins make them on ranked.genjiball.us (the admin page), as before; the bot posts each
// one in TOURNEY_CHANNEL_ID and runs its sign-up in Discord:
//
// 1. `open`: the sign-up post has Register, Unregister and Player list. No pings.
// 2. `confirming` (CONFIRM_MINUTES before the start): every registered player gets a DM with a
//    Confirm button. Anyone who doesn't press it before the start isn't playing. Register stays
//    open, and registering now confirms at once.
// 3. `started` (at the start): the sign-up post is deleted and the list of confirmed players is
//    posted in its channel as @mentions that notify nobody. Later, when an admin marks it done on
//    the site, the standings are posted under the list, and a picture of the tourney's page on the
//    site with its link in TOURNEY_RESULTS_CHANNEL_ID.
//
// A tourney renamed, moved or cancelled on the site is updated here on the next sync (every
// TOURNEY_REFRESH_MINUTES). When TOURNEY_CHANNEL_ID changes, the sign-ups still open move there.
//
// One list with the site (SITE_TOKEN set): Register asks for the in-game name and signs the player
// up on the site too, Unregister takes them off it, and the post's count and Player list are
// the site's, names typed on the tourney's page included. Registrations from before SITE_TOKEN are
// sent on the sync. Without SITE_TOKEN the bot keeps its own list, as before.
//
// This file is the cron's part; the buttons are src/tourney-signup.ts, the messages
// src/tourney-messages.ts.

import { type Budget, type Discord, DiscordError, lostAccess, noPings } from "./discord.ts";
import type { Env } from "./env.ts";
import { tourneyScreenshot } from "./screenshot.ts";
import type { SignupEntry, SiteTourney } from "./site-answers.ts";
import { type Site, escapeMarkdown, regions, signsUp } from "./site.ts";
import { minutes, setting } from "./time.ts";
import {
  type Tournament,
  confirmDm,
  confirmMinutes,
  listMessages,
  resultsMessage,
  siteName,
  signupPost,
  tourneyResultsPost,
} from "./tourney-messages.ts";
import {
  cancelHere,
  counts,
  moveHere,
  refreshPost,
  setSiteCount,
  toUnix,
} from "./tourney-store.ts";

/** What a cron step works with. `now`: unix seconds. */
interface Run {
  env: Env;
  discord: Discord;
  site: Site;
  budget: Budget;
}

const signupChannel = (env: Env): string => setting(env, "TOURNEY_CHANNEL_ID");
const tourneyResultsChannel = (env: Env): string => setting(env, "TOURNEY_RESULTS_CHANNEL_ID");
/** How long after the start the bot still looks for the standings on the site. */
const resultsWindowSeconds = 3 * 24 * 3600;

/** TOURNEY_REFRESH_MINUTES: how often the site's tourneys are synced. */
export const tourneyMinutes = (env: Env): number => minutes(env.TOURNEY_REFRESH_MINUTES);

/**
 * Posts the site's new tourneys, and brings the bot's up to date with the site: a new name or start
 * time, or a cancelled (or deleted) tourney. A tourney whose start has passed is never posted.
 */
export async function syncTourneys(
  env: Env,
  discord: Discord,
  site: Site,
  budget: Budget,
  nowMs = Date.now(),
): Promise<void> {
  const channelId = signupChannel(env);
  if (!channelId) return;
  for (const region of Object.keys(regions)) {
    if (budget() < 4) return;
    // Each region apart: an error in one (the site down for EU) doesn't hold up the other.
    try {
      await syncRegion({ env, discord, site, budget }, { channelId, region, nowMs });
    } catch (e) {
      console.error(`tourney sync ${region}`, e);
    }
  }
}

/** One region's tourneys. */
async function syncRegion(
  run: Run,
  { channelId, region, nowMs }: { channelId: string; region: string; nowMs: number },
): Promise<void> {
  const { env, discord, site, budget } = run;
  const now = Math.floor(nowMs / 1000);
  const data = await site.tourneys(region);
  if (!data) return;
  const upcoming = data.upcoming;
  const onSite = new Map([...data.past, ...upcoming].map((t) => [t.id, t]));
  const { results } = await env.DB.prepare(
    "SELECT * FROM tournaments WHERE region = ? AND starts_at > ?",
  )
    .bind(region, now - 30 * 24 * 3600)
    .all<Tournament>();
  const known = new Map(results.map((r) => [r.id, r]));

  for (const st of upcoming) {
    if (known.has(st.id) || st.status !== "scheduled" || toUnix(st.startsAt) <= now) continue;
    if (budget() < 3) return;
    await postNew(env, discord, { channelId, region, st, nowMs });
  }

  for (const t of results) {
    if (t.phase !== "open" && t.phase !== "confirming") continue;
    if (budget() < 3) return;
    let st = onSite.get(t.id);
    if (!st) {
      // Not in the lists: look it up. A site error leaves it alone; only a 404 (deleted) cancels.
      const found = await site.tourney(t.id).catch(() => undefined);
      if (found === undefined) continue;
      st = found?.tourney;
    }
    if (!st || st.status === "cancelled") await cancelHere(env, discord, t);
    else {
      if (st.name !== t.name || toUnix(st.startsAt) !== t.starts_at)
        await moveHere(env, discord, t, { st, now });
      if (t.channel_id !== channelId && budget() >= 3)
        await moveChannel(env, discord, t, channelId);
      if (signsUp(env)) await followSignups(run, t, st);
    }
  }
}

/**
 * One list with the site: sends it the registrations it doesn't have yet, and updates the post's
 * count when the site's changed (names typed on the tourney's page count too).
 */
async function followSignups(
  { env, discord, site, budget }: Run,
  t: Tournament,
  st: SiteTourney,
): Promise<void> {
  const pushed = budget() >= 4 ? await pushEntrants(env, site, t) : null;
  const changed = setSiteCount(t, pushed ?? st.signups?.count);
  if (changed && budget() >= 2) await refreshPost(env, discord, t);
}

/**
 * Sends the site the registrations it doesn't have (`on_site` 0): those from before SITE_TOKEN, under
 * the server name they registered with. Returns the site's count, or null.
 */
async function pushEntrants(env: Env, site: Site, t: Tournament): Promise<number | null> {
  const { results } = await env.DB.prepare(
    "SELECT user_id, name FROM entrants WHERE tournament_id = ? AND on_site = 0 ORDER BY registered_at, user_id LIMIT 50",
  )
    .bind(t.id)
    .all<{ user_id: string; name: string }>();
  if (!results.length) return null;
  const answer = await site.signUp(
    t.id,
    results.map((r) => ({
      discordUserId: r.user_id,
      name: siteName(r.name, `Discord ${r.user_id}`),
    })),
  );
  // Closed or gone on the site: the sync and the start deal with that.
  const answered = answer.results;
  if (!answered) return null;
  const ids = (...statuses: string[]) =>
    JSON.stringify(answered.filter((r) => statuses.includes(r.status)).map((r) => r.discordUserId));
  const where = "WHERE tournament_id = ? AND user_id IN (SELECT value FROM json_each(?))";
  await env.DB.batch([
    env.DB.prepare(`UPDATE entrants SET on_site = 1 ${where}`).bind(
      t.id,
      ids("created", "linked", "exists"),
    ),
    // Another Discord user has the name: they stay registered here, off the site's list.
    env.DB.prepare(`UPDATE entrants SET on_site = 2 ${where}`).bind(
      t.id,
      ids("name_taken", "too_many"),
    ),
    // An admin removed them on the site.
    env.DB.prepare(`DELETE FROM entrants ${where}`).bind(t.id, ids("removed")),
  ]);
  return answer.signups?.count ?? null;
}

/**
 * TOURNEY_CHANNEL_ID changed: the sign-up post moves there (posted again, the old one deleted), with
 * its registrations. Its list and standings follow it.
 */
async function moveChannel(
  env: Env,
  discord: Discord,
  t: Tournament,
  channelId: string,
): Promise<void> {
  let message;
  try {
    message = await discord.sendMessage(channelId, signupPost(env, t, await counts(env, t)));
  } catch (e) {
    if (!lostAccess(e)) throw e;
    console.error(`can't move tourney ${t.id} to ${channelId}`, e);
    return;
  }
  await env.DB.prepare("UPDATE tournaments SET channel_id = ?, message_id = ? WHERE id = ?")
    .bind(channelId, message.id, t.id)
    .run();
  if (t.message_id) await discord.deleteMessage(t.channel_id, t.message_id).catch(() => null);
  Object.assign(t, { channel_id: channelId, message_id: message.id });
}

async function postNew(
  env: Env,
  discord: Discord,
  {
    channelId,
    region,
    st,
    nowMs,
  }: { channelId: string; region: string; st: SiteTourney; nowMs: number },
): Promise<void> {
  const signups = signsUp(env) ? (st.signups?.count ?? 0) : null;
  const t: Tournament = {
    id: st.id,
    region,
    name: st.name,
    starts_at: toUnix(st.startsAt),
    channel_id: channelId,
    phase: "open",
    signups,
  };
  let message;
  try {
    message = await discord.sendMessage(
      channelId,
      signupPost(env, t, { registered: signups ?? 0, confirmed: 0 }),
    );
  } catch (e) {
    if (!lostAccess(e)) throw e;
    console.error(`can't post tourney ${t.id} in ${channelId}`, e);
    return;
  }
  await env.DB.prepare(
    `INSERT OR IGNORE INTO tournaments (id, region, name, starts_at, channel_id, message_id, phase, created_by, created_at, signups)
     VALUES (?, ?, ?, ?, ?, ?, 'open', 'site', ?, ?)`,
  )
    .bind(
      t.id,
      region,
      t.name,
      t.starts_at,
      channelId,
      message.id,
      Math.floor(nowMs / 1000),
      signups,
    )
    .run();
}

/** Sends the Confirm DMs still pending, as many as this run's budget allows. D1 allows 50 queries a
 * run on the free plan, so the writes are a few statements whatever the number of DMs. */
async function sendConfirmDms(
  env: Env,
  discord: Discord,
  t: Tournament,
  budget: Budget,
): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT e.user_id, d.channel_id FROM entrants e LEFT JOIN dm_channels d ON d.user_id = e.user_id
     WHERE e.tournament_id = ? AND e.dm_status = 'pending' ORDER BY e.registered_at LIMIT 40`,
  )
    .bind(t.id)
    .all<{ user_id: string; channel_id: string | null }>();
  const sent: string[] = [];
  const failed: string[] = [];
  const opened: { user_id: string; channel_id: string }[] = [];
  try {
    for (const { user_id, channel_id } of results) {
      if (budget() < (channel_id ? 3 : 4)) break;
      try {
        let channel = channel_id;
        if (!channel) {
          channel = (await discord.openDm(user_id)).id;
          opened.push({ user_id, channel_id: channel });
        }
        await discord.sendMessage(channel, confirmDm(env, t));
        sent.push(user_id);
      } catch (e) {
        // DMs closed (or a user Discord won't DM): that player is out, as the README says.
        if (!lostAccess(e) && !(e instanceof DiscordError && e.status === 400)) throw e;
        failed.push(user_id);
      }
    }
  } finally {
    // Also when an error stops the run: whoever got their DM mustn't get it again.
    await saveDms(env, t, { sent, failed, opened });
  }
}

async function saveDms(
  env: Env,
  t: Tournament,
  {
    sent,
    failed,
    opened,
  }: { sent: string[]; failed: string[]; opened: { user_id: string; channel_id: string }[] },
): Promise<void> {
  const mark = (status: string, ids: string[]) =>
    env.DB.prepare(
      "UPDATE entrants SET dm_status = ? WHERE tournament_id = ? AND user_id IN (SELECT value FROM json_each(?))",
    ).bind(status, t.id, JSON.stringify(ids));
  const writes: D1PreparedStatement[] = [];
  if (sent.length) writes.push(mark("sent", sent));
  if (failed.length) writes.push(mark("failed", failed));
  if (opened.length) {
    writes.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO dm_channels (user_id, channel_id)
         SELECT json_extract(value, '$.user_id'), json_extract(value, '$.channel_id') FROM json_each(?)`,
      ).bind(JSON.stringify(opened)),
    );
  }
  if (writes.length) await env.DB.batch(writes);
}

/**
 * One list with the site: drops the registrations an admin removed there, so they get no DM and
 * aren't on the list. Returns the site's sign-ups, or null when it didn't answer.
 */
async function dropRemoved(env: Env, site: Site, t: Tournament): Promise<SignupEntry[] | null> {
  const answer = await site.signups(t.id).catch(() => null);
  if (!answer?.entries) return null;
  const onSite = answer.entries.map((e) => e.discordUserId).filter(Boolean);
  await env.DB.prepare(
    "DELETE FROM entrants WHERE tournament_id = ? AND on_site = 1 AND user_id NOT IN (SELECT value FROM json_each(?))",
  )
    .bind(t.id, JSON.stringify(onSite))
    .run();
  return answer.entries;
}

/** How long after the start the bot keeps trying to post a list it can't post (no access). */
const listGiveUpSeconds = 3600;

/** The list's messages still to post (`list_pending`), as `start` saved them. */
function pendingList(saved: string | null | undefined): string[] | null {
  if (!saved) return null;
  const list: unknown = JSON.parse(saved);
  return Array.isArray(list) ? list.filter((m): m is string => typeof m === "string") : null;
}

/** The list's messages, from the confirmed players (and with SITE_TOKEN, the site-only names). */
async function listToPost(env: Env, site: Site, t: Tournament): Promise<string[]> {
  const entries = signsUp(env) ? await dropRemoved(env, site, t) : null;
  const siteOnly = (entries ?? []).filter((e) => !e.discordUserId).map((e) => e.name);
  const { results } = await env.DB.prepare(
    "SELECT user_id FROM entrants WHERE tournament_id = ? AND confirmed = 1 ORDER BY registered_at, user_id",
  )
    .bind(t.id)
    .all<{ user_id: string }>();
  return listMessages(
    t,
    results.map((r) => r.user_id),
    siteOnly,
  );
}

/**
 * At the start: delete the sign-up post and post the list. Waits for the next run when this one
 * can't send all of it. What's still to post is saved after each message (`list_pending`), so a run
 * that stops halfway carries on next minute where it stopped: a list is never posted twice. A
 * channel the bot can't post in is tried again every minute for an hour, then given up.
 */
async function start(
  { env, discord, site, budget }: Run,
  t: Tournament,
  now: number,
): Promise<void> {
  let pending = pendingList(t.list_pending) ?? (await listToPost(env, site, t));
  // Two requests a message (Discord.call retries a 429 once), and the delete.
  if (budget() < pending.length * 2 + 1) return;
  let listId = t.list_message_id ?? null;
  for (let next = pending[0]; next !== undefined; next = pending[0]) {
    let message;
    try {
      message = await discord.sendMessage(t.channel_id, {
        content: next,
        allowed_mentions: noPings,
      });
    } catch (e) {
      if (!lostAccess(e)) throw e;
      if (now - t.starts_at < listGiveUpSeconds) {
        console.error(
          `can't post the list of tourney ${t.id} in ${t.channel_id}: trying again next minute`,
          e,
        );
        return;
      }
      console.error(`can't post the list of tourney ${t.id} in ${t.channel_id}: giving up`, e);
      break;
    }
    pending = pending.slice(1);
    listId ??= message.id;
    await env.DB.prepare(
      "UPDATE tournaments SET list_pending = ?, list_message_id = ? WHERE id = ?",
    )
      .bind(JSON.stringify(pending), listId, t.id)
      .run();
  }
  await env.DB.prepare(
    "UPDATE tournaments SET phase = 'started', list_message_id = ?, list_pending = NULL WHERE id = ?",
  )
    .bind(listId, t.id)
    .run();
  if (t.message_id) await discord.deleteMessage(t.channel_id, t.message_id).catch(() => null);
}

/** After the start: posts the standings under the list once the site has them. */
async function postStandings(env: Env, discord: Discord, site: Site, t: Tournament): Promise<void> {
  const data = await site.tourney(t.id).catch(() => null);
  const tourney = data?.tourney;
  const results = tourney ? resultsMessage(site, tourney) : null;
  if (!tourney || !results) return;
  const message = await discord
    .sendMessage(
      t.channel_id,
      t.list_message_id
        ? {
            ...results,
            message_reference: { message_id: t.list_message_id, fail_if_not_exists: false },
          }
        : results,
    )
    .catch((e: unknown) => {
      if (!lostAccess(e)) throw e;
      return { id: "gone" };
    });
  await env.DB.prepare("UPDATE tournaments SET results_message_id = ? WHERE id = ?")
    .bind(message.id, t.id)
    .run();
  await postResultsPicture(env, discord, site, tourney).catch((e: unknown) =>
    console.error(`results picture for tourney ${t.id}`, e),
  );
}

/**
 * Posts the finished tourney's picture in TOURNEY_RESULTS_CHANNEL_ID, made once, with the standings:
 * when the picture can't be taken, the embed goes without it. True when it went up (with or without
 * the picture), false when the bot can't post there.
 */
async function postResultsPicture(
  env: Env,
  discord: Discord,
  site: Site,
  t: SiteTourney,
): Promise<boolean> {
  const channelId = tourneyResultsChannel(env);
  if (!channelId) return false;
  const url = site.tourneyUrl(t.id);
  const image = await tourneyScreenshot(env, url).catch((e: unknown) => {
    console.error(`can't take a picture of ${url}`, e);
    return null;
  });
  const name = `tourney-${t.id}.png`;
  const send = image
    ? discord.sendFile(channelId, tourneyResultsPost(site, t, name), {
        name,
        type: "image/png",
        data: image,
      })
    : discord.sendMessage(channelId, tourneyResultsPost(site, t, null));
  return send.then(
    () => true,
    (e: unknown) => {
      if (!lostAccess(e)) throw e;
      console.error(`can't post the tourney results in ${channelId}`, e);
      return false;
    },
  );
}

/**
 * /gr results: posts a finished tourney's picture by hand, for one from before the bot posted them
 * or one an admin verified after its picture went up. The answer, for staff only.
 */
export async function postTourneyResults(
  env: Env,
  discord: Discord,
  site: Site,
  id: number,
): Promise<string> {
  const channelId = tourneyResultsChannel(env);
  if (!channelId) return "No tourney results channel is set (`TOURNEY_RESULTS_CHANNEL_ID`).";
  const t = (await site.tourney(id))?.tourney;
  if (!t) return `There's no tourney #${id} on the site.`;
  if (t.status !== "done")
    return `**${escapeMarkdown(t.name)}** isn't done yet: an admin marks it done on the site once its standings are in.`;
  const posted = await postResultsPicture(env, discord, site, t);
  if (!posted)
    return `I can't post in <#${channelId}>. Give me **View Channel**, **Send Messages**, **Embed Links** and **Attach Files** there.`;
  return `Posted **${escapeMarkdown(t.name)}** in <#${channelId}>.`;
}

/** On the cron, every minute: each due tourney's step (the DMs, the list, the standings). */
export async function runTournaments(
  env: Env,
  discord: Discord,
  site: Site,
  budget: Budget,
  nowMs = Date.now(),
): Promise<void> {
  const now = Math.floor(nowMs / 1000);
  const confirmAt = now + confirmMinutes(env) * 60;
  const { results } = await env.DB.prepare(
    "SELECT * FROM tournaments WHERE (phase = 'open' AND starts_at <= ?) OR phase = 'confirming' ORDER BY starts_at LIMIT 5",
  )
    .bind(confirmAt)
    .all<Tournament>();
  // Then, every 10 minutes and with what's left, the started ones still waiting for their standings.
  if (new Date(nowMs).getUTCMinutes() % 10 === 0) {
    const started = await env.DB.prepare(
      "SELECT * FROM tournaments WHERE phase = 'started' AND results_message_id IS NULL AND starts_at > ? ORDER BY starts_at LIMIT 5",
    )
      .bind(now - resultsWindowSeconds)
      .all<Tournament>();
    results.push(...started.results);
  }

  // 4: the most a tourney takes, its standings (the site, the post, the picture and its upload).
  for (const t of results) {
    if (budget() < 4) return;
    // One tourney's error (a post Discord refuses, a bad answer from the site) is logged and retried
    // next minute: it mustn't hold up the others' DMs and lists.
    try {
      await runTourney({ env, discord, site, budget }, t, now);
    } catch (e) {
      console.error(`tourney ${t.id}`, e);
    }
  }
}

/** One tourney's step this minute: confirming starts, the DMs, the list, or the standings. */
async function runTourney(run: Run, t: Tournament, now: number): Promise<void> {
  const { env, discord, site, budget } = run;
  if (t.phase === "open") {
    // Confirming starts: queue a DM for everyone not confirmed yet (and still on the site's list).
    if (signsUp(env)) await dropRemoved(env, site, t);
    await env.DB.batch([
      env.DB.prepare("UPDATE tournaments SET phase = 'confirming' WHERE id = ?").bind(t.id),
      env.DB.prepare(
        "UPDATE entrants SET dm_status = 'pending' WHERE tournament_id = ? AND confirmed = 0 AND dm_status = 'none'",
      ).bind(t.id),
    ]);
    t.phase = "confirming";
    await refreshPost(env, discord, t);
  }
  if (t.phase === "confirming") {
    if (now >= t.starts_at) {
      // Last look at the site before the list goes out: it may have been moved, cancelled or
      // deleted (null) since the last sync. If the site can't answer, start as planned. Not once
      // part of the list is out: it's finished as it began.
      const found = t.list_pending ? undefined : await site.tourney(t.id).catch(() => undefined);
      const st = found?.tourney;
      if (found === null || st?.status === "cancelled") await cancelHere(env, discord, t);
      else if (st && toUnix(st.startsAt) > now) await moveHere(env, discord, t, { st, now });
      else await start(run, t, now);
    } else await sendConfirmDms(env, discord, t, budget);
  } else if (t.phase === "started") {
    await postStandings(env, discord, site, t);
  }
}
