// The answers of ranked.genjiball.us's API the bot reads (genjiball-ranked docs/api.md, "Site", "Discord bot
// sign-ups", "Titles and tiers", "Duels"), with their parsers: only the fields the bot uses.

import {
  type Fields,
  fields,
  idText,
  isFields,
  num,
  optBool,
  optFields,
  optList,
  optNum,
  optText,
  text,
} from "./parse.ts";

/** A tier: `color` is RGB, 0–255. */
export interface Tier {
  label: string;
  color?: number[];
}

/** Anything with a tier: `siteTier` has Rookie, `tier` (the game's) doesn't. */
export interface Tiered {
  tier?: Tier;
  siteTier?: Tier;
}

function tier(value: unknown, what: string): Tier | undefined {
  const t = optFields(value, what);
  if (!t) return undefined;
  return { label: text(t.label, `${what}.label`), color: optList(t.color, `${what}.color`, num) };
}

const tiered = (t: Fields, what: string): Tiered => ({
  tier: tier(t.tier, `${what}.tier`),
  siteTier: tier(t.siteTier, `${what}.siteTier`),
});

export interface LeaderboardPlayer extends Tiered {
  rank: number;
  id: number;
  name: string;
  rating: number;
}

export interface LeaderboardPage {
  players: LeaderboardPlayer[];
  pageSize?: number;
  hasMore?: boolean;
}

function leaderboardPlayer(value: unknown, what: string): LeaderboardPlayer {
  const p = fields(value, what);
  return {
    rank: num(p.rank, `${what}.rank`),
    id: num(p.id, `${what}.id`),
    name: text(p.name, `${what}.name`),
    rating: num(p.rating, `${what}.rating`),
    ...tiered(p, what),
  };
}

export function leaderboardPage(value: unknown): LeaderboardPage {
  const page = fields(value, "leaderboard");
  return {
    players: optList(page.players, "leaderboard.players", leaderboardPlayer) ?? [],
    pageSize: optNum(page.pageSize, "leaderboard.pageSize"),
    hasMore: optBool(page.hasMore, "leaderboard.hasMore"),
  };
}

/** The region's God and Demigod, by player id. */
export interface Title {
  id: number;
  title: string;
}

export function titlesAnswer(value: unknown): Title[] {
  return (
    optList(fields(value, "titles").titles, "titles", (t, what) => {
      const title = fields(t, what);
      return { id: num(title.id, `${what}.id`), title: text(title.title, `${what}.title`) };
    }) ?? []
  );
}

/** A player's tiers in every region (`/api/tiers`): `id` as asked, `playerId` after merges. */
export interface TierPlayer {
  id: number;
  playerId: number;
  name?: string;
  regions: Record<string, Tiered>;
}

function tierPlayer(value: unknown, what: string): TierPlayer {
  const p = fields(value, what);
  const regions: Record<string, Tiered> = {};
  for (const [region, rating] of Object.entries(optFields(p.regions, `${what}.regions`) ?? {})) {
    regions[region] = tiered(fields(rating, `${what}.regions.${region}`), `${what}.${region}`);
  }
  return {
    id: num(p.id, `${what}.id`),
    playerId: num(p.playerId, `${what}.playerId`),
    name: optText(p.name, `${what}.name`),
    regions,
  };
}

export const tiersAnswer = (value: unknown): TierPlayer[] =>
  optList(fields(value, "tiers").players, "tiers.players", tierPlayer) ?? [];

/** A player found by name. `rating` is missing for one unrated in the region. */
export interface FoundPlayer extends Tiered {
  id: number;
  name: string;
  rating?: number;
  matchedAlias?: string;
}

export const searchAnswer = (value: unknown): FoundPlayer[] =>
  optList(fields(value, "search").players, "search.players", (p, what) => {
    const player = fields(p, what);
    return {
      id: num(player.id, `${what}.id`),
      name: text(player.name, `${what}.name`),
      rating: optNum(player.rating, `${what}.rating`),
      matchedAlias: optText(player.matchedAlias, `${what}.matchedAlias`),
      ...tiered(player, what),
    };
  }) ?? [];

