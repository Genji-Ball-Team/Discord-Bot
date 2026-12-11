// A posted tourney's row and its sign-up post, shared by the cron (src/tournament.ts) and the
// sign-up buttons (src/tourney-signup.ts): reading it, its counts, and bringing the post up to date
// with the site (renamed, moved or cancelled).

import { type Discord, lostAccess } from "./discord.ts";
import type { Env } from "./env.ts";
import type { SiteTourney } from "./site-answers.ts";
import { signsUp } from "./site.ts";
import { type Counts, type Tournament, confirmMinutes, signupPost } from "./tourney-messages.ts";

/** A tourney's row, or null. */
export const getTournament = (env: Env, id: number): Promise<Tournament | null> =>
  env.DB.prepare("SELECT * FROM tournaments WHERE id = ?").bind(id).first<Tournament>();

/** The site's ISO time as unix seconds, as `starts_at` keeps it. */
export const toUnix = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

/** What the post counts: the site's sign-ups when they're one list, else the bot's own. */
export async function counts(env: Env, t: Tournament): Promise<Counts> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS registered, COALESCE(SUM(confirmed), 0) AS confirmed FROM entrants WHERE tournament_id = ?",
  )
    .bind(t.id)
    .first<Counts>();
  const site = signsUp(env) ? t.signups : null;
  return { registered: site ?? row?.registered ?? 0, confirmed: row?.confirmed ?? 0 };
}

/**
 * The site's sign-up count for the post, when it changed. `refreshPost` saves it once the post
 * shows it, so an edit that failed or was skipped is retried on the next sync.
 */
export function setSiteCount(t: Tournament, count: number | null | undefined): boolean {
  if (typeof count !== "number" || count === t.signups) return false;
  t.signups = count;
  return true;
}

/** Re-renders the sign-up post. */
export async function refreshPost(env: Env, discord: Discord, t: Tournament): Promise<void> {
  if (t.message_id) {
    await discord
      .editMessage(t.channel_id, t.message_id, signupPost(env, t, await counts(env, t)))
      .catch((e: unknown) => {
        if (!lostAccess(e)) throw e;
      });
  }
  if (signsUp(env))
    await env.DB.prepare("UPDATE tournaments SET signups = ? WHERE id = ?")
      .bind(t.signups, t.id)
      .run();
}

/** Cancelled (or deleted) on the site: the post is crossed out. */
export async function cancelHere(env: Env, discord: Discord, t: Tournament): Promise<void> {
  await env.DB.prepare("UPDATE tournaments SET phase = 'cancelled' WHERE id = ?").bind(t.id).run();
  t.phase = "cancelled";
  await refreshPost(env, discord, t);
}

/** A new name or start time from the site. */
export async function moveHere(
  env: Env,
  discord: Discord,
  t: Tournament,
  { st, now }: { st: SiteTourney; now: number },
): Promise<void> {
  const startsAt = toUnix(st.startsAt);
  // Moved later, out of the confirm minutes: back to sign-ups, and the DMs go out again then.
  const reopen = t.phase === "confirming" && startsAt - now > confirmMinutes(env) * 60;
  const writes = [
    env.DB.prepare("UPDATE tournaments SET name = ?, starts_at = ?, phase = ? WHERE id = ?").bind(
      st.name,
      startsAt,
      reopen ? "open" : t.phase,
      t.id,
    ),
  ];
  if (reopen)
    writes.push(
      env.DB.prepare(
        "UPDATE entrants SET dm_status = 'none' WHERE tournament_id = ? AND confirmed = 0",
      ).bind(t.id),
    );
  await env.DB.batch(writes);
  Object.assign(t, { name: st.name, starts_at: startsAt, phase: reopen ? "open" : t.phase });
  await refreshPost(env, discord, t);
}
