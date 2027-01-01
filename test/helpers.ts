// Test helpers: an in-memory D1 (node:sqlite), and a fake Discord and site behind fetch.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Message } from "../src/discord.ts";
import type { Env } from "../src/env.ts";
import { clearSiteCache } from "../src/site.ts";

/** D1 as the bot uses it, on node:sqlite. `raw`: the database itself, for a test's own rows. */
export type FakeD1 = D1Database & { raw: DatabaseSync };

/** The Worker's env in a test: the fake D1, settings as each test sets them. */
export type TestEnv = Env & { DB: FakeD1 };

/** `f`'s answer as a promise, an error in it a rejection: like an async API. */
export const later = <T>(f: () => T): Promise<T> => new Promise((resolve) => resolve(f()));

export function fakeD1(): FakeD1 {
  const db = new DatabaseSync(":memory:");
  // The schema is the migrations, in order, like `wrangler d1 migrations apply`.
  const dir = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(new URL(file, dir), "utf8"));
  }
  // The bot binds text, numbers and null, which is what node:sqlite takes.
  const stmt = (sql: string, args: SQLInputValue[] = []) => ({
    bind: (...a: unknown[]) => stmt(sql, a as SQLInputValue[]),
    first: () => later(() => db.prepare(sql).get(...args) ?? null),
    all: () => later(() => ({ results: db.prepare(sql).all(...args) })),
    // D1 answers a write with its row count under `meta`.
    run: () => later(() => ({ meta: db.prepare(sql).run(...args) })),
  });
  const d1 = {
    prepare: (sql: string) => stmt(sql),
    batch: (list: D1PreparedStatement[]) => Promise.all(list.map((s) => s.run())),
    raw: db,
  };
  // Only the part of D1 the bot uses: prepare, bind, first, all, run and batch.
  return d1 as unknown as FakeD1;
}

export const testEnv: Env = {
  DB: fakeD1(),
  DISCORD_APPLICATION_ID: "app1",
  DISCORD_TOKEN: "bot-token",
  STAFF_ROLE_ID: "staff-role",
  SITE_URL: "https://ranked.genjiball.us",
  TOURNEY_CHANNEL_ID: "signups",
  CONFIRM_MINUTES: "5",
  RESULTS_CHANNEL_ID: "results",
  TOURNEY_RESULTS_CHANNEL_ID: "tourney-results",
};

/** An embed field the bot sent. */
export interface SentField {
  name: string;
  value: string;
  inline?: boolean;
}

/** An embed the bot sent. */
export interface SentEmbed {
  title: string;
  url: string;
  description: string;
  color: number;
  fields: SentField[];
  footer: { text: string };
  image?: { url: string };
  timestamp?: string;
}

/** A row, button or text box the bot sent. */
export interface SentComponent {
  type: number;
  style: number;
  label: string;
  custom_id: string;
  url?: string;
  value?: string;
  components: SentComponent[];
}

/**
 * A body the bot sent to Discord or the site, or an interaction's answer data, as the tests read it:
 * a message, a form, a DM channel request or a sign-up.
 */
export interface Sent {
  content: string;
  embeds: SentEmbed[];
  components: SentComponent[];
  allowed_mentions: { parse: string[] };
  flags?: number;
  custom_id: string;
  recipient_id: string;
  signups: { discordUserId: string; name: string }[];
}

/** A request the bot made to the fake Discord or site. */
export interface Call {
  site?: boolean;
  method: string;
  path: string;
  body: Sent;
  auth?: string;
  query?: string;
  files?: { name: string; type: string; size: number }[];
}

export interface FakePlayer {
  rank: number;
  id: number;
  name: string;
  rating: number;
  rounds: number;
  wins: number;
  tier: { label: string; color: number[]; threshold: number };
}

/** 75+ fake players per region, best first. */
export function fakeLeaderboard(region: string, total = 80): FakePlayer[] {
  return Array.from({ length: total }, (_, i) => ({
    rank: i + 1,
    id: (region === "na" ? 1000 : 0) + i + 1,
    name:
      i === 0 ? (region === "eu" ? "Fealthy" : "NaKing") : i === 1 ? "Ipseity" : `Player${i + 1}`,
    rating: 2000 - i * 10,
    rounds: 100,
    wins: 30,
    tier: { label: "Grandmaster", color: [255, 140, 0], threshold: 1900 },
  }));
}

