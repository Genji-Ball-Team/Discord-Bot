// What the tourneys look like in Discord: the sign-up post, the Confirm DM, the final list, the
// standings, the finished tourney's post, the in-game name form and the sign-up buttons' answers. No D1
// or Discord calls here (src/tournament.ts and src/tourney-signup.ts make them).

import {
  type ActionRow,
  type Component,
  type Embed,
  type EmbedField,
  type Form,
  type Message,
  embedColor,
  messageMax,
  noPings,
} from "./discord.ts";
import type { Env } from "./env.ts";
import type { Interaction } from "./interaction.ts";
import type { SiteTourney, TourneyLobby } from "./site-answers.ts";
import { Site, escapeMarkdown, regionInfo } from "./site.ts";
import { discordTime, minutes } from "./time.ts";

/**
 * A row of tournaments: a site tourney the bot posted. `phase`: open → confirming → started, or
 * cancelled. `signups`: the site's sign-up count the post shows (with SITE_TOKEN).
 */
export interface Tournament {
  id: number;
  region: string;
  name: string;
  starts_at: number;
  channel_id: string;
  message_id?: string | null;
  phase: string;
  list_message_id?: string | null;
  list_pending?: string | null;
  signups: number | null;
}

/** What the sign-up post counts. */
export interface Counts {
  registered: number;
  confirmed: number;
}

/** CONFIRM_MINUTES: how long before the start the Confirm DMs go out. */
export const confirmMinutes = (env: Env): number => minutes(env.CONFIRM_MINUTES);

/** Who pressed: the member in a server, the user in a DM. */
export const userOf = (interaction: Interaction): Interaction["user"] =>
  interaction.member?.user ?? interaction.user;

/** Their server name, for the bot's own list and the form's first guess. */
export const displayName = (interaction: Interaction): string => {
  const user = userOf(interaction);
  return (interaction.member?.nick || user?.global_name || user?.username || "player").slice(0, 64);
};

/** A name as the site takes it: no control characters, at most 64 characters. */
export const siteName = (name: string | undefined, fallback = ""): string =>
  [
    ...(name ?? "")
      // oxlint-disable-next-line eslint/no-control-regex -- control characters are what it removes.
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim(),
  ]
    .slice(0, 64)
    .join("")
    .trim() || fallback;

/**
 * The sign-up post, compact: one line, then when, where and how many in three boxes. The title opens
 * the tourney's page on the site.
 */
export function signupPost(env: Env, t: Tournament, counts: Counts): Message {
  const start = t.starts_at * 1000;
  const info = regionInfo(t.region);
  const confirming = t.phase === "confirming";
  const cancelled = t.phase === "cancelled";
  let description = `Register below. You'll get a DM to confirm ${confirmMinutes(env)} minutes before the start.`;
  if (cancelled) description = "❌ **This tournament was cancelled.**";
  else if (confirming)
    description =
      "Confirming now: press **Confirm** in your DM to play. Just arrived? **Register** confirms you at once.";

  const fields: EmbedField[] = [
    {
      name: "🕘 Starts",
      value: `${discordTime(start, "f")}\n${discordTime(start, "R")}`,
      inline: true,
    },
    { name: "🌍 Region", value: `${info.flag} ${info.label}`, inline: true },
  ];
  if (confirming)
    fields.push({
      name: "✅ Confirmed",
      value: `**${counts.confirmed}** of ${counts.registered}`,
      inline: true,
    });
  else if (!cancelled)
    fields.push({ name: "👥 Signed up", value: `**${counts.registered}**`, inline: true });

  const buttons: Component[] = [
    { type: 2, style: 3, label: "Register", emoji: { name: "✅" }, custom_id: `gr:reg:${t.id}` },
    { type: 2, style: 4, label: "Unregister", custom_id: `gr:unreg:${t.id}` },
    {
      type: 2,
      style: 2,
      label: "Player list",
      emoji: { name: "👥" },
      custom_id: `gr:who:${t.id}`,
    },
  ];
  const name = t.name.slice(0, 200);
  return {
    content: "",
    embeds: [
      {
        title: cancelled
          ? `~~🏆 ${name}~~ · Cancelled`
          : confirming
            ? `🏆 ${name} · confirming now`
            : `🏆 ${name}`,
        url: new Site(env).tourneyUrl(t.id),
        description,
        color: cancelled ? 0x808080 : embedColor,
        fields,
        footer: {
          text: cancelled
            ? `Tournament #${t.id}`
            : confirming
              ? "Only confirmed players go on the list"
              : `Times are in your own time zone · Tournament #${t.id}`,
        },
      },
    ],
    components: cancelled ? [] : [{ type: 1, components: buttons }],
    allowed_mentions: noPings,
  };
}