/** A player's rating in one region, as `/api/players/:id` has it. */
export interface PlayerRating extends Tiered {
  rating: number;
  rank?: number;
  rounds?: number;
  wins?: number;
  nextTier?: { label: string; threshold: number };
  inactiveSince?: string;
}

export interface Player {
  id: number;
  name: string;
  aliases?: string[];
  regions?: string[];
  rating?: PlayerRating;
}

function playerRating(value: unknown, what: string): PlayerRating | undefined {
  const r = optFields(value, what);
  if (!r) return undefined;
  const next = optFields(r.nextTier, `${what}.nextTier`);
  return {
    rating: num(r.rating, `${what}.rating`),
    rank: optNum(r.rank, `${what}.rank`),
    rounds: optNum(r.rounds, `${what}.rounds`),
    wins: optNum(r.wins, `${what}.wins`),
    nextTier: next && {
      label: text(next.label, `${what}.nextTier.label`),
      threshold: num(next.threshold, `${what}.nextTier.threshold`),
    },
    inactiveSince: optText(r.inactiveSince, `${what}.inactiveSince`),
    ...tiered(r, what),
  };
}

export function playerAnswer(value: unknown): Player {
  const p = fields(fields(value, "player answer").player, "player");
  return {
    id: num(p.id, "player.id"),
    name: text(p.name, "player.name"),
    aliases: optList(p.aliases, "player.aliases", text),
    regions: optList(p.regions, "player.regions", text),
    rating: playerRating(p.rating, "player.rating"),
  };
}

export interface History {
  peak?: { rating: number };
  streak?: number;
  bestStreak?: number;
  form?: { rounds?: number; wins?: number; averagePosition?: number };
}

export function historyAnswer(value: unknown): History {
  const h = fields(value, "history");
  const peak = optFields(h.peak, "history.peak");
  const form = optFields(h.form, "history.form");
  return {
    peak: peak && { rating: num(peak.rating, "history.peak.rating") },
    streak: optNum(h.streak, "history.streak"),
    bestStreak: optNum(h.bestStreak, "history.bestStreak"),
    form: form && {
      rounds: optNum(form.rounds, "history.form.rounds"),
      wins: optNum(form.wins, "history.form.wins"),
      averagePosition: optNum(form.averagePosition, "history.form.averagePosition"),
    },
  };
}

/** A player's round stats in one region. */
export interface Stats {
  rounds: number;
  kills: number;
  /** Missing for legacy logs, which have no deflects. */
  deflects?: number;
  touches?: number;
  deflectRounds?: number;
  averagePosition?: number;
}

export function statsAnswer(value: unknown): Stats | undefined {
  const s = optFields(fields(value, "stats answer").stats, "stats");
  if (!s) return undefined;
  return {
    rounds: num(s.rounds, "stats.rounds"),
    kills: num(s.kills, "stats.kills"),
    deflects: optNum(s.deflects, "stats.deflects"),
    touches: optNum(s.touches, "stats.touches"),
    deflectRounds: optNum(s.deflectRounds, "stats.deflectRounds"),
    averagePosition: optNum(s.averagePosition, "stats.averagePosition"),
  };
}

/** One lane of a finished tourney: its standings. */
export interface TourneyLobby {
  label?: string;
  verified?: boolean;
  void?: boolean;
  standings?: Standing[];
}

export interface Standing {
  place: number;
  name: string;
  wins: number;
  kills: number;
}

/** A tourney on the site. `signups.count`: the names signed up and not removed. */
export interface SiteTourney {
  id: number;
  name: string;
  startsAt: string;
  status: string;
  signups?: { count?: number };
  lobbies?: TourneyLobby[];
}

function standing(value: unknown, what: string): Standing {
  const s = fields(value, what);
  return {
    place: num(s.place, `${what}.place`),
    name: text(s.name, `${what}.name`),
    wins: num(s.wins, `${what}.wins`),
    kills: num(s.kills, `${what}.kills`),
  };
}