/** A tourney on the fake site, as `/api/tourneys/:id` answers it. */
export interface FakeTourney {
  id: number;
  name: string;
  region: string;
  startsAt: string;
  status: string;
  lobbies: unknown[];
}

/** A sign-up on the fake site. */
export interface FakeSignup {
  name: string;
  discordUserId: string | null;
  signedUpAt: string;
  removed?: boolean;
}

/** A tourney's sign-ups on the fake site, first come first (made empty when it has none yet). */
export function signupsOf(siteSignups: Map<number, FakeSignup[]>, id: number): FakeSignup[] {
  const list = siteSignups.get(id) ?? [];
  siteSignups.set(id, list);
  return list;
}

/** A server member on the fake Discord. */
export interface FakeMember {
  user: { id: string };
  roles: string[];
}

/** The fake site's match feed: `entries` in change order, `details` the full matches by id. */
export interface FakeFeed {
  entries: { seq: number; match: unknown }[];
  details: Map<number, unknown>;
}

export interface FakeWorld {
  closedDms?: Set<string>;
  discordDown?: (call: { method: string; path: string }) => number | boolean;
  boardTotal?: number;
  boardPageSize?: number;
  siteTourneys?: Map<number, FakeTourney>;
  siteSignups?: Map<number, FakeSignup[]>;
  siteDown?: boolean | ((url: URL) => boolean);
  feed?: FakeFeed;
  members?: FakeMember[];
  tiers?: Map<number, object>;
  titles?: Record<string, unknown[]>;
  lobbies?: Record<string, unknown[]>;
  duels?: Record<string, { id: number }[]>;
}