/** The DM with the Confirm button, CONFIRM_MINUTES before the start. */
export function confirmDm(env: Env, t: Tournament): Message {
  const info = regionInfo(t.region);
  return {
    content:
      `⏰ **Tournament starting in ${confirmMinutes(env)} minutes**\n` +
      `**${escapeMarkdown(t.name)}** (${info.flag} ${info.label}) starts at ${discordTime(t.starts_at * 1000, "t")}. ` +
      "Press **Confirm** to play. If you don't confirm, you aren't playing.",
    components: [
      {
        type: 1,
        components: [{ type: 2, style: 3, label: "Confirm", custom_id: `gr:conf:${t.id}` }],
      },
    ],
    allowed_mentions: noPings,
  };
}

/**
 * The final list, split into messages under Discord's 2,000 characters. `siteOnly`: names signed up
 * on the site's page with no Discord user, who couldn't confirm: listed apart for the hosts.
 */
export function listMessages(
  t: Pick<Tournament, "name">,
  userIds: string[],
  siteOnly: string[] = [],
): string[] {
  const head = `📋 **${escapeMarkdown(t.name)}** · **${userIds.length} confirmed ${userIds.length === 1 ? "player" : "players"}**`;
  const tail = "Hosts: split the lobbies from this list.";
  if (!userIds.length && !siteOnly.length)
    return [`${head}\nNobody confirmed, so this tournament has no players.`];
  const lines = userIds.map((id, i) => `${i + 1}. <@${id}>`);
  if (siteOnly.length)
    lines.push(
      "",
      "Also signed up on the site, not on Discord (they couldn't confirm):",
      ...siteOnly.map((n) => `- ${escapeMarkdown(n)}`),
    );
  const messages: string[] = [];
  let current = head;
  lines.forEach((line) => {
    if (current.length + line.length + 1 > messageMax) {
      messages.push(current);
      current = line;
    } else current += "\n" + line;
  });
  if (current.length + tail.length + 2 > messageMax) {
    messages.push(current);
    current = tail;
  } else current += "\n\n" + tail;
  messages.push(current);
  return messages;
}

const medals = ["🥇", "🥈", "🥉"];

/** Discord's limits for an embed: all its text together, a field's value, its fields. */
const embedMax = 6000;
const fieldMax = 1024;
const fieldsMax = 25;

/** A lobby's standings as one embed field, under Discord's 1,024 characters for its value. */
function standingsField(l: TourneyLobby, i: number): EmbedField {
  const lines = (l.standings ?? []).map((s) => {
    const place = medals[s.place - 1] ?? `\`${s.place}.\``;
    return `${place} **${escapeMarkdown(s.name)}** — ${s.wins} ${s.wins === 1 ? "win" : "wins"} · ${s.kills} ${s.kills === 1 ? "kill" : "kills"}`;
  });
  let value = "";
  for (const [n, line] of lines.entries()) {
    // Room kept for the "…and N more" line.
    if (value.length + line.length + 1 > fieldMax - 20) {
      value += `\n…and ${lines.length - n} more`;
      break;
    }
    value += (value ? "\n" : "") + line;
  }
  // Discord refuses an empty name or value.
  const label = (l.label ?? "").trim() || `Lobby ${i + 1}`;
  return {
    name: `${label}${l.verified ? " · ✅ verified" : ""}`.slice(0, 256),
    value: value.trim() || "—",
  };
}

/**
 * The standings once an admin marks the tourney done on the site, or null. Posted once, never
 * edited: lobbies past Discord's limits for an embed (6,000 characters, 25 fields) are left out,
 * with a line saying how many, and the title opens the site's page with all of them.
 */
export function resultsMessage(
  site: Pick<Site, "tourneyUrl">,
  t: Pick<SiteTourney, "id" | "name" | "status" | "lobbies">,
): Message | null {
  if (t.status !== "done") return null;
  const lobbies = (t.lobbies ?? []).filter((l) => !l.void && l.standings?.length);
  if (!lobbies.length) return null;
  const title = `🏁 ${t.name.slice(0, 200)}: standings`;
  const footer =
    "Most rounds won first, ties broken by kills. ✅: checked by an admin against the final screenshot.";
  // Room kept for the description saying what was left out.
  let room = embedMax - title.length - footer.length - 100;
  const fields: EmbedField[] = [];
  for (const [i, l] of lobbies.entries()) {
    const field = standingsField(l, i);
    if (fields.length === fieldsMax || field.name.length + field.value.length > room) break;
    room -= field.name.length + field.value.length;
    fields.push(field);
  }
  const left = lobbies.length - fields.length;
  return {
    embeds: [
      {
        title,
        url: site.tourneyUrl(t.id),
        description: left
          ? `…and ${left} more ${left === 1 ? "lobby" : "lobbies"}: open the tourney on ranked.genjiball.us for all the standings.`
          : undefined,
        color: embedColor,
        fields,
        footer: { text: footer },
      },
    ],
    allowed_mentions: noPings,
  };
}