function tourneyLobby(value: unknown, what: string): TourneyLobby {
  const l = fields(value, what);
  return {
    label: optText(l.label, `${what}.label`),
    verified: optBool(l.verified, `${what}.verified`),
    void: optBool(l.void, `${what}.void`),
    standings: optList(l.standings, `${what}.standings`, standing),
  };
}

/** The sign-ups' count, where an answer has it. */
const signupCount = (value: unknown, what: string): { count?: number } | undefined => {
  const s = optFields(value, what);
  return s && { count: optNum(s.count, `${what}.count`) };
};

export function siteTourney(value: unknown, what: string): SiteTourney {
  const t = fields(value, what);
  return {
    id: num(t.id, `${what}.id`),
    name: text(t.name, `${what}.name`),
    startsAt: text(t.startsAt, `${what}.startsAt`),
    status: text(t.status, `${what}.status`),
    signups: signupCount(t.signups, `${what}.signups`),
    lobbies: optList(t.lobbies, `${what}.lobbies`, tourneyLobby),
  };
}

export interface TourneyList {
  upcoming: SiteTourney[];
  past: SiteTourney[];
}

export function tourneyList(value: unknown): TourneyList {
  const data = fields(value, "tourneys");
  return {
    upcoming: optList(data.upcoming, "tourneys.upcoming", siteTourney) ?? [],
    past: optList(data.past, "tourneys.past", siteTourney) ?? [],
  };
}

/** `/api/tourneys/:id`: `tourney` missing in an answer without one. */
export const tourneyAnswer = (value: unknown): { tourney?: SiteTourney } => {
  const t = fields(value, "tourney answer").tourney;
  return { tourney: t === null || t === undefined ? undefined : siteTourney(t, "tourney") };
};

/** A sign-up on the site: `discordUserId` missing for a name typed on the tourney's page. */
export interface SignupEntry {
  name: string;
  discordUserId?: string;
}

/** What the site did with one Discord user's sign-up (`created`, `linked`, `exists`, ...). */
export interface SignupResult {
  discordUserId: string;
  status: string;
  signup?: { name: string };
}

/**
 * An answer of the bot's routes. `status` is the HTTP status (200, 201, 404 or 409), whatever the
 * body has under that name.
 */
export interface BotAnswer {
  status: number;
  signups?: { count?: number };
  entries?: SignupEntry[];
  results?: SignupResult[];
  removed?: boolean;
}

function signupResult(value: unknown, what: string): SignupResult {
  const r = fields(value, what);
  const signup = optFields(r.signup, `${what}.signup`);
  return {
    discordUserId: text(r.discordUserId, `${what}.discordUserId`),
    status: text(r.status, `${what}.status`),
    signup: signup && { name: text(signup.name, `${what}.signup.name`) },
  };
}

/** `body` is null when the answer had no JSON (a 404 from something else). */
export function botAnswer(status: number, body: unknown): BotAnswer {
  const data = isFields(body) ? body : {};
  return {
    status,
    signups: signupCount(data.signups, "signups"),
    entries: optList(data.entries, "entries", (e, what) => {
      const entry = fields(e, what);
      return {
        name: text(entry.name, `${what}.name`),
        discordUserId: optText(entry.discordUserId, `${what}.discordUserId`),
      };
    }),
    results: optList(data.results, "results", signupResult),
    removed: optBool(data.removed, "removed"),
  };
}

/** A ranked lobby open now. `names` is missing from a host tool too old to send them. */
export interface Lobby {
  players: number;
  names?: string[];
}

export const lobbiesAnswer = (value: unknown): Lobby[] =>
  optList(fields(value, "lobbies").lobbies, "lobbies", (l, what) => {
    const lobby = fields(l, what);
    return {
      players: num(lobby.players, `${what}.players`),
      names: optList(lobby.names, `${what}.names`, text),
    };
  }) ?? [];

/** One side of a duel. The ratings are missing for a duel that wasn't rated. */
export interface DuelSide {
  name: string;
  ratingBefore?: number;
  ratingAfter?: number;
}

export interface Duel {
  id: number;
  winner: DuelSide;
  loser: DuelSide;
  winnerScore: number;
  loserScore: number;
  rated?: boolean;
}

