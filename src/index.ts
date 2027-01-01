// The Worker: Discord sends every slash command and button press to /interactions, and the cron
// runs every minute: tournament DMs and lists, the site's new tourneys, tournament results, duels, the
// live leaderboards, the lobby status, the rank roles. ranked.genjiball.us reads who has a title from `GET /titles`.
//
// All commands are under /gr. Everyone can use /gr stats; the rest is for Staff (STAFF_ROLE_ID, or
// server admins).

import {
  type Budget,
  Discord,
  DiscordError,
  type Message,
  ephemeral,
  interactionType,
  lostAccess,
  noPings,
  responseType,
  verifyRequest,
} from "./discord.ts";
import { postDuels } from "./duels.ts";
import type { Env } from "./env.ts";
import {
  type CommandOption,
  type Interaction,
  type InteractionData,
  type Member,
  parseInteraction,
} from "./interaction.ts";
import { type BoardOptions, parseButton, renderLeaderboard } from "./leaderboard.ts";
import { refreshLobbyStatus } from "./lobbies.ts";
import {
  leaderboardEmojis,
  leaderboardRoles,
  link,
  listTitles,
  rankMinutes,
  ranksPending,
  runRanks,
  unlink,
} from "./ranks.ts";
import { registerCommands } from "./register.ts";
import { postResults } from "./results.ts";
import { type OptionValue, Site, autocompleteTimeoutMs, defaultRegion } from "./site.ts";
import { autocompletePlayers, renderStats, resolvePlayer } from "./stats.ts";
import { minutes, setting } from "./time.ts";
import { postTourneyResults, runTournaments, syncTourneys, tourneyMinutes } from "./tournament.ts";
import {
  type TourneyButton,
  callsSite,
  confirmButton,
  parseTourneyButton,
  signup,
} from "./tourney-signup.ts";

/** What the handlers need of the Worker's context: work to finish after the answer. */
export type Ctx = Pick<ExecutionContext, "waitUntil">;

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const privateReply = (content: string | undefined): Response =>
  json({
    type: responseType.message,
    data: { content, flags: ephemeral, allowed_mentions: noPings },
  });

/** `/gr <group> <sub> options…` → { path: ["host", "tournament"], options, focused }. */
export function optionsOf(data: InteractionData | undefined): {
  path: string[];
  options: Record<string, OptionValue>;
  focused: CommandOption | null;
} {
  const path: string[] = [];
  const options: Record<string, OptionValue> = {};
  let focused: CommandOption | null = null;
  const walk = (list: CommandOption[] = []): void => {
    for (const o of list) {
      if (o.type === 1 || o.type === 2) {
        path.push(o.name);
        walk(o.options);
      } else {
        options[o.name] = o.value;
        if (o.focused) focused = o;
      }
    }
  };
  walk(data?.options);
  return { path, options, focused };
}

const refreshMinutes = (env: Env): number => minutes(env.LEADERBOARD_REFRESH_MINUTES);
/** What every leaderboard render needs from here: the roles its ranks and titles show as. */
const boardOptions = (env: Env, extra: Partial<BoardOptions> = {}): Partial<BoardOptions> => ({
  roles: leaderboardRoles(env),
  emojis: leaderboardEmojis(env),
  ...extra,
});
/** The live leaderboard's message: the first region's (EU) page 1. */
const liveBoard = async (env: Env, site: Site): Promise<Message> =>
  (
    await renderLeaderboard(
      site,
      defaultRegion,
      1,
      boardOptions(env, { live: true, refreshMinutes: refreshMinutes(env) }),
    )
  ).message;

const administrator = 1n << 3n;

/** Staff: the STAFF_ROLE_ID role, or the Administrator permission. */
export function isStaff(env: Env, member: Member | undefined): boolean {
  if (!member) return false;
  const staffRole = setting(env, "STAFF_ROLE_ID");
  if (staffRole && member.roles.includes(staffRole)) return true;
  try {
    return (BigInt(member.permissions ?? "0") & administrator) !== 0n;
  } catch {
    // Not a number: no permissions we can read.
    return false;
  }
}

