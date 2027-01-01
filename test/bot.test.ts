import assert from "node:assert/strict";
import { test } from "node:test";
import { commands } from "../scripts/commands.ts";
import { Discord, DiscordError } from "../src/discord.ts";
import worker, { optionsOf } from "../src/index.ts";
import { parseButton, renderLeaderboard } from "../src/leaderboard.ts";
import { Site, regionInfo, regionOf } from "../src/site.ts";
import { type StatsSite, autocompletePlayers, renderStats } from "../src/stats.ts";
import { minutes } from "../src/time.ts";
import { parseInteraction } from "../src/interaction.ts";
import { type Call, fakeCtx, fakeD1, installFetch, sent, staff, testEnv } from "./helpers.ts";
import {
  cron,
  env,
  gr,
  lastOriginal,
  nowMs,
  opt,
  player,
  publicKeyHex,
  send,
  signed,
} from "./worker.ts";

// ---------- commands ----------

test("every command is under /gr, and there's no /gr host", () => {
  assert.deepEqual(
    commands.map((c) => c.name),
    ["gr"],
  );
  assert.deepEqual(
    commands[0].options?.map((o) => o.name),
    ["stats", "leaderboard", "results", "link", "unlink", "setup"],
  );
});

test("reads /gr setup leaderboard's path and options", () => {
  const { path, options } = optionsOf(
    parseInteraction(gr("setup", "leaderboard", [{ type: 7, name: "channel", value: "c9" }])).data,
  );
  assert.deepEqual(path, ["setup", "leaderboard"]);
  assert.deepEqual(options, { channel: "c9" });
});

test("staff commands are staff only; everyone can use /gr stats", async () => {
  const e = env();
  const calls = installFetch();
  const denied = await send(e, {
    ...gr("leaderboard", null, [opt("region", "eu")]),
    member: player("p1"),
  });
  assert.equal(denied.type, 4);
  assert.match(denied.data.content, /Only \*\*Staff\*\*/);

  const stats = await send(e, {
    ...gr("stats", null, [opt("player", "Fealthy")]),
    member: player("p1"),
  });
  assert.equal(stats.type, 5);
  assert.match(lastOriginal(calls).embeds[0].title, /Fealthy — EU/);

  const admin = { user: { id: "owner" }, roles: [], permissions: String(1n << 3n) };
  assert.equal((await send(e, { ...gr("leaderboard", null, []), member: admin })).type, 5);
});

test("/gr link is staff only, uses the member's roles from the command and answers privately", async () => {
  const e = env({ RANK_ROLES: "Master=12", UNRANKED_ROLE_ID: "10", DISCORD_GUILD_ID: "guild1" });
  const members = [{ user: { id: "100" }, roles: ["10"] }];
  const calls = installFetch({
    members,
    tiers: new Map([
      [7, { playerId: 7, name: "Fealthy", regions: { eu: { tier: { label: "Master" } } } }],
    ]),
  });
  const linkCommand = gr("link", null, [
    { type: 6, name: "user", value: "100" },
    { type: 3, name: "player", value: "7" },
  ]);
  // Discord sends the picked member, with their roles, under `resolved`.
  const command = (member: object) => ({
    ...linkCommand,
    member,
    data: { ...linkCommand.data, resolved: { members: { 100: { roles: ["10"] } } } },
  });
  assert.match((await send(e, command(player("p1")))).data.content, /Only \*\*Staff\*\*/);
  const res = await send(e, command(staff));
  assert.equal(res.data.flags, 64);
  assert.match(lastOriginal(calls).content, /Linked <@100> to \*\*Fealthy\*\*.*\*\*Master\*\*/);
  assert.deepEqual(lastOriginal(calls).allowed_mentions, { parse: [] });
  assert.deepEqual(members[0].roles, ["12"]);
});

test("a /gr stats name that isn't found is echoed escaped, pinging nobody", async () => {
  const calls = installFetch();
  await send(env(), {
    ...gr("stats", null, [opt("player", "@everyone *nobody*")]),
    member: player("p1"),
  });
  assert.deepEqual(lastOriginal(calls), {
    allowed_mentions: { parse: [] },
    content: "I couldn't find a player called **@everyone \\*nobody\\***.",
  });
});

