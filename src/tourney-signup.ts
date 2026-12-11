// The tourney buttons: Register, Unregister and Player list on the sign-up post, Register's in-game
// name form, and Confirm in the DM. With SITE_TOKEN each is one list with the site's sign-ups (see
// the top of src/tournament.ts).

import { type Discord, type Form, type Message, noPings } from "./discord.ts";
import type { Env } from "./env.ts";
import type { Interaction } from "./interaction.ts";
import { type Site, escapeMarkdown, signsUp } from "./site.ts";
import {
  type Tournament,
  alreadyReply,
  displayName,
  nameForm,
  registeredReply,
  siteName,
  userOf,
  whoReply,
} from "./tourney-messages.ts";
import { getTournament, refreshPost, setSiteCount } from "./tourney-store.ts";

/** A tourney button's action and tourney id. */
export interface TourneyButton {
  action: string;
  id: number;
}

/** A button's answer: the private reply or the form to open, and the post's refresh to run after. */
export interface SignupAnswer {
  reply?: string;
  form?: Form;
  refresh?: () => Promise<void>;
}

/** What a button's answer works with. `nowMs`: when it was pressed. */
export interface SignupContext {
  site: Site;
  discord: Discord;
  interaction: Interaction;
  nowMs?: number;
}

/** An answer, with whether the post's counts changed. */
type Answer = { reply?: string; form?: Form; changed?: boolean };

/** A tournament button (`gr:<action>:<id>`), or the in-game name form (`gr:ign:<id>`), or null. */
export function parseTourneyButton(customId: string | undefined): TourneyButton | null {
  const m = /^gr:(reg|unreg|who|conf|ign):(\d+)$/.exec(customId ?? "");
  const [, action = "", id] = m ?? [];
  return m ? { action, id: Number(id) } : null;
}

/** Whether the button's answer needs the site, so it's sent once the site has answered. */
export const callsSite = (env: Env, action: string): boolean => signsUp(env) && action !== "reg";

/**
 * A post refresh to run after answering, on the row as it is by then: the cron may have cancelled,
 * started or moved the tourney meanwhile. `signups`: a site count this answer just fetched, shown
 * (and saved) instead of the row's. A failure is logged: the answer stands.
 */
const refreshLater =
  (env: Env, discord: Discord, id: number, signups?: number | null) => async (): Promise<void> => {
    try {
      const t = await getTournament(env, id);
      if (t?.phase !== "open" && t?.phase !== "confirming") return;
      await refreshPost(env, discord, { ...t, signups: signups ?? t.signups });
    } catch (e) {
      console.error("refresh post", e);
    }
  };

/** The in-game name typed in the form. */
function formName(interaction: Interaction): string {
  const field = (interaction.data.components ?? [])
    .flatMap((row) => row.components)
    .find((c) => c.custom_id === "ign");
  return siteName(field?.value);
}

/**
 * Register, Unregister and Player list on the post, and Register's in-game name form (`ign`).
 * Returns `{ reply }`, the private reply, or `{ form }`, the form to open; with `refresh` when the
 * post's counts changed. With SITE_TOKEN each is a call to the site too (see `callsSite`).
 */
export async function signup(
  env: Env,
  { site, discord, interaction, nowMs = Date.now() }: SignupContext,
  action: string,
  id: number,
): Promise<SignupAnswer> {
  const t = await getTournament(env, id);
  if (!t) return { reply: "I don't know that tournament." };
  const name = `**${escapeMarkdown(t.name)}**`;
  if (t.phase === "cancelled") return { reply: `${name} was cancelled.` };
  const open = t.phase === "open" || t.phase === "confirming";
  const userId = userOf(interaction)?.id ?? "";
  const savedCount = t.signups;
  const at = { t, name, userId, nowMs };
  let answer: Answer;
  if (action === "who") answer = await who(env, site, t, name);
  else if (!open) answer = { reply: `Sign-ups for ${name} are closed.` };
  else if (action === "reg") answer = await register(env, interaction, at);
  else if (action === "ign") answer = await siteRegister(env, site, at, formName(interaction));
  else answer = await unregister(env, site, at);
  const { changed, ...rest } = answer;
  if (!changed || !open) return rest;
  return {
    ...rest,
    refresh: refreshLater(env, discord, t.id, t.signups !== savedCount ? t.signups : undefined),
  };
}

