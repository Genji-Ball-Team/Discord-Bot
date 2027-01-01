import assert from "node:assert/strict";
import { test } from "node:test";
import { Discord } from "../src/discord.ts";
import worker from "../src/index.ts";
import { renderLeaderboard } from "../src/leaderboard.ts";
import {
  leaderboardEmojis,
  leaderboardRoles,
  link,
  rankOf,
  runRanks,
  unlink,
} from "../src/ranks.ts";
import type { TierPlayer } from "../src/site-answers.ts";
import { Site } from "../src/site.ts";
import {
  type Call,
  type FakeMember,
  type TestEnv,
  fakeCtx,
  fakeD1,
  installFetch,
  sent,
  testEnv,
} from "./helpers.ts";

// Role ids: Rookie 17, then tiers 11–16 lowest first, Unranked 10, titles 20–23, another role 99.
const roles = {
  RANK_ROLES:
    "Rookie=17, Apprentice=11, Master=12, Grandmaster=13, Ascendant=14, Champion=15, Sovereign=16",
  UNRANKED_ROLE_ID: "10",
  GOD_ROLE_IDS: "eu=20, na=21",
  DEMIGOD_ROLE_IDS: "eu=22, na=23",
  RANKUP_CHANNEL_ID: "rankups",
  RANK_REFRESH_MINUTES: "5",
  DISCORD_GUILD_ID: "guild1",
};
const env = (extra = {}): TestEnv => ({ ...testEnv, ...roles, DB: fakeD1(), ...extra });

const tier = (label: string | null) => ({ tier: label ? { label } : undefined });
/** A `/api/tiers` player: `regions` by region id, each a tier label or null. */
const rated = (
  playerId: number,
  name: string,
  regions: Record<string, string | null>,
): Omit<TierPlayer, "id"> => ({
  playerId,
  name,
  regions: Object.fromEntries(Object.entries(regions).map(([r, label]) => [r, tier(label)])),
});
const member = (id: string, has = ["10", "99"]): FakeMember => ({ user: { id }, roles: has });

const roleCalls = (calls: Call[]) =>
  calls
    .filter((c) => c.path?.includes("/roles/"))
    .map((c) => `${c.method} ${c.path.split("/").at(-3)} ${c.path.split("/").slice(-1)[0]}`);
const posts = (calls: Call[]) =>
  calls.filter((c) => c.method === "POST" && c.path === "/channels/rankups/messages");

/** The bot's `GET /titles` answer. */
async function titlesNow(
  e: TestEnv,
): Promise<{ titles: { playerId: number; region: string; title: string }[] }> {
  const res = await worker.fetch(new Request("https://bot.example/titles"), e, fakeCtx());
  // The Worker's own answer: the assertions check it.
  return res.json<{ titles: { playerId: number; region: string; title: string }[] }>();
}

async function check(e: TestEnv) {
  const discord = new Discord(e, 45);
  const site = new Site(e);
  await runRanks(e, discord, site, () => discord.left - site.calls);
}

test("a player's rank is their higher tier of EU and NA", () => {
  const e = env();
  assert.equal(rankOf(e, rated(1, "A", { eu: "Grandmaster", na: "Apprentice" })), "Grandmaster");
  assert.equal(rankOf(e, rated(1, "A", { eu: null, na: "Master" })), "Master");
  assert.equal(rankOf(e, rated(1, "A", { eu: null })), "");
  assert.equal(rankOf(e, rated(1, "A", {})), "");
  // Rookie is in `siteTier` only (the game has no Rookie tag, so `tier` is null).
  const rookie = {
    playerId: 1,
    name: "A",
    regions: {
      eu: { tier: undefined, siteTier: { label: "Rookie" } },
      na: { tier: undefined, siteTier: undefined },
    },
  };
  assert.equal(rankOf(e, rookie), "Rookie");
});