/** The text of a command's option (a channel or user id), or undefined. */
const textOption = (value: OptionValue): string | undefined =>
  value === undefined || value === null ? undefined : String(value);

async function setupLeaderboard(
  env: Env,
  discord: Discord,
  site: Site,
  interaction: Interaction,
  channelId: string,
): Promise<string> {
  const message = await liveBoard(env, site);
  const existing = await env.DB.prepare("SELECT message_id FROM boards WHERE channel_id = ?")
    .bind(channelId)
    .first<{ message_id: string }>();
  let messageId: string | null = null;
  if (existing) {
    try {
      await discord.editMessage(channelId, existing.message_id, message);
      messageId = existing.message_id;
    } catch (e) {
      // Deleted: posted again below.
      if (!(e instanceof DiscordError && e.status === 404)) throw e;
    }
  }
  if (!messageId) {
    try {
      messageId = (await discord.sendMessage(channelId, message)).id;
    } catch (e) {
      if (lostAccess(e)) {
        return `I can't post in <#${channelId}>. Give me **View Channel**, **Send Messages** and **Embed Links** there.`;
      }
      throw e;
    }
  }
  await env.DB.prepare(
    "INSERT OR REPLACE INTO boards (channel_id, guild_id, message_id) VALUES (?, ?, ?)",
  )
    .bind(channelId, interaction.guild_id, messageId)
    .run();
  return `The live leaderboard is in <#${channelId}>. It updates every ${refreshMinutes(env)} minutes. Delete the message to stop it.`;
}

async function failSoftly(discord: Discord, token: string, error: unknown): Promise<void> {
  console.error(error);
  await discord
    .editOriginal(token, {
      content: "Something went wrong talking to the site or Discord. Try again in a minute.",
      embeds: [],
      components: [],
    })
    .catch(() => null);
}

/** Runs `work` after answering Discord (it wants an answer within 3 seconds), then edits the answer. */
function deferred(
  ctx: Ctx,
  discord: Discord,
  interaction: Interaction,
  work: () => Promise<string | Message | undefined>,
  { ephemeral: isEphemeral = false } = {},
): Response {
  ctx.waitUntil(
    (async () => {
      try {
        const result = await work();
        const message = typeof result === "string" ? { content: result } : result;
        await discord.editOriginal(interaction.token, { allowed_mentions: noPings, ...message });
      } catch (e) {
        await failSoftly(discord, interaction.token, e);
      }
    })(),
  );
  return json({
    type: responseType.deferredMessage,
    data: isEphemeral ? { flags: ephemeral } : undefined,
  });
}

function handleCommand(env: Env, ctx: Ctx, interaction: Interaction): Response {
  if (interaction.data.name !== "gr")
    return privateReply("I don't know that command. All my commands start with `/gr`.");
  const discord = new Discord(env);
  const site = new Site(env);
  const { path, options } = optionsOf(interaction.data);
  const command = path.join(" ");

  if (command === "stats") {
    return deferred(ctx, discord, interaction, () =>
      renderStats(site, options.player, options.region),
    );
  }

  // Everything else is staff only, and only in the server.
  if (!interaction.guild_id) return privateReply("Use this in the server, not in DMs.");
  if (!isStaff(env, interaction.member))
    return privateReply("Only **Staff** can use this. Everyone can use `/gr stats`.");

  switch (command) {
    case "leaderboard":
      return deferred(
        ctx,
        discord,
        interaction,
        async () =>
          (await renderLeaderboard(site, options.region, options.page, boardOptions(env))).message,
      );
    case "setup leaderboard":
      return deferred(
        ctx,
        discord,
        interaction,
        () =>
          setupLeaderboard(
            env,
            discord,
            site,
            interaction,
            textOption(options.channel) ?? interaction.channel_id ?? "",
          ),
        {
          ephemeral: true,
        },
      );
    case "results":
      return deferred(
        ctx,
        discord,
        interaction,
        () => postTourneyResults(env, discord, site, Number(options.tourney)),
        { ephemeral: true },
      );
    case "link":
    case "unlink": {
      // The member as the command resolved it: their roles, without asking Discord again.
      const userId = textOption(options.user) ?? "";
      const member = { userId, has: interaction.data.resolvedRoles[userId] ?? [] };
      const work =
        command === "link"
          ? async () =>
              link(env, discord, site, {
                ...member,
                playerId: await resolvePlayer(site, options.player),
              })
          : () => unlink(env, discord, member);
      return deferred(ctx, discord, interaction, work, { ephemeral: true });
    }
    default:
      return privateReply("I don't know that command.");
  }
}