/** The tourney a button is for, its name as shown, who pressed and when. */
interface At {
  t: Tournament;
  name: string;
  userId: string;
  nowMs: number;
}

/** Player list: the site's list when it's one list with it, else the bot's own. */
async function who(env: Env, site: Site, t: Tournament, name: string): Promise<Answer> {
  const { results } = await env.DB.prepare(
    "SELECT user_id, name, confirmed FROM entrants WHERE tournament_id = ? ORDER BY registered_at, user_id",
  )
    .bind(t.id)
    .all<{ user_id: string; name: string; confirmed: number }>();
  if (!signsUp(env)) return { reply: whoReply(t, name, results) };
  const answer = await site.signups(t.id);
  if (!answer.entries) return { reply: `I can't find ${name} on the site.` };
  const confirmed = new Set(results.filter((r) => r.confirmed).map((r) => r.user_id));
  const list = answer.entries.map((e) => ({
    name: e.name,
    confirmed: e.discordUserId !== undefined && confirmed.has(e.discordUserId),
    siteOnly: !e.discordUserId,
  }));
  return { reply: whoReply(t, name, list), changed: setSiteCount(t, answer.signups?.count) };
}

async function register(env: Env, interaction: Interaction, at: At): Promise<Answer> {
  if (!signsUp(env)) return addEntrant(env, at, displayName(interaction));
  // Not on the site's list yet (or it refused their name): the form signs them up there.
  const row = await env.DB.prepare(
    "SELECT confirmed, dm_status, on_site FROM entrants WHERE tournament_id = ? AND user_id = ?",
  )
    .bind(at.t.id, at.userId)
    .first<{ confirmed: number; dm_status: string; on_site: number }>();
  return row?.on_site === 1
    ? { reply: alreadyReply(at.t, at.name, row) }
    : { form: nameForm(at.t, interaction) };
}

/** The form's sign-up on the site, then here. */
async function siteRegister(env: Env, site: Site, at: At, ign: string): Promise<Answer> {
  const { t, name, userId } = at;
  if (!ign) return { reply: "Type your in-game name to register." };
  const answer = await site.signUp(t.id, [{ discordUserId: userId, name: ign }]);
  if (answer.status === 409) return { reply: `Sign-ups for ${name} are closed.` };
  const result = answer.results?.[0];
  if (!result) return { reply: `I can't find ${name} on the site.` };
  const changed = setSiteCount(t, answer.signups?.count);
  const typed = `**${escapeMarkdown(ign)}**`;
  switch (result.status) {
    case "removed":
      return {
        reply: `An admin took you (or ${typed}) off ${name}'s sign-ups, so you can't register again. Ask the staff.`,
        changed,
      };
    case "name_taken":
      return {
        reply: `Someone else on Discord signed up for ${name} as ${typed}. Register with your own in-game name.`,
        changed,
      };
    case "too_many":
      return { reply: `${name} can't take more sign-ups. Ask the staff.`, changed };
    case "conflict":
      return { reply: "The sign-ups changed just now. Press **Register** again.", changed };
  }
  // created, linked (they'd typed the name on the site) or exists.
  const as =
    result.signup && result.signup.name !== ign
      ? ` as **${escapeMarkdown(result.signup.name)}**`
      : "";
  const added = await addEntrant(env, at, result.signup?.name ?? ign, { onSite: true, as });
  return { ...added, changed: changed || added.changed };
}

/**
 * Registers them here (`onSite`: they're on the site's list). A row the site didn't have yet
 * (registered before SITE_TOKEN, or its name refused) is now on its list, under this name.
 */