test("minutes settings default to 5 and stay within 1 to 60", () => {
  assert.deepEqual(
    ["", "abc", "0", "-3", "10", "90"].map((v) => minutes(v)),
    [5, 5, 5, 1, 10, 60],
  );
});

// ---------- regions ----------

test("regions: lowercased, the first when missing, and never EU in place of an unknown one", async () => {
  assert.deepEqual(["NA", " eu ", "", undefined, "asia"].map(regionOf), [
    "na",
    "eu",
    "eu",
    "eu",
    null,
  ]);
  assert.equal(regionInfo("asia").label, "ASIA");
  assert.equal(parseButton("lb:r:asia:1"), null);
  const calls = installFetch();
  const { message } = await renderLeaderboard(new Site(testEnv), "asia", 1);
  assert.match(sent(message).content, /I don't know the region \*\*asia\*\*\. Pick EU or NA\./);
  assert.ok(!calls.some((c) => c.site));
  assert.equal((await autocompletePlayers(new Site(testEnv), "Fealthy", "asia")).length, 0);
});

/** A stand-in site for /gr stats by player id: no search, history or stats. */
const notSearched: StatsSite = {
  search: () => Promise.reject(new Error("a player id isn't searched")),
  player: () => Promise.resolve(null),
  history: () => Promise.resolve(null),
  stats: () => Promise.resolve(undefined),
  playerUrl: (id, region) => `https://ranked.genjiball.us/player?id=${id}&region=${region}`,
};

test("/gr stats for a player rated only in a region the bot doesn't know: no error", async () => {
  const site: StatsSite = {
    ...notSearched,
    player: (id, region) =>
      Promise.resolve({
        id,
        name: "Kenzo",
        regions: ["asia"],
        rating: region === "asia" ? { rating: 1500, rounds: 10, wins: 4 } : undefined,
      }),
  };
  const { embeds } = sent(await renderStats(site, "5"));
  assert.equal(embeds[0].title, "Kenzo — ASIA");
});

test("/gr stats: a backtick in a name can't break out of its code span", async () => {
  const site: StatsSite = {
    ...notSearched,
    player: (id) =>
      Promise.resolve({
        id,
        name: "Ken`zo",
        aliases: ["Ken`zo", "Old`*name*"],
        regions: ["eu", "na"],
        rating: { rating: 1500, rounds: 10, wins: 4 },
      }),
  };
  const { embeds } = sent(await renderStats(site, "5"));
  assert.equal(embeds[0].description, "Also known as `Oldˋ*name*`");
  assert.equal(
    embeds[0].fields.slice(-1)[0].value,
    "Also ranked in NA: `/gr stats player:Kenˋzo region:na`",
  );
});

// ---------- leaderboard ----------

test("leaderboard: page 2 is titled by its range, and the site's own page size is used", async () => {
  // The site's pages hold 20, not 50: page 2 is the site's page 2.
  const calls = installFetch({ boardPageSize: 20 });
  const { message } = await renderLeaderboard(new Site(testEnv), "eu", 2);
  assert.equal(sent(message).embeds[0].title, "🏆 EU Leaderboard — #21–40 by Elo");
  const ranks = sent(message)
    .embeds[0].description.split("\n")
    .map((l) => Number(/`\s*(\d+)\.`/.exec(l)?.[1]));
  assert.deepEqual(
    ranks,
    Array.from({ length: 20 }, (_, i) => 21 + i),
  );
  assert.deepEqual(
    calls.filter((c) => c.site && c.path.startsWith("/api/leaderboard")).map((c) => c.path),
    ["/api/leaderboard?region=eu&page=1", "/api/leaderboard?region=eu&page=2"],
  );
});

test("leaderboard: EU default, NA tab, the full leaderboard's link instead of pages", async () => {
  installFetch();
  const { message } = await renderLeaderboard(new Site(testEnv), undefined, undefined);
  assert.equal(sent(message).embeds[0].title, "🏆 EU Leaderboard — Top 20 by Elo");
  assert.equal(sent(message).embeds[0].description.split("\n").length, 20);
  assert.match(sent(message).embeds[0].description, /\*\*Fealthy\*\* · 2000 — Grandmaster$/m);
  assert.deepEqual(parseButton("lb:n:na:2"), { region: "na", page: 2 });
  const five = await renderLeaderboard(new Site(testEnv), "na", 9);
  assert.equal(sent(five.message).embeds[0].title, "🏆 NA Leaderboard — #81–100 by Elo");
  // EU, NA and the site's leaderboard: no Prev and Next.
  assert.deepEqual(
    sent(five.message).components.map((row) => row.components.map((b) => b.label)),
    [["EU", "NA", "Full leaderboard"]],
  );
  assert.deepEqual(sent(five.message).components[0].components[2], {
    type: 2,
    style: 5,
    label: "Full leaderboard",
    url: "https://ranked.genjiball.us/?region=na",
  });
});

test("unsigned requests are refused", async () => {
  const res = await worker.fetch(
    new Request("https://bot.example/interactions", { method: "POST", body: "{}" }),
    env(),
    fakeCtx(),
  );
  assert.equal(res.status, 401);
});

test("a request signed long ago is refused", async () => {
  const body = JSON.stringify({ type: 1 });
  const timestamp = String(Math.floor(Date.now() / 1000) - 10 * 60);
  const signature = signed(timestamp + body);
  const request = new Request("https://bot.example/interactions", {
    method: "POST",
    headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp },
    body,
  });
  const res = await worker.fetch(
    request,
    { ...testEnv, DISCORD_PUBLIC_KEY: publicKeyHex, DB: fakeD1() },
    fakeCtx(),
  );
  assert.equal(res.status, 401);
});