test("/gr link gives the rank role at once; one player per member and one member per player", async () => {
  const e = env();
  const members = [member("100"), member("200")];
  const tiers = new Map([[7, rated(7, "Fealthy", { eu: "Grandmaster", na: "Apprentice" })]]);
  const calls = installFetch({ members, tiers });
  const discord = new Discord(e);
  const site = new Site(e);

  const reply = await link(e, discord, site, { userId: "100", has: ["10", "99"], playerId: 7 });
  assert.match(reply, /Linked <@100> to \*\*Fealthy\*\*.*Rank role: \*\*Grandmaster\*\*/);
  assert.deepEqual(roleCalls(calls), ["DELETE 100 10", "PUT 100 13"]);
  assert.deepEqual(members[0].roles.sort(), ["13", "99"]);

  assert.match(
    await link(e, discord, site, { userId: "200", has: ["10"], playerId: 7 }),
    /already linked to <@100>/,
  );
  assert.match(
    await link(e, discord, site, { userId: "200", has: ["10"], playerId: 999 }),
    /isn't on ranked\.genjiball\.us/,
  );
  assert.match(
    await link(e, discord, site, { userId: "200", has: ["10"], playerId: null }),
    /couldn't find/,
  );
});

test("the check follows climbs and drops, posts a climb once, fixes hand-set roles and touches no other role", async () => {
  const e = env();
  const members = [member("100"), member("200", ["15", "13", "99"]), member("300")];
  const tiers = new Map([
    [7, rated(7, "Fealthy", { eu: "Master" })],
    [8, rated(8, "Ipseity", { eu: "Champion" })],
    [9, rated(9, "New*Guy", {})],
  ]);
  const calls = installFetch({ members, tiers });
  const discord = new Discord(e);
  const site = new Site(e);
  for (const [userId, playerId] of [
    ["100", 7],
    ["200", 8],
    ["300", 9],
  ] as const) {
    await link(e, discord, site, {
      userId,
      has: members.find((m) => m.user.id === userId)?.roles ?? [],
      playerId,
    });
  }
  // Linking set 200 straight: their extra Grandmaster role went.
  assert.deepEqual(members[1].roles.sort(), ["15", "99"]);
  calls.length = 0;

  // Fealthy climbs to Ascendant, Ipseity drops to Grandmaster; someone hands 300 the Champion role.
  tiers.set(7, rated(7, "Fealthy", { eu: "Ascendant" }));
  tiers.set(8, rated(8, "Ipseity", { eu: "Grandmaster" }));
  members[2].roles.push("15");
  await check(e);
  assert.deepEqual(roleCalls(calls).sort(), [
    "DELETE 100 12",
    "DELETE 200 15",
    "DELETE 300 15",
    "PUT 100 14",
    "PUT 200 13",
  ]);
  assert.deepEqual(
    posts(calls).map((c) => [c.body.content, c.body.allowed_mentions]),
    [["**Fealthy** has ranked up to **Ascendant** 🏆", { parse: [] }]],
  );
  assert.deepEqual(
    members.map((m) => m.roles.sort()),
    [
      ["14", "99"],
      ["13", "99"],
      ["10", "99"],
    ],
  );

  // Nothing changed: no role calls, no second post.
  calls.length = 0;
  await check(e);
  assert.deepEqual(roleCalls(calls), []);
  assert.equal(posts(calls).length, 0);

  // A first rating is a climb from Unranked; the escaped name.
  tiers.set(9, rated(9, "New*Guy", { na: "Apprentice" }));
  await check(e);
  assert.equal(
    posts(calls).slice(-1)[0].body.content,
    "**New\\*Guy** has ranked up to **Apprentice** 🏆",
  );
});