const reply = (data: unknown, status = 200): Response =>
  new Response(data === null ? null : JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** The text a request was sent with: a header's value. */
const header = (init: RequestInit, name: string): string | undefined =>
  (init.headers as Record<string, string> | undefined)?.[name];

/**
 * Installs a fake fetch. Discord and site calls are recorded in `calls`; `closedDms` users answer
 * 403 to a DM; Discord answers 500 to the calls `discordDown({ method, path })` picks (429 when it
 * returns 429, 404 when it returns 404);
 * `siteTourneys` is the site's tourneys by id, `siteSignups` their sign-ups by id. `members` are the
 * server's members (`{ user: { id }, roles }`), changed by the role calls; `tiers` the site's
 * `/api/tiers` answer by player id, `titles` its `/api/titles` list by region, `lobbies` its
 * `/api/lobbies` list by region (changed by the test between runs), `duels` its duels by region (any
 * order: listed newest first, 30 a page).
 */
export function installFetch({
  closedDms = new Set(),
  discordDown = () => false,
  boardTotal = 80,
  boardPageSize = 50,
  siteTourneys = new Map(),
  siteSignups = new Map(),
  siteDown = false,
  feed = { entries: [], details: new Map() },
  members = [],
  tiers = new Map(),
  titles = {},
  lobbies = {},
  duels = {},
}: FakeWorld = {}): Call[] {
  const calls: Call[] = [];
  let nextId = 5000;
  // `siteDown`: the whole site, or the requests a function picks (by URL).
  const isDown = (url: URL) => (typeof siteDown === "function" ? siteDown(url) : siteDown);
  // A new fake site: nothing from the last test's is cached.
  clearSiteCache();
  globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) =>
    later(() => answer(input, init));
  /** The fake Discord's or site's answer to one request. */
  function answer(input: RequestInfo | URL, init: RequestInit): Response {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init.method ?? "GET";
    // A file upload (multipart): the message is its payload_json, the files are noted under `files`.
    const form = init.body instanceof FormData ? init.body : null;
    const text = form ? form.get("payload_json") : init.body;
    // What the bot sent: the assertions check it.
    const body = (typeof text === "string" ? JSON.parse(text) : undefined) as Sent;
    const files = form
      ? [...form.entries()]
          .filter(([k]) => k.startsWith("files["))
          .flatMap(([, f]) =>
            f instanceof File ? [{ name: f.name, type: f.type, size: f.size }] : [],
          )
      : undefined;

    if (url.hostname === "ranked.genjiball.us") {
      calls.push({
        site: true,
        method,
        path: url.pathname + url.search,
        body,
        auth: header(init, "Authorization"),
      });
      const asked = url.searchParams.get("region");
      // The bot's sign-ups (genjiball-ranked src/tourney/bot-signups.ts), on `siteSignups`.
      const bot = /^\/api\/bot\/tourneys\/(\d+)\/signups(?:\/(\d+|[a-z]\w*))?$/.exec(url.pathname);
      if (bot) {
        if (header(init, "Authorization") !== "Bearer site-token")
          return reply({ error: "unauthorized" }, 401);
        if (isDown(url)) return reply({ error: "internal" }, 500);
        const tourney = siteTourneys.get(Number(bot[1]));
        if (!tourney) return reply({ error: "not_found" }, 404);
        const list = signupsOf(siteSignups, tourney.id);
        const state = () => {
          const count = list.filter((s) => !s.removed).length;
          return {
            capacity: 10,
            signups: { open: tourney.status === "scheduled", count, full: count >= 10 },
          };
        };
        if (method === "GET")
          return reply({
            status: tourney.status,
            ...state(),
            entries: list.filter((s) => !s.removed),
          });
        if (tourney.status !== "scheduled") return reply({ error: "closed" }, 409);
        if (method === "DELETE") {
          const i = list.findIndex((s) => s.discordUserId === bot[2] && !s.removed);
          const [gone] = i >= 0 ? list.splice(i, 1) : [];
          return reply({ removed: Boolean(gone), name: gone?.name ?? null, ...state() });
        }
        const results = body.signups.map(({ discordUserId, name }) => {
          const own = list.find((s) => s.discordUserId === discordUserId);
          const named = list.find((s) => s.name.toLowerCase() === name.toLowerCase());
          let status = "created";
          if (own) status = own.removed ? "removed" : "exists";
          else if (named?.removed) status = "removed";
          else if (named) status = named.discordUserId ? "name_taken" : "linked";
          if (status === "linked" && named) named.discordUserId = discordUserId;
          if (status === "created")
            list.push({ name, discordUserId, signedUpAt: "2026-10-06T10:00:00Z" });
          const row = list.find((s) => s.discordUserId === discordUserId && !s.removed);
          return {
            discordUserId,
            status,
            signup: row ? { name: row.name, signedUpAt: row.signedUpAt } : null,
          };
        });
        return reply({ results, ...state() }, 201);
      }
      // The match feed: `feed.entries` are { seq, match } in change order; `feed.details` the full matches.
      if (url.pathname === "/api/matches") {
        const after = url.searchParams.get("after");
        const last = feed.entries.at(-1)?.seq ?? 0;
        if (after === "latest") return reply({ cursor: String(last), hasMore: false, matches: [] });
        const limit = Number(url.searchParams.get("limit") ?? 20);
        const next = feed.entries.filter((e) => e.seq > Number(after));
        const page = next.slice(0, limit);
        return reply({
          cursor: String(page.at(-1)?.seq ?? after),
          hasMore: next.length > limit,
          matches: page.map((e) => e.match),
        });
      }
      const detail = /^\/api\/matches\/(\d+)$/.exec(url.pathname);
      if (detail) {
        if (isDown(url)) return reply({ error: "internal" }, 500);
        const match = feed.details.get(Number(detail[1]));
        return match ? reply({ match }) : reply({ error: "not_found" }, 404);
      }
      if (url.pathname === "/api/tourneys") {
        if (isDown(url)) return reply({ error: "internal" }, 500);
        const mine = [...siteTourneys.values()]
          .filter((t) => t.region === (asked ?? "eu"))
          .map((t) => ({
            ...t,
            signups: {
              open: t.status === "scheduled",
              count: signupsOf(siteSignups, t.id).filter((s) => !s.removed).length,
            },
          }));
        const upcoming = mine
          .filter((t) => t.status === "scheduled" || t.status === "live")
          .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
        const past = mine.filter((t) => t.status === "done" || t.status === "cancelled");
        return reply({ region: asked, page: 1, upcoming, past });
      }
      if (url.pathname === "/api/tiers") {
        const ids = (url.searchParams.get("players") ?? "").split(",").map(Number);
        return reply({
          players: ids.filter((id) => tiers.has(id)).map((id) => ({ id, ...tiers.get(id) })),
        });
      }
      if (url.pathname === "/api/lobbies") {
        if (isDown(url)) return reply({ error: "internal" }, 500);
        return reply({ region: asked, lobbies: lobbies[asked ?? ""] ?? [] });
      }
      if (url.pathname === "/api/duels") {
        if (isDown(url)) return reply({ error: "internal" }, 500);
        const list = [...(duels[asked ?? ""] ?? [])].sort((a, b) => b.id - a.id);
        return reply({ region: asked, hasMore: list.length > 30, duels: list.slice(0, 30) });
      }
      if (url.pathname === "/api/titles")
        return reply({ region: asked, titles: titles[asked ?? ""] ?? [] });
      const pub = /^\/api\/tourneys\/(\d+)$/.exec(url.pathname);
      if (pub) {
        if (isDown(url)) return reply({ error: "internal" }, 500);
        const tourney = siteTourneys.get(Number(pub[1]));
        return tourney ? reply({ tourney }) : reply({ error: "not_found" }, 404);
      }
      const region = asked ?? "eu";
      if (url.pathname === "/api/leaderboard") {
        if (isDown(url)) return reply({ error: "internal" }, 500);
        const page = Number(url.searchParams.get("page") ?? 1);
        const all = fakeLeaderboard(region, boardTotal);
        const players = all.slice((page - 1) * boardPageSize, page * boardPageSize);
        return reply({
          region,
          page,
          pageSize: boardPageSize,
          hasMore: all.length > page * boardPageSize,
          players,
        });
      }
      if (url.pathname === "/api/players") {
        const q = (url.searchParams.get("search") ?? "").toLowerCase();
        const players = fakeLeaderboard("eu")
          .filter((p) => p.name.toLowerCase().includes(q))
          .map((p) => ({
            id: p.id,
            name: p.name,
            rating: p.rating,
            tier: p.tier,
            matchedAlias: null,
          }));
        return reply({ region, players });
      }
      let m = /^\/api\/players\/(\d+)$/.exec(url.pathname);
      if (m) {
        const id = Number(m[1]);
        if (id === 999) return reply({ error: "not_found" }, 404);
        return reply({
          region,
          player: {
            id,
            name: id === 1 ? "Fealthy" : `Player${id}`,
            aliases: id === 1 ? ["Fealthy", "OldName"] : [],
            regions: ["eu", "na"],
            rating: {
              rank: id,
              id,
              name: "Fealthy",
              rating: 2000,
              rounds: 120,
              wins: 48,
              tier: { label: "Grandmaster", color: [255, 140, 0], threshold: 1900 },
              inactiveSince: null,
              nextTier: { label: "Ascendant", threshold: 2200 },
            },
          },
          matches: [],
        });
      }
      m = /^\/api\/players\/(\d+)\/history$/.exec(url.pathname);
      if (m)
        return reply({
          region,
          peak: { rating: 2087 },
          streak: 3,
          bestStreak: 9,
          form: { rounds: 20, wins: 8, averagePosition: 2.1 },
        });
      m = /^\/api\/players\/(\d+)\/stats$/.exec(url.pathname);
      if (m)
        return reply({
          region,
          stats: {
            rounds: 120,
            kills: 300,
            deflects: 500,
            touches: 610,
            deflectRounds: 100,
            averagePosition: 2.4,
          },
        });
      return reply({ error: "not_found" }, 404);
    }

    if (url.hostname === "discord.com") {
      const path = url.pathname.replace("/api/v10", "");
      calls.push({ method, path, body, query: url.search, ...(files && { files }) });
      const down = discordDown({ method, path });
      if (down === 429)
        return reply({ message: "You are being rate limited.", retry_after: 0 }, 429);
      if (down === 404) return reply({ message: "Unknown Message", code: 10008 }, 404);
      if (down) return reply({ message: "Internal Server Error" }, 500);
      if (method === "PATCH" && /^\/webhooks\/app1\/[^/]+\/messages\/@original$/.test(path)) {
        return reply({ id: "board-msg", channel_id: "chan1", ...body });
      }
      const post = /^\/channels\/([^/]+)\/messages$/.exec(path);
      if (method === "POST" && post) {
        const channel = post[1];
        if (channel.startsWith("dm-")) {
          const user = channel.slice(3);
          if (closedDms.has(user))
            return reply({ message: "Cannot send messages to this user", code: 50007 }, 403);
        }
        return reply({ id: String(nextId++), channel_id: channel, ...body });
      }
      if (method === "PATCH" && /^\/channels\/[^/]+\/messages\/[^/]+$/.test(path))
        return reply({ id: "x", ...body });
      if (method === "DELETE" && /^\/channels\/[^/]+\/messages\/[^/]+$/.test(path))
        return reply(null, 204);
      if (method === "PUT" && /^\/applications\/app1\/guilds\/[^/]+\/commands$/.test(path))
        return reply(body);
      if (method === "GET" && /^\/guilds\/[^/]+\/members$/.test(path)) {
        const after = url.searchParams.get("after") ?? "0";
        return reply(members.filter((x) => BigInt(x.user.id) > BigInt(after)).slice(0, 1000));
      }
      const role = /^\/guilds\/[^/]+\/members\/([^/]+)\/roles\/([^/]+)$/.exec(path);
      if (role) {
        const member = members.find((x) => x.user.id === role[1]);
        if (!member) return reply({ message: "Unknown Member" }, 404);
        member.roles = member.roles.filter((r) => r !== role[2]);
        if (method === "PUT") member.roles.push(role[2]);
        return reply(null, 204);
      }
      if (method === "POST" && path === "/users/@me/channels") {
        return reply({ id: `dm-${body.recipient_id}` });
      }
      return reply({ message: "Unknown route " + method + " " + path }, 404);
    }
    throw new Error(`Unexpected fetch ${url.href}`);
  }
  return calls;
}