// ---------- slow or busy APIs ----------

/**
 * A fetch that never answers: it only ends when the request's signal gives up. AbortSignal.timeout's
 * timer doesn't keep Node running, so a timer of its own does until then.
 */
function hangingFetch() {
  globalThis.fetch = (_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      const signal = init?.signal;
      if (!signal) throw new Error("a request without a time limit");
      const alive = setInterval(() => {}, 1000);
      signal.addEventListener("abort", () => {
        clearInterval(alive);
        reject(signal.reason as Error);
      });
    });
}

test("a site that doesn't answer in time fails like a site error, and autocomplete shows nothing", async () => {
  hangingFetch();
  const site = new Site(testEnv, { timeoutMs: 20 });
  await assert.rejects(
    site.get("/api/players/1"),
    /didn't answer for \/api\/players\/1 within 0.02 s/,
  );
  assert.deepEqual(await autocompletePlayers(site, "Fealthy"), []);
  assert.equal(new Site({ ...testEnv, SITE_TIMEOUT_SECONDS: "8" }).timeoutMs, 8000);
  assert.equal(new Site(testEnv).timeoutMs, 5000);
});

/** Discord answering each call with the next of `answers` (`{ status, body, headers }`), then 200. */
function discordAnswers(
  answers: { status: number; body?: unknown; headers?: Record<string, string> }[],
): { method?: string; url: string }[] {
  const calls: { method?: string; url: string }[] = [];
  globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ method: init.method, url: input instanceof Request ? input.url : String(input) });
    const a = answers.shift() ?? { status: 200, body: { id: "1" } };
    return Promise.resolve(
      new Response(JSON.stringify(a.body ?? {}), {
        status: a.status,
        headers: { "Content-Type": "application/json", ...a.headers },
      }),
    );
  };
  return calls;
}

test("a rate limit longer than the bot waits is thrown at once, not retried too early", async () => {
  const calls = discordAnswers([
    { status: 429, body: { message: "You are being rate limited.", retry_after: 30 } },
  ]);
  const discord = new Discord(testEnv, 10);
  await assert.rejects(
    discord.sendMessage("chan1", { content: "hi" }),
    (e) => e instanceof DiscordError && e.status === 429,
  );
  assert.equal(calls.length, 1);
  // A route's limit: the run goes on with other calls.
  assert.equal(discord.left, 9);
});

test("the Retry-After header counts when the body has no retry_after", async () => {
  const calls = discordAnswers([{ status: 429, body: {}, headers: { "Retry-After": "60" } }]);
  await assert.rejects(
    new Discord(testEnv).sendMessage("chan1", { content: "hi" }),
    (e) => e instanceof DiscordError && e.status === 429,
  );
  assert.equal(calls.length, 1);
});