function duelSide(value: unknown, what: string): DuelSide {
  const s = fields(value, what);
  return {
    name: text(s.name, `${what}.name`),
    ratingBefore: optNum(s.ratingBefore, `${what}.ratingBefore`),
    ratingAfter: optNum(s.ratingAfter, `${what}.ratingAfter`),
  };
}

export function duelsAnswer(value: unknown): { duels: Duel[]; hasMore?: boolean } {
  const data = fields(value, "duels answer");
  return {
    duels:
      optList(data.duels, "duels", (d, what) => {
        const duel = fields(d, what);
        return {
          id: num(duel.id, `${what}.id`),
          winner: duelSide(duel.winner, `${what}.winner`),
          loser: duelSide(duel.loser, `${what}.loser`),
          winnerScore: num(duel.winnerScore, `${what}.winnerScore`),
          loserScore: num(duel.loserScore, `${what}.loserScore`),
          rated: optBool(duel.rated, `${what}.rated`),
        };
      }) ?? [],
    hasMore: optBool(data.hasMore, "duels.hasMore"),
  };
}

/** A player in a match: the feed's copy has only the ratings, `/api/matches/:id` the stats too. */
export interface MatchPlayer {
  name: string;
  place?: number;
  roundWins?: number;
  wins?: number;
  kills?: number;
  ratingBefore?: number;
  ratingAfter?: number;
}

/** A match from the feed or `/api/matches/:id`. A removed one is only `{ id, removed }`. */
export interface Match {
  id: number;
  removed?: boolean;
  void?: boolean;
  tournament?: boolean;
  region?: string;
  playedAt?: string;
  tourney?: { name: string; lobby: string };
  players?: MatchPlayer[];
  rounds?: { result?: string }[];
}

function matchPlayer(value: unknown, what: string): MatchPlayer {
  const p = fields(value, what);
  return {
    name: text(p.name, `${what}.name`),
    place: optNum(p.place, `${what}.place`),
    roundWins: optNum(p.roundWins, `${what}.roundWins`),
    wins: optNum(p.wins, `${what}.wins`),
    kills: optNum(p.kills, `${what}.kills`),
    ratingBefore: optNum(p.ratingBefore, `${what}.ratingBefore`),
    ratingAfter: optNum(p.ratingAfter, `${what}.ratingAfter`),
  };
}

export function match(value: unknown, what: string): Match {
  const m = fields(value, what);
  const tourney = optFields(m.tourney, `${what}.tourney`);
  return {
    id: num(m.id, `${what}.id`),
    removed: optBool(m.removed, `${what}.removed`),
    void: optBool(m.void, `${what}.void`),
    tournament: optBool(m.tournament, `${what}.tournament`),
    region: optText(m.region, `${what}.region`),
    playedAt: optText(m.playedAt, `${what}.playedAt`),
    tourney: tourney && {
      name: text(tourney.name, `${what}.tourney.name`),
      lobby: text(tourney.lobby, `${what}.tourney.lobby`),
    },
    players: optList(m.players, `${what}.players`, matchPlayer),
    // `GET /api/matches/:id` lists the rounds; the feed (`GET /api/matches`) sends their count, which
    // the bot doesn't use.
    rounds:
      typeof m.rounds === "number"
        ? undefined
        : optList(m.rounds, `${what}.rounds`, (r, at) => ({
            result: optText(fields(r, at).result, `${at}.result`),
          })),
  };
}

/**
 * A page of the match feed. `cursor`: where the next page starts. Its matches are read one by one
 * (`match`), so one the bot can't read doesn't stop the feed.
 */
export interface Feed {
  cursor: string;
  hasMore?: boolean;
  matches: unknown[];
}

export function feedAnswer(value: unknown): Feed {
  const data = fields(value, "feed");
  return {
    cursor: idText(data.cursor, "feed.cursor"),
    hasMore: optBool(data.hasMore, "feed.hasMore"),
    matches: optList(data.matches, "feed.matches", (m) => m) ?? [],
  };
}