test("each rank is posted once: not Rookie, not a rank they had before, only a new highest", async () => {
  const e = env();
  const members = [member("100"), member("200")];
  const tiers = new Map([
    [7, rated(7, "Fealthy", {})],
    [8, rated(8, "Ipseity", { eu: "Master" })],
  ]);
  const calls = installFetch({ members, tiers });
  for (const [userId, playerId] of [
    ["100", 7],
    ["200", 8],
  ] as const) {
    await link(e, new Discord(e), new Site(e), { userId, has: ["10"], playerId });
  }
  const rankAfter = async (playerId: number, label: string) => {
    tiers.set(playerId, rated(playerId, playerId === 7 ? "Fealthy" : "Ipseity", { eu: label }));
    calls.length = 0;
    await check(e);
    return posts(calls).map((c) => c.body.content);
  };

  // Rookie gets its role but no post; Apprentice after it does.
  assert.deepEqual(await rankAfter(7, "Rookie"), []);
  assert.ok(members[0].roles.includes("17"));
  assert.deepEqual(await rankAfter(7, "Apprentice"), [
    "**Fealthy** has ranked up to **Apprentice** 🏆",
  ]);
  // Down and back up: not again.
  assert.deepEqual(await rankAfter(7, "Rookie"), []);
  assert.deepEqual(await rankAfter(7, "Apprentice"), []);
  // Master was Ipseity's rank when linked: dropping and climbing back isn't a rank-up, Grandmaster is.
  assert.deepEqual(await rankAfter(8, "Apprentice"), []);
  assert.deepEqual(await rankAfter(8, "Master"), []);
  assert.deepEqual(await rankAfter(8, "Grandmaster"), [
    "**Ipseity** has ranked up to **Grandmaster** 🏆",
  ]);
  assert.ok(members[1].roles.includes("13"));
});

test("a link from before peak_rank counts its last rank as its highest", async () => {
  const e = env();
  const members = [member("100", ["12"])];
  const tiers = new Map([[7, rated(7, "Fealthy", { eu: "Apprentice" })]]);
  const calls = installFetch({ members, tiers });
  e.DB.raw
    .prepare(
      "INSERT INTO links (user_id, player_id, name, rank, linked_at) VALUES ('100', 7, 'Fealthy', 'Master', 0)",
    )
    .run();
  await check(e);
  tiers.set(7, rated(7, "Fealthy", { eu: "Master" }));
  await check(e);
  assert.equal(posts(calls).length, 0);
  tiers.set(7, rated(7, "Fealthy", { eu: "Grandmaster" }));
  await check(e);
  assert.deepEqual(
    posts(calls).map((c) => c.body.content),
    ["**Fealthy** has ranked up to **Grandmaster** 🏆"],
  );
});

test("someone who left and rejoined gets their rank back on the next check", async () => {
  const e = env();
  const members = [member("100")];
  const tiers = new Map([[7, rated(7, "Fealthy", { eu: "Champion" })]]);
  const calls = installFetch({ members, tiers });
  await link(e, new Discord(e), new Site(e), { userId: "100", has: ["10"], playerId: 7 });
  members.length = 0;
  await check(e);
  assert.equal(roleCalls(calls).filter((c) => c.startsWith("PUT")).length, 1);
  members.push(member("100", ["10"]));
  await check(e);
  assert.deepEqual(members[0].roles.sort(), ["15"]);
  assert.equal(posts(calls).length, 0);
});

test("a check that runs out of budget carries on in the next minute", async () => {
  const e = env();
  const members = Array.from({ length: 6 }, (_, i) => member(String(100 + i), ["10"]));
  const tiers = new Map(members.map((m, i) => [i + 1, rated(i + 1, `P${i}`, { eu: "Master" })]));
  installFetch({ members, tiers });
  for (const [i, m] of members.entries()) {
    e.DB.raw
      .prepare(
        "INSERT INTO links (user_id, player_id, name, rank, linked_at) VALUES (?, ?, ?, NULL, ?)",
      )
      .run(m.user.id, i + 1, `P${i}`, i);
  }
  // The members and the tiers, then room for three members' two changes (and one spare request).
  const discord = new Discord(e, 11);
  const site = new Site(e);
  await runRanks(e, discord, site, () => discord.left - site.calls);
  assert.equal(members.filter((m) => m.roles.includes("12")).length, 3);
  assert.ok(
    await e.DB.prepare("SELECT 1 FROM bot_state WHERE key = 'ranks_pending'").first<
      Record<string, unknown>
    >(),
  );

  // Minute 5 isn't a check minute (4, 9, …), but the pending check goes on.
  await worker.scheduled({ scheduledTime: Date.UTC(2026, 9, 6, 10, 5) }, e);
  assert.equal(members.filter((m) => m.roles.includes("12")).length, 6);
  assert.equal(
    await e.DB.prepare("SELECT 1 FROM bot_state WHERE key = 'ranks_pending'").first<
      Record<string, unknown>
    >(),
    null,
  );
});