/** A server member with the staff role. */
export const staff = { user: { id: "fealthy-id" }, roles: ["staff-role"], permissions: "0" };

/** A ctx whose waitUntil promises the test can await. */
export function fakeCtx(): {
  waitUntil: (p: Promise<unknown>) => void;
  done: () => Promise<unknown>;
} {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil: (p) => {
      pending.push(p);
    },
    done: () => Promise.all(pending),
  };
}

/** A picture the bot asked Cloudflare's browser for: the options the tests check. */
export interface Shot {
  action: string;
  url?: string;
  selector?: string;
  addStyleTag: { content: string }[];
}

/** The value in `map` under `key` (fails when there's none). */
export function on<K, V>(map: Map<K, V>, key: K): V {
  const value = map.get(key);
  assert.ok(value !== undefined, `nothing under ${String(key)}`);
  return value;
}

/**
 * Cloudflare's browser (the BROWSER binding): its screenshot quick action answers a PNG, or a 500
 * while `down`. Each call's options are kept in `shots`.
 */
export function fakeBrowser({ down = false } = {}): {
  shots: Shot[];
  quickAction(action: string, options: BrowserRunScreenshotOptions): Promise<Response>;
} {
  const shots: Shot[] = [];
  return {
    shots,
    quickAction: (action, options) => {
      shots.push({
        action,
        url: "url" in options ? options.url : undefined,
        selector: options.selector,
        addStyleTag: (options.addStyleTag ?? []).map((tag) => ({ content: tag.content ?? "" })),
      });
      if (down) return Promise.resolve(new Response("browser error", { status: 500 }));
      return Promise.resolve(
        new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          headers: { "Content-Type": "image/png" },
        }),
      );
    },
  };
}

/** A message the bot made, as Discord would get it (through JSON), to read in an assertion. */
export const sent = (message: Message | null | undefined): Sent =>
  // The bot's own message type: the assertions check what's in it.
  JSON.parse(JSON.stringify(message)) as Sent;
