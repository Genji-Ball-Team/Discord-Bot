// Reading ranked.genjiball.us's public API. With SITE_TOKEN (the site's BOT_TOKEN), the bot also signs
// players up for tourneys there (`/api/bot/...`): the only thing it changes on the site.

import { describe, isTimeout } from "./discord.ts";
import type { Env } from "./env.ts";
import {
  type BotAnswer,
  type Duel,
  type Feed,
  type FoundPlayer,
  type History,
  type LeaderboardPage,
  type Lobby,
  type Match,
  type Player,
  type SiteTourney,
  type Stats,
  type Tier,
  type TierPlayer,
  type Tiered,
  type Title,
  type TourneyList,
  botAnswer,
  duelsAnswer,
  feedAnswer,
  historyAnswer,
  leaderboardPage,
  lobbiesAnswer,
  match,
  playerAnswer,
  searchAnswer,
  statsAnswer,
  tiersAnswer,
  titlesAnswer,
  tourneyAnswer,
  tourneyList,
} from "./site-answers.ts";
import { fields } from "./parse.ts";
import { setting } from "./time.ts";

/** A region the bot knows: its id, as the site has it, and how it shows. */
export interface RegionInfo {
  id: string;
  label: string;
  flag: string;
}

export const regions: Record<string, RegionInfo> = {
  eu: { id: "eu", label: "EU", flag: "🇪🇺" },
  na: { id: "na", label: "NA", flag: "🇺🇸" },
};

/** A command option's or a setting's value, as the bot reads regions and pages from them. */
export type OptionValue = string | number | boolean | null | undefined;

/** Whether tourney sign-ups go to the site: SITE_TOKEN is set. Without it the bot keeps its own list. */
export const signsUp = (env: Env): boolean => setting(env, "SITE_TOKEN") !== "";

/** What a missing region option or setting means: the first region, as on the site. */
export const defaultRegion = "eu";

/**
 * A region option or setting as the bot uses it: lowercased ("NA" is "na"), defaultRegion when
 * missing, and null for one the bot doesn't know. Never another region in its place.
 */
export function regionOf(value: OptionValue): string | null {
  const region = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!region) return defaultRegion;
  return Object.hasOwn(regions, region) ? region : null;
}

/** The answer to a region option the bot doesn't know. */
export const unknownRegion = (value: OptionValue): string =>
  `I don't know the region **${escapeMarkdown(String(value).slice(0, 20))}**. Pick ${Object.values(
    regions,
  )
    .map((r) => r.label)
    .join(" or ")}.`;

/** The region's label and flag. One the bot doesn't know (new on the site) shows as its code, not as EU. */
export const regionInfo = (region: string | undefined): RegionInfo =>
  (region === undefined ? undefined : regions[region]) ?? {
    id: region ?? "",
    label: (region ?? "").toUpperCase() || "?",
    flag: "🌍",
  };

/** A site request that failed. `status` 0: no answer (a timeout or no connection). */
export class SiteError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * The site's public answers, kept for a minute (the site's own cache time), so a name typed letter by
 * letter or a player asked about again costs ranked.genjiball.us's D1 one read. Kept in this isolate, and in
 * Cloudflare's cache where the Worker has one, so another isolate in the same place finds it too.
 */
const cacheSeconds = 60;
const memoryEntries = 500;
const memory = new Map<string, { data: unknown; until: number }>();

/** Empties this isolate's cache: for the tests, whose fake site changes between them. */
export const clearSiteCache = (): void => memory.clear();

/** Cloudflare's cache, where the Worker has one (not in Node, for the tests). */
const edgeCache = (): Cache | undefined =>
  (globalThis as { caches?: { default?: Cache } }).caches?.default;

async function cached(url: string): Promise<{ data: unknown } | null> {
  const hit = memory.get(url);
  if (hit && hit.until > Date.now()) return hit;
  try {
    const res = await edgeCache()?.match(url);
    if (res) return { data: await res.json() };
  } catch {
    // No cache here: ask the site.
  }
  return null;
}

async function keep(url: string, data: unknown): Promise<void> {
  const oldest = memory.keys().next();
  if (memory.size >= memoryEntries && !oldest.done) memory.delete(oldest.value);
  memory.set(url, { data, until: Date.now() + cacheSeconds * 1000 });
  try {
    const headers = {
      "Content-Type": "application/json",
      "Cache-Control": `max-age=${cacheSeconds}`,
    };
    await edgeCache()?.put(url, new Response(JSON.stringify(data), { headers }));
  } catch {
    // Only the isolate's copy, then.
  }
}