test("titles: linked members with a God or Demigod role, for the site's GET /titles", async () => {
  const e = env();
  const members = [
    member("100", ["15", "20"]),
    member("200", ["13", "22", "23"]),
    member("300", ["21"]),
  ];
  const tiers = new Map([
    [7, rated(7, "Fealthy", { eu: "Champion" })],
    [8, rated(4, "Ipseity", { eu: "Grandmaster", na: "Master" })], // 8 was merged into 4
  ]);
  installFetch({ members, tiers });
  for (const [userId, playerId] of [
    ["100", 7],
    ["200", 8],
  ]) {
    e.DB.raw
      .prepare(
        "INSERT INTO links (user_id, player_id, name, rank, linked_at) VALUES (?, ?, '', NULL, 0)",
      )
      .run(userId, playerId);
  }
  await check(e);
  assert.deepEqual(await titlesNow(e), {
    titles: [
      { playerId: 7, region: "eu", title: "God" },
      { playerId: 4, region: "eu", title: "Demigod" },
      { playerId: 4, region: "na", title: "Demigod" },
    ].sort(
      (a, b) =>
        a.region.localeCompare(b.region) ||
        a.title.localeCompare(b.title) ||
        a.playerId - b.playerId,
    ),
  });
  // The link follows the merge.
  assert.equal(
    (
      await e.DB.prepare("SELECT player_id FROM links WHERE user_id = '200'").first<{
        player_id: number;
      }>()
    )?.player_id,
    4,
  );

  // A title role taken away is gone at the next check; unlinking takes the titles at once.
  tiers.set(4, rated(4, "Ipseity", { eu: "Grandmaster", na: "Master" }));
  members[1].roles = members[1].roles.filter((r) => r !== "23");
  await check(e);
  assert.equal((await titlesNow(e)).titles.length, 2);
  assert.match(
    await unlink(e, new Discord(e), { userId: "100", has: members[0].roles }),
    /back on Unranked/,
  );
  assert.deepEqual(members[0].roles.sort(), ["10", "20"]);
  assert.deepEqual(
    (await titlesNow(e)).titles.map((t) => t.playerId),
    [4],
  );
  assert.match(await unlink(e, new Discord(e), { userId: "100", has: [] }), /isn't linked/);
});

test("no RANK_ROLES: no checks, and /gr link says so", async () => {
  const e = env({ RANK_ROLES: "" });
  const calls = installFetch({ members: [member("100")] });
  await check(e);
  assert.equal(calls.length, 0);
  assert.match(
    await link(e, new Discord(e), new Site(e), { userId: "100", has: [], playerId: 7 }),
    /aren't set up/,
  );
});

test("/gr leaderboard: ranks as their roles, God and Demigod in their place with the leaderboard's title roles", async () => {
  const e = env({ LEADERBOARD_TITLE_ROLES: "God=30, Demigod=31" });
  installFetch({
    titles: {
      eu: [
        { title: "God", rank: 3, id: 3, name: "Player3", rating: 1980 },
        { title: "Demigod", rank: 1, id: 1, name: "Fealthy", rating: 2000 },
      ],
    },
  });
  const { message } = await renderLeaderboard(new Site(e), "eu", 1, { roles: leaderboardRoles(e) });
  const lines = sent(message).embeds[0].description.split("\n");
  assert.equal(lines.length, 20);
  assert.equal(lines[0], "` 1.` **Fealthy** · 2000 — <@&31>");
  assert.equal(lines[1], "` 2.` **Ipseity** · 1990 — <@&13>");
  assert.equal(lines[2], "` 3.` **Player3** · 1980 — <@&30>");
  assert.deepEqual(message.allowed_mentions, { parse: [] });

  // Page 2 goes on from 21; a tier without a role is written out.
  const two = await renderLeaderboard(new Site(e), "eu", 2, { roles: new Map([["Master", "12"]]) });
  assert.match(
    sent(two.message).embeds[0].description.split("\n")[0],
    /^`21\.` \*\*Player21\*\* · \d+ — Grandmaster$/,
  );
});

test("/gr leaderboard with icons: each rank's icon after its role, God and Demigod keep their rank's role with the title's icon", async () => {
  const e = env({
    LEADERBOARD_TITLE_ROLES: "God=30, Demigod=31",
    LEADERBOARD_EMOJIS: "God=40, Demigod=41, Grandmaster=42",
  });
  installFetch({
    titles: {
      eu: [
        { title: "God", rank: 3, id: 3, name: "Player3", rating: 1980 },
        { title: "Demigod", rank: 1, id: 1, name: "Fealthy", rating: 2000 },
      ],
    },
  });
  const { message } = await renderLeaderboard(new Site(e), "eu", 1, {
    roles: leaderboardRoles(e),
    emojis: leaderboardEmojis(e),
  });
  const lines = sent(message).embeds[0].description.split("\n");
  assert.equal(lines[0], "` 1.` <:Demigod:41> **Fealthy** · 2000 — <@&13>");
  assert.equal(lines[1], "` 2.` <:Grandmaster:42> **Ipseity** · 1990 — <@&13>");
  assert.equal(lines[2], "` 3.` <:God:40> **Player3** · 1980 — <@&13>");

  // A title without an icon shows its role, as before.
  const noIcon = await renderLeaderboard(new Site(e), "eu", 1, {
    roles: leaderboardRoles(e),
    emojis: new Map([["God", "40"]]),
  });
  assert.equal(
    sent(noIcon.message).embeds[0].description.split("\n")[0],
    "` 1.` **Fealthy** · 2000 — <@&31>",
  );
});

test("leaderboardRoles: the rank roles, Unranked's, and one role per title", () => {
  const roles = leaderboardRoles(env({ LEADERBOARD_TITLE_ROLES: "God=30, Demigod=31" }));
  assert.equal(roles.get("Rookie"), "17");
  assert.equal(roles.get("Sovereign"), "16");
  assert.equal(roles.get("God"), "30");
  assert.equal(roles.get("Demigod"), "31");
  assert.equal(roles.get("Unranked"), "10");
});

test("tiers are only read again when the match feed moved, a link is new, or an hour went by", async () => {
  const e = env();
  const members = [member("100")];
  const tiers = new Map([[7, rated(7, "Fealthy", { eu: "Master" })]]);
  const calls = installFetch({ members, tiers });
  const setCursor = (c: string) =>
    e.DB.prepare("INSERT OR REPLACE INTO bot_state (key, value) VALUES ('match_feed_cursor', ?)")
      .bind(c)
      .run();
  const tierReads = () => calls.filter((c) => c.site && c.path.startsWith("/api/tiers")).length;
  const run = async (ms: number) => {
    const discord = new Discord(e, 45);
    const site = new Site(e);
    await runRanks(e, discord, site, () => discord.left - site.calls, ms);
  };
  await setCursor("10");
  await link(e, new Discord(e), new Site(e), { userId: "100", has: ["10"], playerId: 7 });
  const t0 = Date.UTC(2026, 9, 6, 10, 0);

  await run(t0);
  assert.equal(tierReads(), 2); // the link's, then the first full check
  // Nothing rated since: the members are still read, the tiers aren't.
  tiers.set(7, rated(7, "Fealthy", { eu: "Grandmaster" }));
  members[0].roles = ["99"]; // their rank role taken away by hand
  await run(t0 + 5 * 60_000);
  assert.equal(tierReads(), 2);
  assert.deepEqual(members[0].roles.sort(), ["12", "99"]);
  // A match was rated: the climb is seen.
  await setCursor("11");
  await run(t0 + 10 * 60_000);
  assert.equal(tierReads(), 3);
  assert.deepEqual(members[0].roles.sort(), ["13", "99"]);
  // An hour after the last read, even with no new match (a recompute isn't in the feed).
  await run(t0 + 30 * 60_000);
  assert.equal(tierReads(), 3);
  await run(t0 + 70 * 60_000);
  assert.equal(tierReads(), 4);
});
