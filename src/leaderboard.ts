// The leaderboard message: the top 20, EU and NA tabs and a link to the whole leaderboard on the site
// (/gr leaderboard's page option shows the next 20s, up to page 5). Each row is the rank's icon
// (LEADERBOARD_EMOJIS), the name, the Elo, then the rank as a mention of its role (Discord colours
// it, and it pings nobody). The Elo comes before the rank so it stays next to the name. The region's
// God and Demigod (the 1v1 tourney's titles, src/ranks.ts) keep their rank's role and show their
// title's icon instead; a title without an icon shows its title's role, as before the icons.

import {
  type ActionRow,
  type Component,
  type Embed,
  type Message,
  embedColor,
  noPings,
} from "./discord.ts";
import type { LeaderboardPlayer } from "./site-answers.ts";
import {
  type OptionValue,
  type Site,
  escapeMarkdown,
  regionInfo,
  regionOf,
  regions,
  shownTier,
  unknownRegion,
} from "./site.ts";

/**
 * `roles`: the role shown for each rank and title, by label (src/ranks.ts `leaderboardRoles`).
 * A label without one is written out. `emojis`: each rank's and title's icon, by label
 * (`leaderboardEmojis`); a label without one has no icon. `live`: the live board's footer.
 */
export interface BoardOptions {
  live: boolean;
  refreshMinutes: number;
  roles: Map<string, string>;
  emojis: Map<string, string>;
}

const pageSize = 20;
const maxPages = 5;
/** The site's leaderboard page size: 50 until an answer says its own (`pageSize`), then that, in this isolate. */
let apiPageSize = 50;
/** Most site pages one board reads, whatever the site's page size. */
const maxApiPages = 4;

/** Players ranked `from`..`to`. */
async function fetchRanks(
  site: Site,
  region: string,
  from: number,
  to: number,
): Promise<LeaderboardPlayer[]> {
  let size = apiPageSize;
  let page = Math.ceil(from / size);
  const players: LeaderboardPlayer[] = [];
  for (let reads = 0; reads < maxApiPages; reads++) {
    const data = await site.leaderboardPage(region, page);
    // The site's pages aren't the size guessed: start again at the page that has `from`.
    if (!players.length && data?.pageSize && data.pageSize > 0 && data.pageSize !== size) {
      size = apiPageSize = data.pageSize;
      if (Math.ceil(from / size) !== page) {
        page = Math.ceil(from / size);
        continue;
      }
    }
    players.push(...(data?.players ?? []));
    if (!data?.hasMore || page * size >= to) break;
    page++;
  }
  return players.filter((p) => p.rank >= from && p.rank <= to);
}

/** A rank or title as its role's mention (`roles`: label → role id), or its name without one. */
const shownRank = (label: string, roles: Map<string, string>): string =>
  roles.get(label) ? `<@&${roles.get(label)}>` : label;

/** A rank's or title's custom emoji (`emojis`: label → emoji id), or "" without one. */
const iconOf = (label: string | undefined, emojis: Map<string, string>): string =>
  label && emojis.get(label) ? `<:${label}:${emojis.get(label)}>` : "";

function formatLines(
  players: LeaderboardPlayer[],
  titles: Map<number, string>,
  { roles, emojis }: Pick<BoardOptions, "roles" | "emojis">,
): string[] {
  const width = String(Math.max(...players.map((p) => p.rank))).length + 1;
  return players.map((p) => {
    const place = "`" + `${p.rank}.`.padStart(width, " ") + "`";
    const name = p.name.length > 20 ? p.name.slice(0, 19) + "…" : p.name;
    const tier = shownTier(p)?.label ?? "Unranked";
    const title = titles.get(p.id);
    const titleIcon = iconOf(title, emojis);
    // A title with an icon: the rank's role and the title's icon. Without one: the title's role.
    const rank = title && !titleIcon ? title : tier;
    const icon = titleIcon || (rank === "Unranked" ? "" : iconOf(rank, emojis));
    // The icon goes first and the Elo has no unit, so a row fits on a phone: at the end of a long
    // row the icon wrapped onto a line of its own.
    return `${place}${icon ? ` ${icon}` : ""} **${escapeMarkdown(name)}** · ${Math.round(p.rating)} — ${shownRank(rank, roles)}`;
  });
}

/** A leaderboard page of a region: the message, and the region and page it shows. */
export async function renderLeaderboard(
  site: Site,
  regionValue: OptionValue,
  pageValue: OptionValue,
  {
    live = false,
    refreshMinutes = 5,
    roles = new Map<string, string>(),
    emojis = new Map<string, string>(),
  }: Partial<BoardOptions> = {},
): Promise<{ region: string | null; page: number; message: Message }> {
  const region = regionOf(regionValue);
  if (!region) {
    return {
      region,
      page: 1,
      message: {
        content: unknownRegion(regionValue),
        embeds: [],
        components: [],
        allowed_mentions: noPings,
      },
    };
  }
  const page = Math.min(maxPages, Math.max(1, Number(pageValue) || 1));
  const from = (page - 1) * pageSize + 1;
  const to = page * pageSize;
  // No titles when the site can't say: everyone shows their rank.
  const titled = await site.titles(region).catch(() => []);
  const titles = new Map(titled.map((t) => [t.id, t.title]));
  const players = await fetchRanks(site, region, from, to);
  const info = regionInfo(region);
  const lines = players.length
    ? formatLines(players, titles, { roles, emojis })
    : [page === 1 ? "Nobody is ranked here yet." : "No players on this page yet."];
  const description = lines.join("\n");
  const embed: Embed = {
    title:
      page === 1
        ? `🏆 ${info.label} Leaderboard — Top ${to} by Elo`
        : `🏆 ${info.label} Leaderboard — #${from}–${to} by Elo`,
    url: site.leaderboardUrl(region),
    description,
    color: embedColor,
    footer: {
      text: live
        ? `Live · updates every ${refreshMinutes} min · the buttons show you your own copy · Updated`
        : `Page ${page}/${maxPages} · Updated`,
    },
    timestamp: new Date().toISOString(),
  };
  // EU and NA, and the whole leaderboard on the site: no pages to flip.
  const components: ActionRow[] = [
    {
      type: 1,
      components: [
        ...Object.values(regions).map((r) =>
          button(r.label, `lb:r:${r.id}:1`, region === r.id ? 1 : 2, region === r.id),
        ),
        { type: 2, style: 5, label: "Full leaderboard", url: site.leaderboardUrl(region) },
      ],
    },
  ];
  return { region, page, message: { embeds: [embed], components, allowed_mentions: noPings } };
}

function button(label: string, customId: string, style: number, disabled: boolean): Component {
  return { type: 2, style, label, custom_id: customId, disabled };
}

/** A leaderboard button's target, or null for another button. */
export function parseButton(customId: string | undefined): { region: string; page: number } | null {
  const m = /^lb:[rpxn]:([a-z]+):(\d+)$/.exec(customId ?? "");
  const [, region = "", page] = m ?? [];
  return m && Object.hasOwn(regions, region) ? { region, page: Number(page) } : null;
}