test("a global rate limit stops the rest of the run after its retry", async () => {
  const calls = discordAnswers([{ status: 429, body: { retry_after: 0, global: true } }]);
  const discord = new Discord(testEnv, 10);
  assert.deepEqual(await discord.sendMessage("chan1", { content: "hi" }), { id: "1" });
  assert.equal(calls.length, 2);
  assert.equal(discord.left, 0);
  await assert.rejects(discord.sendMessage("chan1", { content: "again" }), /out of request budget/);
});

test("Discord briefly down: an edit is retried once, a new message isn't (it may have been posted)", async () => {
  let calls = discordAnswers([{ status: 503 }]);
  assert.deepEqual(await new Discord(testEnv).editMessage("chan1", "m1", { content: "hi" }), {
    id: "1",
  });
  assert.equal(calls.length, 2);
  calls = discordAnswers([{ status: 503 }]);
  await assert.rejects(
    new Discord(testEnv).sendMessage("chan1", { content: "hi" }),
    (e) => e instanceof DiscordError && e.status === 503,
  );
  assert.equal(calls.length, 1);
});

// ---------- fewer reads on the site ----------

const siteReads = (calls: Call[], prefix: string) =>
  calls.filter((c) => c.site && c.path.startsWith(prefix)).length;

test("player answers are cached for a minute: asking again, or typing a name in another case, costs no site read", async () => {
  const calls = installFetch();
  const e = env();
  await send(e, gr("stats", null, [opt("player", "1")]));
  const first = calls.filter((c) => c.site).length;
  await send(e, gr("stats", null, [opt("player", "1")]));
  assert.equal(calls.filter((c) => c.site).length, first);

  const site = new Site(testEnv);
  assert.deepEqual(await autocompletePlayers(site, "Fe"), []); // under 3 letters: not searched
  assert.equal((await autocompletePlayers(site, "Fea"))[0].name, "Fealthy · 2000 Grandmaster");
  await autocompletePlayers(site, "fea");
  assert.equal(siteReads(calls, "/api/players?search="), 1);
  // Tourneys and the match feed are never cached.
  await site.tourney(41);
  await site.tourney(41);
  assert.equal(siteReads(calls, "/api/tourneys/41"), 2);
});

test("every live board shows one drawing of the leaderboard", async () => {
  const calls = installFetch();
  const e = env({ LEADERBOARD_REFRESH_MINUTES: "5" });
  for (const [channel, message] of [
    ["c1", "m1"],
    ["c2", "m2"],
    ["c3", "m3"],
  ]) {
    await e.DB.prepare(
      "INSERT INTO boards (channel_id, guild_id, message_id) VALUES (?, 'guild1', ?)",
    )
      .bind(channel, message)
      .run();
  }
  await cron(e, nowMs);
  const edits = calls.filter(
    (c) => c.method === "PATCH" && /^\/channels\/c\d\/messages\/m\d$/.test(c.path),
  );
  assert.equal(edits.length, 3);
  assert.deepEqual(edits[1].body, edits[0].body);
  assert.equal(siteReads(calls, "/api/leaderboard"), 1);
  assert.equal(siteReads(calls, "/api/titles"), 1);
});

test("a site error ends the live boards' refresh: the site is asked once, not once a board", async () => {
  const calls = installFetch({ siteDown: (url) => url.pathname === "/api/leaderboard" });
  const e = env({ LEADERBOARD_REFRESH_MINUTES: "5" });
  for (const [channel, message] of [
    ["c1", "m1"],
    ["c2", "m2"],
    ["c3", "m3"],
  ]) {
    await e.DB.prepare(
      "INSERT INTO boards (channel_id, guild_id, message_id) VALUES (?, 'guild1', ?)",
    )
      .bind(channel, message)
      .run();
  }
  await cron(e, nowMs);
  assert.equal(siteReads(calls, "/api/leaderboard"), 1);
  assert.equal(
    calls.filter((c) => c.method === "PATCH" && /^\/channels\/c\d\//.test(c.path)).length,
    0,
  );
  // The boards stay: tried again on the next refresh.
  assert.equal(
    (await e.DB.prepare("SELECT COUNT(*) AS n FROM boards").first<Record<string, unknown>>())?.n,
    3,
  );
});