/**
 * The finished tourney in TOURNEY_RESULTS_CHANNEL_ID: an embed with its name, its link and a picture
 * of its page on the site (`picture`: the attached file's name), as staff used to post by hand.
 */
export function tourneyResultsPost(
  site: Pick<Site, "tourneyUrl">,
  t: Pick<SiteTourney, "id" | "name">,
  picture: string | null,
): Message {
  const url = site.tourneyUrl(t.id);
  const embed: Embed = { title: t.name.slice(0, 256), url, description: url, color: embedColor };
  if (picture) embed.image = { url: `attachment://${picture}` };
  return { embeds: [embed], allowed_mentions: noPings };
}

/** Register's form, when the sign-ups are one list with the site: the in-game name, as typed on the site. */
export function nameForm(t: Tournament, interaction: Interaction): Form {
  const rows: ActionRow[] = [
    {
      type: 1,
      components: [
        {
          type: 4,
          custom_id: "ign",
          style: 1,
          label: "Your in-game name",
          placeholder: "As it shows in Overwatch",
          min_length: 1,
          max_length: 64,
          required: true,
          value: siteName(displayName(interaction)) || undefined,
        },
      ],
    },
  ];
  return {
    custom_id: `gr:ign:${t.id}`,
    title: `Register: ${t.name}`.slice(0, 45),
    components: rows,
  };
}

/**
 * The answer to Register for someone already registered. Someone whose Confirm DM couldn't be sent
 * (DMs closed) is out, as the README says: registering again doesn't confirm them.
 */
export function alreadyReply(
  t: Tournament,
  name: string,
  row: { confirmed?: number; dm_status?: string },
): string {
  if (t.phase === "confirming" && !row.confirmed) {
    if (row.dm_status === "failed") {
      return `You're registered for ${name}, but I couldn't DM you the **Confirm** button (your DMs from this server are closed), so you aren't on the list.`;
    }
    if (row.dm_status === "sent")
      return `You're registered for ${name}: press **Confirm** in the DM I sent you.`;
    return `You're registered for ${name}: I'm sending you a DM with a **Confirm** button. Press it to play.`;
  }
  return row.confirmed
    ? `You're already confirmed for ${name}.`
    : `You're already registered for ${name}.`;
}

/** `as`: the name they're on the site's list with, when it isn't the one they typed. */
export function registeredReply(
  env: Env,
  t: Tournament,
  name: string,
  { nowMs, as = "" }: { nowMs: number; as?: string },
): string {
  if (t.phase === "confirming" && nowMs < t.starts_at * 1000)
    return `✅ You're registered and confirmed for ${name}${as}. It starts ${discordTime(t.starts_at * 1000, "R")}.`;
  return (
    `✅ You're registered for ${name}${as} (${discordTime(t.starts_at * 1000, "F")}).\n` +
    `${confirmMinutes(env)} minutes before it starts I'll DM you a **Confirm** button: press it or you won't be on the list. ` +
    "Keep your DMs from this server open."
  );
}

/** `list`: `{ name, confirmed, siteOnly }` in sign-up order, cut under Discord's 2,000 characters. */
export function whoReply(
  t: Tournament,
  name: string,
  list: { name: string; confirmed: boolean | number; siteOnly?: boolean }[],
): string {
  if (!list.length) return `Nobody has signed up for ${name} yet.`;
  const confirming = t.phase === "confirming";
  let text = confirming
    ? `**${list.length} signed up · ${list.filter((e) => e.confirmed).length} confirmed**`
    : `**${list.length} signed up**`;
  for (const [i, e] of list.entries()) {
    const mark = e.siteOnly ? " · on the site" : confirming && e.confirmed ? " ✅" : "";
    const line = `\n${i + 1}. ${escapeMarkdown(e.name)}${mark}`;
    if (text.length + line.length > messageMax - 20) {
      text += `\n…and ${list.length - i} more`;
      break;
    }
    text += line;
  }
  return text;
}
