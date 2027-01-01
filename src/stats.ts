// /gr stats: one player's rating and stats from the site, and the name autocomplete.

import { type EmbedField, type Message, noPings } from "./discord.ts";
import {
  type OptionValue,
  type Site,
  defaultRegion,
  escapeMarkdown,
  regionInfo,
  regionOf,
  shownTier,
  tierColor,
  unknownRegion,
} from "./site.ts";

/** What /gr stats reads from the site: a stand-in in the tests. */
export type StatsSite = Pick<Site, "search" | "player" | "history" | "stats" | "playerUrl">;

/** From 3 letters: each search reads every alias on the site, and 2 letters match half the players. */
const autocompleteFrom = 3;

/** The player name autocomplete's choices: up to 25, each with its rating and tier. */
export async function autocompletePlayers(
  site: Pick<Site, "search">,
  text: OptionValue,
  regionValue?: OptionValue,
): Promise<{ name: string; value: string }[]> {
  const query = String(text ?? "").trim();
  const region = regionValue ? regionOf(regionValue) : undefined;
  if (query.length < autocompleteFrom || region === null) return [];
  const players = await site.search(query, region).catch(() => []);
  return players.slice(0, 25).map((p) => {
    const tier = shownTier(p);
    const rating =
      p.rating === undefined ? "unrated" : `${Math.round(p.rating)}${tier ? ` ${tier.label}` : ""}`;
    const alias = p.matchedAlias ? ` (was ${p.matchedAlias})` : "";
    return { name: `${p.name}${alias} · ${rating}`.slice(0, 100), value: String(p.id) };
  });
}

/** The autocomplete sends a player id; a typed name is searched. */
export async function resolvePlayer(
  site: Pick<Site, "search">,
  value: OptionValue,
  region?: string,
): Promise<number | null> {
  const text = String(value ?? "").trim();
  if (/^\d+$/.test(text)) return Number(text);
  if (text.length < 2) return null;
  const players = await site.search(text, region).catch(() => []);
  const exact = players.find((p) => p.name.toLowerCase() === text.toLowerCase());
  return (exact ?? players[0])?.id ?? null;
}

/**
 * A name inside a code span: markdown escapes don't work there, so a backtick would end the span.
 * It shows as a look-alike (ˋ) instead.
 */
const inCode = (text: string): string => text.replace(/`/g, "ˋ");

const pct = (part: number | undefined, whole: number | undefined): string =>
  whole ? `${Math.round(((part ?? 0) / whole) * 100)}%` : "—";
const num = (n: number | undefined): string =>
  n === undefined ? "—" : Math.round(n).toLocaleString("en-US");

/** /gr stats: the player's card for the region asked, else the region they're rated in. */
export async function renderStats(
  site: StatsSite,
  playerValue: OptionValue,
  regionValue?: OptionValue,
): Promise<Message> {
  const asked = regionValue ? regionOf(regionValue) : null;
  if (regionValue && !asked) return { content: unknownRegion(regionValue) };
  const id = await resolvePlayer(site, playerValue, asked ?? undefined);
  if (!id)
    return {
      content: `I couldn't find a player called **${escapeMarkdown(String(playerValue).slice(0, 50))}**.`,
    };

  let region = asked ?? defaultRegion;
  let p = await site.player(id, region);
  if (!p) return { content: "That player isn't on the site." };
  const ratedIn = p.regions?.[0];
  if (!asked && !p.rating && ratedIn !== undefined) {
    region = ratedIn;
    p = await site.player(id, region);
    // Gone between the two requests: the answer says something went wrong.
    if (!p) throw new Error(`player ${id} is gone from the site`);
  }
  const [history, s] = await Promise.all([
    site.history(id, region).catch(() => null),
    site.stats(id, region).catch(() => undefined),
  ]);

  const r = p.rating;
  const info = regionInfo(region);
  const fields: EmbedField[] = [];
  if (r) {
    const tier = shownTier(r);
    fields.push(
      {
        name: "Rating",
        value: `**${num(r.rating)}**${tier ? ` · ${tier.label}` : ""}`,
        inline: true,
      },
      { name: "Rank", value: r.rank ? `#${r.rank}` : "Unranked", inline: true },
      {
        name: "Next tier",
        value: r.nextTier
          ? `${r.nextTier.label} in ${num(r.nextTier.threshold - r.rating)}`
          : "Top tier",
        inline: true,
      },
      { name: "Rounds", value: num(r.rounds), inline: true },
      { name: "Wins", value: `${num(r.wins)} (${pct(r.wins, r.rounds)})`, inline: true },
      {
        name: "Avg place",
        value: s?.averagePosition ? s.averagePosition.toFixed(2) : "—",
        inline: true,
      },
    );
  } else {
    fields.push({ name: "Rating", value: `No rated rounds in ${info.label} yet.`, inline: false });
  }
  if (s && s.rounds) {
    // A legacy log has no deflects: they count as 0 a round.
    const per = (n: number | undefined) =>
      s.deflectRounds ? ((n ?? 0) / s.deflectRounds).toFixed(2) : "—";
    fields.push(
      {
        name: "Kills",
        value: `${num(s.kills)} (${(s.kills / s.rounds).toFixed(2)}/round)`,
        inline: true,
      },
      { name: "Deflects", value: `${num(s.deflects)} (${per(s.deflects)}/round)`, inline: true },
      { name: "Touches", value: `${num(s.touches)} (${per(s.touches)}/round)`, inline: true },
    );
  }
  if (history) {
    fields.push(
      { name: "Peak", value: history.peak ? num(history.peak.rating) : "—", inline: true },
      {
        name: "Win streak",
        value: `${history.streak ?? 0} now · best ${history.bestStreak ?? 0}`,
        inline: true,
      },
      {
        name: "Last 20 rounds",
        value: history.form?.rounds
          ? `${history.form.wins} wins · avg ${history.form.averagePosition?.toFixed(2) ?? "—"}`
          : "—",
        inline: true,
      },
    );
  }
  if ((p.regions?.length ?? 0) > 1) {
    const other = p.regions?.find((x) => x !== region);
    if (other)
      fields.push({
        name: "​",
        value: `Also ranked in ${regionInfo(other).label}: \`/gr stats player:${inCode(p.name)} region:${other}\``,
        inline: false,
      });
  }
  const aliases = (p.aliases ?? []).filter((a) => a !== p?.name).slice(0, 5);
  return {
    embeds: [
      {
        title: `${p.name} — ${info.label}`,
        url: site.playerUrl(p.id, region),
        description: aliases.length
          ? `Also known as ${aliases.map((a) => `\`${inCode(a)}\``).join(", ")}`
          : undefined,
        color: tierColor(shownTier(r)),
        fields,
        footer: {
          text: r?.inactiveSince ? "Inactive · ranked.genjiball.us" : "ranked.genjiball.us",
        },
      },
    ],
    allowed_mentions: noPings,
  };
}