async function handleButton(env: Env, ctx: Ctx, interaction: Interaction): Promise<Response> {
  const tourney = parseTourneyButton(interaction.data.custom_id);
  if (tourney?.action === "conf") {
    const { message, refresh } = await confirmButton(
      env,
      new Discord(env),
      interaction,
      tourney.id,
    );
    if (refresh) ctx.waitUntil(refresh());
    return json({ type: responseType.updateMessage, data: message });
  }
  if (tourney) return signupReply(env, ctx, interaction, tourney);

  const target = parseButton(interaction.data.custom_id);
  if (!target) return json({ type: responseType.deferredUpdate });
  const discord = new Discord(env);
  const site = new Site(env);
  // The live board stays the same for everyone: its buttons open a private copy.
  const live = interaction.message?.id
    ? await env.DB.prepare("SELECT 1 FROM boards WHERE message_id = ?")
        .bind(interaction.message.id)
        .first()
    : null;
  ctx.waitUntil(
    (async () => {
      try {
        const { message } = await renderLeaderboard(
          site,
          target.region,
          target.page,
          boardOptions(env),
        );
        await discord.editOriginal(interaction.token, message);
      } catch (e) {
        if (live) await failSoftly(discord, interaction.token, e);
        else console.error(e);
      }
    })(),
  );
  return json(
    live
      ? { type: responseType.deferredMessage, data: { flags: ephemeral } }
      : { type: responseType.deferredUpdate },
  );
}

/** A sign-up button or form, answered privately: at once, or once the site has. */
async function signupReply(
  env: Env,
  ctx: Ctx,
  interaction: Interaction,
  tourney: TourneyButton,
): Promise<Response> {
  const discord = new Discord(env);
  const answer = () =>
    signup(env, { site: new Site(env), discord, interaction }, tourney.action, tourney.id);
  if (callsSite(env, tourney.action)) {
    const work = async () => {
      const { reply, refresh } = await answer();
      await refresh?.();
      return reply;
    };
    return deferred(ctx, discord, interaction, work, { ephemeral: true });
  }
  const { reply, form, refresh } = await answer();
  if (refresh) ctx.waitUntil(refresh());
  return form ? json({ type: responseType.modal, data: form }) : privateReply(reply);
}

/** Register's in-game name form, sent. */
async function handleForm(env: Env, ctx: Ctx, interaction: Interaction): Promise<Response> {
  const tourney = parseTourneyButton(interaction.data.custom_id);
  if (tourney?.action !== "ign") return privateReply("I don't know that form.");
  return signupReply(env, ctx, interaction, tourney);
}

async function handleAutocomplete(env: Env, interaction: Interaction): Promise<Response> {
  const { focused, options } = optionsOf(interaction.data);
  let choices: { name: string; value: string }[] = [];
  if (focused?.name === "player")
    choices = await autocompletePlayers(
      new Site(env, { timeoutMs: autocompleteTimeoutMs }),
      focused.value,
      options.region,
    );
  return json({ type: responseType.autocomplete, data: { choices } });
}

/**
 * Every live board shows the same message: drawn once a refresh (its site requests), then one edit a
 * board. A site error ends the refresh: the site isn't asked again for each board.
 */