/** SITE_TIMEOUT_SECONDS: how long a site request may take before it counts as the site failing. */
export const siteTimeoutMs = (env: Env): number =>
  Math.min(30, Math.max(1, Number(env.SITE_TIMEOUT_SECONDS) || 5)) * 1000;

/** Autocomplete has to answer Discord within 3 seconds, the site's answer included. */
export const autocompleteTimeoutMs = 2000;

type Params = Record<string, string | number | null | undefined>;

/** ranked.genjiball.us's API: each answer parsed, null (or empty) for a 404. Counts its requests. */
export class Site {
  base: string;
  token: string;
  timeoutMs: number;
  calls: number;

  /** `timeoutMs`: the limit for each request, SITE_TIMEOUT_SECONDS if left out. */
  constructor(env: Env, { timeoutMs = siteTimeoutMs(env) }: { timeoutMs?: number } = {}) {
    this.base = (env.SITE_URL ?? "https://ranked.genjiball.us").replace(/\/+$/, "");
    this.token = setting(env, "SITE_TOKEN");
    this.timeoutMs = timeoutMs;
    this.calls = 0;
  }

  /** A slow site is a failing one: the callers' error paths handle it. */
  async request(url: string | URL, init: RequestInit, what: string): Promise<Response> {
    this.calls++;
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      if (isTimeout(e))
        throw new SiteError(0, `The site didn't answer ${what} within ${this.timeoutMs / 1000} s`);
      // No connection: the site didn't answer, like a timeout.
      throw new SiteError(0, `The site didn't answer ${what}: ${describe(e)}`);
    }
  }

  /**
   * A call to the bot's routes. A 404 or 409 is an answer (`{ status, error }`), not an error.
   * `status` is the HTTP status, whatever the body has under that name (the sign-ups' tourney status).
   */
  async bot(method: string, path: string, body?: unknown): Promise<BotAnswer> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const init = { method, headers, body: body === undefined ? undefined : JSON.stringify(body) };
    const res = await this.request(
      this.base + "/api/bot" + path,
      init,
      `for ${method} /api/bot${path}`,
    );
    const data: unknown = await res.json().catch(() => null);
    if (res.ok || res.status === 404 || res.status === 409) return botAnswer(res.status, data);
    throw new SiteError(
      res.status,
      `The site answered ${res.status} for ${method} /api/bot${path}`,
    );
  }

  /** The tourney's sign-ups, with their Discord users: `{ signups, entries }`. */
  signups(id: number): Promise<BotAnswer> {
    return this.bot("GET", `/tourneys/${id}/signups`);
  }

  /** Signs Discord users up: `list` is `[{ discordUserId, name }]`, at most 50. */
  signUp(id: number, list: { discordUserId: string; name: string }[]): Promise<BotAnswer> {
    return this.bot("POST", `/tourneys/${id}/signups`, { signups: list });
  }

  unregister(id: number, userId: string): Promise<BotAnswer> {
    return this.bot("DELETE", `/tourneys/${id}/signups/${userId}`);
  }

  /**
   * The JSON at `path`, null for a 404. `cache`: the answer may be up to a minute old (players and the
   * leaderboard, not tourneys or the feed).
   */
  async get(
    path: string,
    params: Params = {},
    { cache = false }: { cache?: boolean } = {},
  ): Promise<unknown> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(params))
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const key = url.toString();
    if (cache) {
      const hit = await cached(key);
      if (hit) return hit.data;
    }
    const res = await this.request(url, { headers: { Accept: "application/json" } }, `for ${path}`);
    if (res.status !== 404 && !res.ok)
      throw new SiteError(res.status, `The site answered ${res.status} for ${path}`);
    const data: unknown = res.status === 404 ? null : await res.json();
    if (cache) await keep(key, data);
    return data;
  }

  /** Upcoming tourneys (scheduled and live) and the first page of past ones. */
  async tourneys(region: string): Promise<TourneyList | null> {
    const data = await this.get("/api/tourneys", { region });
    return data === null ? null : tourneyList(data);
  }

  /** The leaderboard's API pages hold 50 players each. */
  async leaderboardPage(region: string, page: number): Promise<LeaderboardPage | null> {
    const data = await this.get("/api/leaderboard", { region, page }, { cache: true });
    return data === null ? null : leaderboardPage(data);
  }

  /** Each player's rating and tier in every region, for the rank roles: at most 200 ids. */
  async tiers(ids: number[]): Promise<TierPlayer[]> {
    const data = await this.get("/api/tiers", { players: ids.join(",") });
    return data === null ? [] : tiersAnswer(data);
  }

  /** The region's God and Demigod, with their rating and real place on the leaderboard. */
  async titles(region: string): Promise<Title[]> {
    const data = await this.get("/api/titles", { region }, { cache: true });
    return data === null ? [] : titlesAnswer(data);
  }

  /** Lowercased: "Fealthy" and "fealthy" are one search, and one cache entry. */
  async search(text: string, region: string | undefined): Promise<FoundPlayer[]> {
    const search = text.toLowerCase();
    const data = await this.get("/api/players", { search, region }, { cache: true });
    return data === null ? [] : searchAnswer(data);
  }

  async player(id: number, region: string): Promise<Player | null> {
    const data = await this.get(`/api/players/${id}`, { region }, { cache: true });
    return data === null ? null : playerAnswer(data);
  }

  async history(id: number, region: string): Promise<History | null> {
    const data = await this.get(`/api/players/${id}/history`, { region }, { cache: true });
    return data === null ? null : historyAnswer(data);
  }

  async stats(id: number, region: string): Promise<Stats | undefined> {
    const data = await this.get(`/api/players/${id}/stats`, { region }, { cache: true });
    return data === null ? undefined : statsAnswer(data);
  }

  /** `{ tourney }`, or null when the site doesn't have it (404). */
  async tourney(id: number): Promise<{ tourney?: SiteTourney } | null> {
    const data = await this.get(`/api/tourneys/${id}`);
    return data === null ? null : tourneyAnswer(data);
  }

  /** The region's ranked lobbies open now (the host tool's heartbeats). Never cached: it's the live status. */
  async lobbies(region: string): Promise<Lobby[] | null> {
    const data = await this.get("/api/lobbies", { region });
    return data === null ? null : lobbiesAnswer(data);
  }

  /** The region's newest duels (30), newest first. Never cached: a new or voided duel should show at once. */
  async duels(region: string): Promise<{ duels: Duel[]; hasMore?: boolean } | null> {
    const data = await this.get("/api/duels", { region });
    return data === null ? null : duelsAnswer(data);
  }

  /** The match feed after `after` (`"latest"`: none, only the cursor to start from). */
  async matchFeed(after: string, limit?: number): Promise<Feed | null> {
    const data = await this.get("/api/matches", { after, limit });
    return data === null ? null : feedAnswer(data);
  }

  /** A match with its players' stats, or undefined when the site doesn't have it. */
  async match(id: number): Promise<Match | undefined> {
    const data = await this.get(`/api/matches/${id}`);
    if (data === null) return undefined;
    const answer = fields(data, "match answer");
    return answer.match === null || answer.match === undefined
      ? undefined
      : match(answer.match, "match");
  }

  playerUrl(id: number, region: string): string {
    return `${this.base}/player?id=${id}&region=${region}`;
  }

  tourneyUrl(id: number): string {
    return `${this.base}/tourney?id=${id}`;
  }

  leaderboardUrl(region: string): string {
    return `${this.base}/?region=${region}`;
  }

  liveUrl(region: string): string {
    return `${this.base}/live?region=${region}`;
  }
}

/**
 * The tier to show: the site's `siteTier`, which has Rookie (on the site and here, not in game),
 * else `tier` (a site from before Rookie).
 */
export const shownTier = (rating: Tiered | null | undefined): Tier | null =>
  rating?.siteTier ?? rating?.tier ?? null;

/** A tier's colour as Discord's embed colour number. */
export function tierColor(tier: Tier | null): number {
  if (!tier?.color) return 0x5865f2;
  // A missing part counts as 0, as the bit operators read undefined.
  const [r = 0, g = 0, b = 0] = tier.color;
  return (r << 16) | (g << 8) | b;
}

/** A rating change: +12, −8 (a real minus sign), ±0. */
export function signed(n: number): string {
  if (n > 0) return `+${n}`;
  if (n < 0) return `−${-n}`;
  return "±0";
}

/** Discord markdown can't break out of a name. */
export function escapeMarkdown(text: string): string {
  return text.replace(/([\\*_~`|>#[\]()-])/g, "\\$1");
}