async function addEntrant(
  env: Env,
  { t, name, userId, nowMs }: At,
  entrantName: string,
  { onSite = false, as = "" } = {},
): Promise<Answer> {
  const confirming = t.phase === "confirming" && nowMs < t.starts_at * 1000;
  const done = await env.DB.prepare(
    `INSERT INTO entrants (tournament_id, user_id, name, registered_at, confirmed, dm_status, on_site) VALUES (?, ?, ?, ?, ?, 'none', ?)
     ON CONFLICT (tournament_id, user_id) DO UPDATE SET name = excluded.name, on_site = 1, confirmed = MAX(confirmed, excluded.confirmed)
     WHERE excluded.on_site = 1 AND on_site != 1`,
  )
    .bind(t.id, userId, entrantName, nowMs, confirming ? 1 : 0, onSite ? 1 : 0)
    .run();
  if (!done.meta.changes) {
    const row = await env.DB.prepare(
      "SELECT confirmed, dm_status FROM entrants WHERE tournament_id = ? AND user_id = ?",
    )
      .bind(t.id, userId)
      .first<{ confirmed: number; dm_status: string }>();
    return { reply: alreadyReply(t, name, row ?? {}) };
  }
  // The post counts the bot's own sign-ups, or with the site's only who confirmed.
  return {
    reply: registeredReply(env, t, name, { nowMs, as }),
    changed: !signsUp(env) || confirming,
  };
}

async function unregister(env: Env, site: Site, { t, name, userId }: At): Promise<Answer> {
  let removed = false;
  let changed = false;
  if (signsUp(env)) {
    const answer = await site.unregister(t.id, userId);
    if (answer.status === 409) return { reply: `Sign-ups for ${name} are closed.` };
    removed = Boolean(answer.removed);
    changed = setSiteCount(t, answer.signups?.count);
  }
  const gone = await env.DB.prepare("DELETE FROM entrants WHERE tournament_id = ? AND user_id = ?")
    .bind(t.id, userId)
    .run();
  // Their row counted on the post: as a sign-up, or towards Confirmed.
  changed ||= gone.meta.changes > 0;
  if (!removed && !gone.meta.changes)
    return { reply: `You weren't registered for ${name}.`, changed };
  return { reply: `You're no longer registered for ${name}.`, changed };
}

/**
 * The Confirm button in the DM. Returns `{ message, refresh }`: the DM's new content (the message is
 * updated in place), and the post's refresh when its Confirmed count changed.
 */
export async function confirmButton(
  env: Env,
  discord: Discord,
  interaction: Interaction,
  id: number,
  nowMs = Date.now(),
): Promise<{ message: Message; refresh?: () => Promise<void> }> {
  const t = await getTournament(env, id);
  const name = t ? `**${escapeMarkdown(t.name)}**` : "this tournament";
  const done = (content: string, refresh?: () => Promise<void>) => ({
    message: { content, components: [], allowed_mentions: noPings },
    refresh,
  });
  if (!t) return done("I don't know that tournament.");
  if (t.phase === "cancelled") return done(`${name} was cancelled.`);
  if (t.phase !== "confirming" || nowMs >= t.starts_at * 1000)
    return done(`Too late: ${name} has started and the list is out.`);
  const userId = userOf(interaction)?.id ?? "";
  const row = await env.DB.prepare(
    "SELECT confirmed FROM entrants WHERE tournament_id = ? AND user_id = ?",
  )
    .bind(id, userId)
    .first<{ confirmed: number }>();
  if (!row)
    return done(`You're not registered for ${name} any more, so there's nothing to confirm.`);
  if (!row.confirmed)
    await env.DB.prepare(
      "UPDATE entrants SET confirmed = 1 WHERE tournament_id = ? AND user_id = ?",
    )
      .bind(id, userId)
      .run();
  return done(
    `✅ **Confirmed.** You're on the list for ${name}. Good luck!`,
    row.confirmed ? undefined : refreshLater(env, discord, t.id),
  );
}