async function refreshBoards(
  env: Env,
  discord: Discord,
  site: Site,
  budget: Budget,
): Promise<void> {
  const { results } = await env.DB.prepare("SELECT * FROM boards ORDER BY refreshed_at").all<{
    channel_id: string;
    message_id: string;
  }>();
  if (!results.length || budget() < 4) return;
  let message;
  try {
    message = await liveBoard(env, site);
  } catch (e) {
    console.error("boards: the site didn't answer", e);
    return;
  }
  for (const b of results) {
    if (budget() < 2) return;
    try {
      await discord.editMessage(b.channel_id, b.message_id, message);
      await env.DB.prepare("UPDATE boards SET refreshed_at = ? WHERE channel_id = ?")
        .bind(Date.now(), b.channel_id)
        .run();
    } catch (e) {
      if (lostAccess(e))
        await env.DB.prepare("DELETE FROM boards WHERE channel_id = ?").bind(b.channel_id).run();
      else console.error(e);
    }
  }
}

async function interactions(request: Request, env: Env, ctx: Ctx): Promise<Response> {
  const { ok, body } = await verifyRequest(request, env.DISCORD_PUBLIC_KEY);
  if (!ok) return new Response("Bad signature", { status: 401 });
  const interaction = parseInteraction(JSON.parse(body));
  switch (interaction.type) {
    case interactionType.ping:
      return json({ type: responseType.pong });
    case interactionType.command:
      return handleCommand(env, ctx, interaction);
    case interactionType.component:
      return handleButton(env, ctx, interaction);
    case interactionType.autocomplete:
      return handleAutocomplete(env, interaction);
    case interactionType.modalSubmit:
      return handleForm(env, ctx, interaction);
    default:
      return new Response("Unknown interaction", { status: 400 });
  }
}

// oxlint-disable-next-line import/no-default-export -- Workers find the handlers on the default export.
export default {
  async fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return new Response("Genji Ball bot is running. Discord talks to it at /interactions.");
    }
    // Who has a title (God, Demigod), for ranked.genjiball.us's leaderboard (src/ranks.ts). Public: the site shows it anyway.
    if (request.method === "GET" && url.pathname === "/titles") return json(await listTitles(env));
    if (request.method !== "POST" || (url.pathname !== "/interactions" && url.pathname !== "/")) {
      return new Response("Not found", { status: 404 });
    }
    return interactions(request, env, ctx);
  },

  async scheduled(event: { scheduledTime?: number }, env: Env): Promise<void> {
    // The free plan allows 50 outgoing requests a run: keep a few spare.
    const discord = new Discord(env, 45);
    const site = new Site(env);
    const budget = () => discord.left - site.calls;
    const now = event.scheduledTime ?? Date.now();
    const minute = new Date(now).getUTCMinutes();
    // DMs and lists first: they can't wait. Then new or changed tourneys from the site.
    await runTournaments(env, discord, site, budget, now).catch((e: unknown) =>
      console.error("tournaments", e),
    );
    if (minute % tourneyMinutes(env) === 0) {
      await syncTourneys(env, discord, site, budget, now).catch((e: unknown) =>
        console.error("tourney sync", e),
      );
    }
    // Tournament results: the site rates matches every 10 minutes, so every 5 is soon enough.
    if (minute % 5 === 2) {
      await postResults(env, discord, site, budget).catch((e: unknown) =>
        console.error("results", e),
      );
      // Duels are rated as staff save them: posted on the same beat, before the rank-ups they cause.
      await postDuels(env, discord, site, budget).catch((e: unknown) => console.error("duels", e));
    }
    if (minute % refreshMinutes(env) === 0) {
      await refreshBoards(env, discord, site, budget).catch((e: unknown) =>
        console.error("boards", e),
      );
    }
    // The lobby status: every minute, as often as the host tool's heartbeats.
    await refreshLobbyStatus(env, discord, site, budget).catch((e: unknown) =>
      console.error("lobby status", e),
    );
    // Rank roles, out of step with the rest, or the next minute when the last check ran out of budget.
    if (minute % rankMinutes(env) === 4 % rankMinutes(env) || (await ranksPending(env))) {
      await runRanks(env, discord, site, budget, now).catch((e: unknown) =>
        console.error("ranks", e),
      );
    }
    // The slash commands, after a deploy that changed them.
    await registerCommands(env, discord, budget).catch((e: unknown) =>
      console.error("commands", e),
    );
  },
} satisfies ExportedHandler<Env>;
