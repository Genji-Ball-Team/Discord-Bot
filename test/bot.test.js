import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mock, test } from "node:test";
import { commands } from "../scripts/commands.js";
import worker, { optionsOf } from "../src/index.js";
import { parseButton, renderLeaderboard } from "../src/leaderboard.js";
import { Site, regionInfo, regionOf } from "../src/site.js";
import { Discord } from "../src/discord.js";
import { listMessages, resultsMessage, runTournaments, signup } from "../src/tournament.js";
import { resultsPost } from "../src/results.js";
import { autocompletePlayers, renderStats } from "../src/stats.js";
import { minutes } from "../src/time.js";
import { ENV, STAFF, fakeBrowser, fakeCtx, fakeD1, installFetch } from "./helpers.js";

// ---------- signed requests, as Discord sends them ----------

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC_KEY_HEX = publicKey
  .export({ format: "der", type: "spki" })
  .subarray(-32)
  .toString("hex");

function env(extra = {}) {
  clock = NOW;
  return { ...ENV, DISCORD_PUBLIC_KEY: PUBLIC_KEY_HEX, DB: fakeD1(), ...extra };
}

async function send(e, interaction) {
  const body = JSON.stringify({
    token: "itoken",
    channel_id: "chan1",
    guild_id: "guild1",
    ...interaction,
  });
  // Signed now: the bot refuses a request signed long ago.
  const timestamp = String(Math.floor(clock / 1000));
  const signature = sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
  const request = new Request("https://bot.example/interactions", {
    method: "POST",
    headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp },
    body,
  });
  // A button press happens at the time of the last cron run, whatever today's date.
  const now = mock.method(Date, "now", () => clock);
  try {
    const ctx = fakeCtx();
    const res = await worker.fetch(request, e, ctx);
    await ctx.done();
    return res.json();
  } finally {
    now.mock.restore();
  }
}

const gr = (group, sub, options = []) => ({
  type: 2,
  member: STAFF,
  data: {
    name: "gr",
    options: sub
      ? [{ type: 2, name: group, options: [{ type: 1, name: sub, options }] }]
      : [{ type: 1, name: group, options }],
  },
});
const opt = (name, value) => ({ type: 3, name, value });

const player = (id, nick = `Player ${id}`) => ({
  user: { id, username: nick.toLowerCase() },
  nick,
  roles: [],
  permissions: "0",
});
const press = (customId, member) => ({
  type: 3,
  member,
  data: { custom_id: customId, component_type: 2 },
});
const dmPress = (customId, id) => ({
  type: 3,
  user: { id, username: id },
  guild_id: undefined,
  data: { custom_id: customId, component_type: 2 },
});

/** What the bot posted to Discord, by call. */
const posts = (calls, channel) =>
  calls.filter((c) => c.method === "POST" && c.path === `/channels/${channel}/messages`);
const lastOriginal = (calls) =>
  calls.filter((c) => c.method === "PATCH" && c.path.endsWith("/@original")).at(-1)?.body;

async function cron(e, ms) {
  clock = ms;
  await worker.scheduled({ scheduledTime: ms }, e);
}

// Tue 6 Oct 2026 10:00 UTC. The tourney starts Saturday 10 Oct, 19:00 UTC (21:00 CEST).
const NOW = Date.UTC(2026, 9, 6, 10, 0);
const START = Date.UTC(2026, 9, 10, 19, 0);
/** The test's clock: the last cron run's time. */
let clock = NOW;

/** A tourney an admin made on the site. */
function siteTourney(siteTourneys, fields = {}) {
  const t = {
    id: 41 + siteTourneys.size,
    name: "EU FFA Tournament",
    region: "eu",
    startsAt: new Date(START).toISOString(),
    status: "scheduled",
    lobbies: [],
    ...fields,
  };
  siteTourneys.set(t.id, t);
  return t;
}

// ---------- commands ----------

test("every command is under /gr, and there's no /gr host", () => {
  assert.deepEqual(
    commands.map((c) => c.name),
    ["gr"],
  );
  assert.deepEqual(
    commands[0].options.map((o) => o.name),
    ["stats", "leaderboard", "results", "link", "unlink", "setup"],
  );
});

test("reads /gr setup leaderboard's path and options", () => {
  const { path, options } = optionsOf(
    gr("setup", "leaderboard", [{ type: 7, name: "channel", value: "c9" }]).data,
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
  const command = (member) => ({
    ...linkCommand,
    member,
    data: { ...linkCommand.data, resolved: { members: { 100: { roles: ["10"] } } } },
  });
  assert.match((await send(e, command(player("p1")))).data.content, /Only \*\*Staff\*\*/);
  const res = await send(e, command(STAFF));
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

// ---------- the whole tournament ----------

test("a tourney made on the site, from its sign-up post to the final list", async () => {
  const e = env();
  const siteTourneys = new Map();
  const calls = installFetch({ siteTourneys, closedDms: new Set(["p3"]) });
  const { id } = siteTourney(siteTourneys);

  // The bot never changes the site.
  const siteWrites = () => calls.filter((c) => c.site && c.method !== "GET");

  // The sync (every 5 minutes) posts it once, in the sign-ups channel, with no pings.
  await cron(e, NOW + 60_000); // minute 1: no sync
  assert.equal(posts(calls, "signups").length, 0);
  await cron(e, NOW + 5 * 60_000);
  await cron(e, NOW + 10 * 60_000);
  const [post, ...more] = posts(calls, "signups");
  assert.equal(more.length, 0);
  assert.equal(post.body.content, "");
  assert.deepEqual(post.body.allowed_mentions, { parse: [] });
  assert.equal(post.body.embeds[0].title, "🏆 EU FFA Tournament");
  assert.equal(post.body.embeds[0].url, `https://genjiball.us/tourney?id=${id}`);
  // Compact: one line, then when, where and how many.
  assert.deepEqual(
    post.body.embeds[0].fields.map((f) => [f.name, f.value]),
    [
      ["🕘 Starts", "<t:1791658800:f>\n<t:1791658800:R>"],
      ["🌍 Region", "🇪🇺 EU"],
      ["👥 Signed up", "**0**"],
    ],
  );
  assert.deepEqual(
    post.body.components[0].components.map((b) => b.label),
    ["Register", "Unregister", "Player list"],
  );
  assert.equal(post.body.components[0].components[1].style, 4); // red
  assert.equal(post.body.components[0].components[0].style, 3); // green
  // Registering stays open until the start (and confirms at once in the last minutes).
  assert.equal(
    post.body.embeds[0].footer.text,
    `Times are in your own time zone · Tournament #${id}`,
  );

  // Four players register; one leaves again.
  for (const p of ["p1", "p2", "p3", "p4"]) {
    const r = await send(e, press(`gr:reg:${id}`, player(p)));
    assert.equal(r.data.flags, 64);
    assert.match(r.data.content, /You're registered/);
  }
  assert.match(
    (await send(e, press(`gr:reg:${id}`, player("p1")))).data.content,
    /already registered/,
  );
  assert.match(
    (await send(e, press(`gr:unreg:${id}`, player("p4")))).data.content,
    /no longer registered/,
  );
  const who = await send(e, press(`gr:who:${id}`, player("p9")));
  assert.match(
    who.data.content,
    /\*\*3 signed up\*\*\n1\. Player p1\n2\. Player p2\n3\. Player p3/,
  );
  const edits = calls.filter(
    (c) => c.method === "PATCH" && c.path.startsWith("/channels/signups/messages/"),
  );
  assert.match(JSON.stringify(edits.at(-1).body.embeds[0].fields), /\*\*3\*\*/);

  // An admin renames it on the site: the post follows on the next sync.
  siteTourneys.get(id).name = "EU Halloween Cup";
  await cron(e, NOW + 15 * 60_000);
  assert.match(
    calls.filter((c) => c.method === "PATCH").at(-1).body.embeds[0].title,
    /EU Halloween Cup/,
  );

  // 6 minutes before: nothing yet. 5 minutes before: Confirm DMs. p3 has DMs closed.
  await cron(e, START - 6 * 60_000);
  assert.equal(calls.filter((c) => c.path?.startsWith("/channels/dm-")).length, 0);
  await cron(e, START - 5 * 60_000);
  const dms = calls.filter((c) => c.method === "POST" && c.path?.startsWith("/channels/dm-"));
  assert.deepEqual(
    dms.map((c) => c.path),
    ["/channels/dm-p1/messages", "/channels/dm-p2/messages", "/channels/dm-p3/messages"],
  );
  assert.match(dms[0].body.content, /^⏰ \*\*Tournament starting in 5 minutes\*\*/);
  assert.deepEqual(
    dms[0].body.components[0].components.map((b) => [b.label, b.custom_id]),
    [["Confirm", `gr:conf:${id}`]],
  );
  assert.match(
    JSON.stringify(calls.filter((c) => c.method === "PATCH").at(-1).body),
    /confirming now/,
  );

  // Nobody gets a second DM on the next run.
  await cron(e, START - 4 * 60_000);
  assert.equal(
    calls.filter((c) => c.method === "POST" && c.path?.startsWith("/channels/dm-")).length,
    3,
  );

  // p1 confirms; p2 doesn't. p5 registers late and is confirmed at once.
  const confirmed = await send(e, dmPress(`gr:conf:${id}`, "p1"));
  assert.equal(confirmed.type, 7);
  assert.match(confirmed.data.content, /Confirmed/);
  assert.deepEqual(confirmed.data.components, []);
  // The post's Confirmed count follows.
  const lastEdit = calls
    .filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/signups/messages/"))
    .at(-1);
  assert.deepEqual(
    lastEdit.body.embeds[0].fields.find((f) => f.name === "✅ Confirmed").value,
    "**1** of 3",
  );
  assert.match(
    (await send(e, press(`gr:reg:${id}`, player("p5")))).data.content,
    /registered and confirmed/,
  );
  assert.match(
    (await send(e, press(`gr:who:${id}`, player("p9")))).data.content,
    /4 signed up · 2 confirmed/,
  );

  // The start: the post is deleted and the list posted.
  await cron(e, START);
  assert.ok(
    calls.some((c) => c.method === "DELETE" && c.path.startsWith("/channels/signups/messages/")),
  );
  const list = posts(calls, "signups").at(-1).body;
  assert.equal(
    list.content,
    "📋 **EU Halloween Cup** · **2 confirmed players**\n1. <@p1>\n2. <@p5>\n\nHosts: split the lobbies from this list.",
  );
  assert.deepEqual(list.allowed_mentions, { parse: [] });

  // Too late to confirm or register now, and the sync doesn't post it again.
  assert.match((await send(e, dmPress(`gr:conf:${id}`, "p2"))).data.content, /Too late/);
  assert.match((await send(e, press(`gr:reg:${id}`, player("p6")))).data.content, /closed/);
  const before = posts(calls, "signups").length;
  await cron(e, START + 5 * 60_000);
  assert.equal(posts(calls, "signups").length, before);

  // Standings, once an admin marks it done on the site (checked every 10 minutes).
  Object.assign(siteTourneys.get(id), {
    status: "done",
    lobbies: [
      {
        label: "Lobby 1",
        verified: true,
        standings: [{ place: 1, name: "Fealthy", wins: 12, kills: 40 }],
      },
    ],
  });
  await cron(e, START + 60 * 60_000);
  assert.match(posts(calls, "signups").at(-1).body.embeds[0].title, /standings/);
  await cron(e, START + 70 * 60_000);
  assert.equal(
    posts(calls, "signups").filter((p) => p.body.embeds?.[0]?.title?.includes("standings")).length,
    1,
  );
  assert.deepEqual(siteWrites(), []);
});

/** A tourney that started an hour ago, marked done on the site now. */
async function finishedTourney(e, siteTourneys) {
  const t = siteTourney(siteTourneys, { name: "EU #FFA 002" });
  await cron(e, NOW);
  await cron(e, START);
  Object.assign(t, {
    status: "done",
    lobbies: [
      {
        label: "Lobby 1",
        verified: true,
        standings: [{ place: 1, name: "Fealthy", wins: 9, kills: 37 }],
      },
    ],
  });
  return t;
}

test("a finished tourney: an embed with its link and a picture of its page in the tourney results channel, once", async () => {
  const browser = fakeBrowser();
  const e = env({ BROWSER: browser });
  const siteTourneys = new Map();
  const calls = installFetch({ siteTourneys });
  const t = await finishedTourney(e, siteTourneys);
  await cron(e, START + 60 * 60_000);
  const url = `https://genjiball.us/tourney?id=${t.id}`;
  assert.deepEqual(
    browser.shots.map((s) => [s.action, s.url, s.selector]),
    [["screenshot", url, "main"]],
  );
  // The host's in-game screenshot squeezed the table and cut its last column off.
  assert.match(browser.shots[0].addStyleTag[0].content, /\.proof \{ display: none \}/);
  // The site's grid rule is more specific and still sees the hidden screenshot: ours must win.
  assert.match(
    browser.shots[0].addStyleTag[0].content,
    /\.lobby-body \{ grid-template-columns: minmax\(0, 1fr\) !important \}/,
  );
  const [post] = posts(calls, "tourney-results");
  assert.deepEqual(post.files, [{ name: `tourney-${t.id}.png`, type: "image/png", size: 4 }]);
  assert.deepEqual(post.body.embeds, [
    {
      title: "EU #FFA 002",
      url,
      description: url,
      color: 0x1c8888,
      image: { url: `attachment://tourney-${t.id}.png` },
    },
  ]);
  assert.deepEqual(post.body.allowed_mentions, { parse: [] });
  // The standings still go under the list, and nothing is posted again.
  assert.match(posts(calls, "signups").at(-1).body.embeds[0].title, /standings/);
  await cron(e, START + 70 * 60_000);
  assert.equal(posts(calls, "tourney-results").length, 1);
  assert.equal(browser.shots.length, 1);
});

test("no picture when the browser fails: the embed goes without it", async () => {
  const e = env({ BROWSER: fakeBrowser({ down: true }) });
  const siteTourneys = new Map();
  const calls = installFetch({ siteTourneys });
  const t = await finishedTourney(e, siteTourneys);
  const error = mock.method(console, "error", () => {});
  await cron(e, START + 60 * 60_000);
  error.mock.restore();
  const [post] = posts(calls, "tourney-results");
  assert.equal(post.files, undefined);
  assert.equal(post.body.embeds[0].description, `https://genjiball.us/tourney?id=${t.id}`);
  assert.equal(post.body.embeds[0].image, undefined);
});

test("a finished tourney with no tourney results channel: no picture taken", async () => {
  const browser = fakeBrowser();
  const e = env({ BROWSER: browser, TOURNEY_RESULTS_CHANNEL_ID: "" });
  const siteTourneys = new Map();
  const calls = installFetch({ siteTourneys });
  await finishedTourney(e, siteTourneys);
  await cron(e, START + 60 * 60_000);
  assert.equal(browser.shots.length, 0);
  assert.equal(posts(calls, "tourney-results").length, 0);
});

test("a new sign-up channel: the open sign-up moves there with its registrations, and its list follows", async () => {
  const e = env();
  const siteTourneys = new Map();
  const calls = installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  await cron(e, NOW);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  const old = posts(calls, "signups")[0];
  e.TOURNEY_CHANNEL_ID = "new-signups";
  await cron(e, NOW + 5 * 60_000);
  const [moved] = posts(calls, "new-signups");
  assert.equal(moved.body.embeds[0].fields.find((f) => f.name === "👥 Signed up").value, "**1**");
  assert.ok(
    calls.some((c) => c.method === "DELETE" && c.path.startsWith("/channels/signups/messages/")),
  );
  // Moved once; the old channel gets nothing more.
  await cron(e, NOW + 10 * 60_000);
  assert.equal(posts(calls, "new-signups").length, 1);
  await cron(e, START);
  assert.match(posts(calls, "new-signups").at(-1).body.content, /confirmed players/);
  assert.deepEqual(posts(calls, "signups"), [old]);
});

test("/gr results: staff post an older finished tourney's picture by hand", async () => {
  const browser = fakeBrowser();
  const e = env({ BROWSER: browser });
  const siteTourneys = new Map();
  const calls = installFetch({ siteTourneys });
  const done = siteTourney(siteTourneys, { name: "EU #FFA 001", status: "done" });
  const later = siteTourney(siteTourneys, { name: "EU #FFA 004" });
  const results = (id, member = STAFF) =>
    send(e, { ...gr("results", null, [{ type: 4, name: "tourney", value: id }]), member });

  assert.match((await results(done.id, player("p1"))).data.content, /Only \*\*Staff\*\*/);
  const answer = await results(done.id);
  assert.equal(answer.data.flags, 64);
  assert.equal(lastOriginal(calls).content, "Posted **EU \\#FFA 001** in <#tourney-results>.");
  const [post] = posts(calls, "tourney-results");
  assert.equal(post.body.embeds[0].image.url, `attachment://tourney-${done.id}.png`);
  assert.equal(browser.shots[0].url, `https://genjiball.us/tourney?id=${done.id}`);

  await results(later.id);
  assert.match(lastOriginal(calls).content, /isn't done yet/);
  await results(999);
  assert.equal(lastOriginal(calls).content, "There's no tourney #999 on the site.");
  assert.equal(posts(calls, "tourney-results").length, 1);
});

test("cancelled on the site: the post is crossed out, no DMs or list", async () => {
  const e = env();
  const siteTourneys = new Map();
  const calls = installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  await cron(e, NOW);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  t.status = "cancelled";
  await cron(e, NOW + 5 * 60_000);
  const edit = calls
    .filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/signups/"))
    .at(-1).body;
  assert.match(edit.embeds[0].title, /Cancelled/);
  assert.deepEqual(edit.components, []);
  assert.match((await send(e, press(`gr:reg:${t.id}`, player("p2")))).data.content, /cancelled/);
  await cron(e, START - 5 * 60_000);
  await cron(e, START);
  assert.equal(calls.filter((c) => c.path?.startsWith("/channels/dm-")).length, 0);
  assert.equal(posts(calls, "signups").length, 1);
});

test("moved later on the site while confirming: back to sign-ups, DMs again at the new time", async () => {
  const e = env();
  const siteTourneys = new Map();
  const calls = installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  await cron(e, NOW);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  await cron(e, START - 5 * 60_000);
  const dmCount = () =>
    calls.filter((c) => c.method === "POST" && c.path?.startsWith("/channels/dm-")).length;
  assert.equal(dmCount(), 1);

  const later = START + 60 * 60_000;
  t.startsAt = new Date(later).toISOString();
  await cron(e, START - 5 * 60_000 + 5 * 60_000); // the next sync, at the old start: no list
  assert.equal(
    calls.some((c) => c.method === "DELETE"),
    false,
  );
  assert.match(
    calls.filter((c) => c.method === "PATCH").at(-1).body.embeds[0].fields[0].value,
    new RegExp(`<t:${later / 1000}:f>`),
  );
  await cron(e, later - 5 * 60_000);
  assert.equal(dmCount(), 2);
});

test("a site error never cancels a tourney, and past ones aren't posted", async () => {
  const e = env();
  const siteTourneys = new Map();
  let calls = installFetch({ siteTourneys });
  siteTourney(siteTourneys, { startsAt: new Date(NOW - 60_000).toISOString() });
  const t = siteTourney(siteTourneys);
  await cron(e, NOW);
  assert.equal(posts(calls, "signups").length, 1);
  calls = installFetch({ siteTourneys, siteDown: true });
  await cron(e, NOW + 5 * 60_000);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  installFetch({ siteTourneys });
  assert.ok(
    (await e.DB.prepare("SELECT phase FROM tournaments WHERE id = ?").bind(t.id).first()).phase ===
      "open",
  );
});

test("no tourney channel set: nothing is posted", async () => {
  const e = env({ TOURNEY_CHANNEL_ID: "" });
  const siteTourneys = new Map();
  const calls = installFetch({ siteTourneys });
  siteTourney(siteTourneys);
  await cron(e, NOW);
  assert.equal(calls.filter((c) => c.site && c.path.startsWith("/api/tourneys")).length, 0);
});

test("a long list is split under 2,000 characters", () => {
  const ids = Array.from(
    { length: 120 },
    (_, i) => `1234567890123456${String(i).padStart(3, "0")}`,
  );
  const messages = listMessages({ name: "EU FFA Tournament" }, ids);
  assert.ok(messages.length > 1);
  assert.ok(messages.every((m) => m.length <= 2000));
  assert.equal(messages.join("\n").match(/<@/g).length, 120);
  assert.match(messages.at(-1), /Hosts: split the lobbies/);
  assert.deepEqual(listMessages({ name: "X" }, []), [
    "📋 **X** · **0 confirmed players**\nNobody confirmed, so this tournament has no players.",
  ]);
});

test("standings past Discord's embed limits are cut, saying how many lobbies are left out", () => {
  const site = new Site(ENV);
  const standings = Array.from({ length: 12 }, (_, i) => ({
    place: i + 1,
    name: `A_Very_Long_Player_Name_${i}`.padEnd(40, "x"),
    wins: 3,
    kills: 10,
  }));
  const lobbies = Array.from({ length: 30 }, (_, i) => ({
    label: i === 0 ? "" : `Lobby ${i + 1}`,
    verified: true,
    standings,
  }));
  const embed = resultsMessage(site, { id: 7, name: "EU FFA", status: "done", lobbies }).embeds[0];
  const size =
    embed.title.length +
    embed.description.length +
    embed.footer.text.length +
    embed.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
  assert.ok(size <= 6000, `embed is ${size} characters`);
  assert.ok(embed.fields.length < 25);
  assert.ok(embed.fields.every((f) => f.name && f.value && f.value.length <= 1024));
  assert.equal(embed.fields[0].name, "Lobby 1 · ✅ verified");
  assert.equal(
    embed.description,
    `…and ${30 - embed.fields.length} more lobbies: open the tourney on genjiball.us for all the standings.`,
  );
  // A few lobbies: all of them, no line.
  const small = resultsMessage(site, {
    id: 7,
    name: "EU FFA",
    status: "done",
    lobbies: lobbies.slice(1, 3),
  }).embeds[0];
  assert.equal(small.fields.length, 2);
  assert.equal(small.description, undefined);
});

test("a list the run can't send whole waits for the next run, and is posted once", async () => {
  const e = env();
  const siteTourneys = new Map();
  // Every list message is rate limited once: each costs two requests.
  let tries = 0;
  const rateLimited = ({ method, path }) =>
    method === "POST" && path === "/channels/signups/messages" && ++tries % 2 === 1 && 429;
  let limit = false;
  const calls = installFetch({ siteTourneys, discordDown: (c) => limit && rateLimited(c) });
  const t = siteTourney(siteTourneys);
  await cron(e, NOW);
  // 180 confirmed players: three list messages.
  for (let i = 0; i < 180; i++) {
    e.DB.raw
      .prepare(
        "INSERT INTO entrants (tournament_id, user_id, name, registered_at, confirmed) VALUES (?, ?, 'x', ?, 1)",
      )
      .run(t.id, `1234567890123456${String(i).padStart(3, "0")}`, i);
  }
  e.DB.raw.prepare("UPDATE tournaments SET phase = 'confirming' WHERE id = ?").run(t.id);
  assert.equal(listMessages(t, Array(180).fill("1234567890123456789")).length, 3);

  // Five requests left: the last look at the site, then four, not enough for three messages and their retries.
  limit = true;
  const discord = new Discord(e, 5);
  const site = new Site(e);
  await runTournaments(e, discord, site, () => discord.left - site.calls, START);
  // Every post after the sign-up post is part of the list.
  const lists = () => posts(calls, "signups").length - 1;
  assert.equal(lists(), 0);
  await cron(e, START + 60_000);
  // Three messages, each tried twice.
  assert.equal(lists(), 6);
  assert.equal(
    (await e.DB.prepare("SELECT phase FROM tournaments WHERE id = ?").bind(t.id).first()).phase,
    "started",
  );
});

test("a list cut off halfway carries on where it stopped, and a channel without access is tried again", async () => {
  const e = env();
  const siteTourneys = new Map();
  let failNext = 0;
  let noAccess = false;
  const listPost = ({ method, path }) => method === "POST" && path === "/channels/signups/messages";
  // The third list message fails once (a 500: a POST isn't retried); or every post is refused (404).
  const calls = installFetch({
    siteTourneys,
    discordDown: (c) => listPost(c) && (noAccess ? 404 : failNext > 0 && --failNext === 0),
  });
  const t = siteTourney(siteTourneys);
  await cron(e, NOW);
  for (let i = 0; i < 180; i++) {
    e.DB.raw
      .prepare(
        "INSERT INTO entrants (tournament_id, user_id, name, registered_at, confirmed) VALUES (?, ?, 'x', ?, 1)",
      )
      .run(t.id, `1234567890123456${String(i).padStart(3, "0")}`, i);
  }
  e.DB.raw.prepare("UPDATE tournaments SET phase = 'confirming' WHERE id = ?").run(t.id);
  failNext = 3;
  await cron(e, START);
  await cron(e, START + 60_000);
  const [m1, m2, m3, again] = posts(calls, "signups")
    .slice(1)
    .map((p) => p.body.content);
  assert.equal(m3, again);
  assert.deepEqual(
    [m1, m2, m3],
    listMessages(
      t,
      Array.from({ length: 180 }, (_, i) => `1234567890123456${String(i).padStart(3, "0")}`),
    ),
  );
  assert.equal(posts(calls, "signups").length, 5);
  // The list's id is its first message's, for the standings to answer.
  const row = await e.DB.prepare(
    "SELECT phase, list_message_id, list_pending FROM tournaments WHERE id = ?",
  )
    .bind(t.id)
    .first();
  assert.deepEqual({ ...row }, { phase: "started", list_message_id: "5001", list_pending: null });

  // No access to the channel at the start: tried again next minute, then posted.
  const u = siteTourney(siteTourneys, { name: "EU FFA 2" });
  await cron(e, NOW + 5 * 60_000);
  await send(e, press(`gr:reg:${u.id}`, player("p1")));
  e.DB.raw.prepare("UPDATE entrants SET confirmed = 1 WHERE tournament_id = ?").run(u.id);
  e.DB.raw.prepare("UPDATE tournaments SET phase = 'confirming' WHERE id = ?").run(u.id);
  noAccess = true;
  await cron(e, START);
  assert.equal(
    (await e.DB.prepare("SELECT phase FROM tournaments WHERE id = ?").bind(u.id).first()).phase,
    "confirming",
  );
  noAccess = false;
  await cron(e, START + 2 * 60_000);
  assert.match(posts(calls, "signups").at(-1).body.content, /EU FFA 2.*\n1\. <@p1>/);
  assert.equal(
    (await e.DB.prepare("SELECT phase FROM tournaments WHERE id = ?").bind(u.id).first()).phase,
    "started",
  );
});

test("a list the bot can't post for an hour is given up", async () => {
  const e = env();
  const siteTourneys = new Map();
  installFetch({
    siteTourneys,
    discordDown: ({ method, path }) =>
      method === "POST" && path === "/channels/signups/messages" && 404,
  });
  const t = siteTourney(siteTourneys);
  e.DB.raw
    .prepare(
      "INSERT INTO tournaments (id, region, name, starts_at, channel_id, phase, created_by, created_at) VALUES (?, 'eu', 'EU FFA Tournament', ?, 'signups', 'confirming', 'site', 0)",
    )
    .run(t.id, START / 1000);
  await cron(e, START + 30 * 60_000);
  assert.equal(
    (await e.DB.prepare("SELECT phase FROM tournaments WHERE id = ?").bind(t.id).first()).phase,
    "confirming",
  );
  await cron(e, START + 61 * 60_000);
  assert.equal(
    (await e.DB.prepare("SELECT phase FROM tournaments WHERE id = ?").bind(t.id).first()).phase,
    "started",
  );
});

test("tourneys waiting for their standings don't hold up a starting one", async () => {
  const e = env();
  const siteTourneys = new Map();
  const calls = installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  await cron(e, NOW);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  // Five earlier tourneys, started, their standings not on the site yet.
  for (let id = 1; id <= 5; id++) {
    e.DB.raw
      .prepare(
        "INSERT INTO tournaments (id, region, name, starts_at, channel_id, phase, created_by, created_at) VALUES (?, 'eu', 'Old', ?, 'signups', 'started', 'site', 0)",
      )
      .run(id, START / 1000 - id * 3600);
  }
  await cron(e, START - 5 * 60_000);
  assert.deepEqual(
    calls
      .filter((c) => c.method === "POST" && c.path?.startsWith("/channels/dm-"))
      .map((c) => c.path),
    ["/channels/dm-p1/messages"],
  );
});

test("a DM error stops the run, but nobody gets their DM twice", async () => {
  const e = env();
  const siteTourneys = new Map();
  const calls = installFetch({
    siteTourneys,
    discordDown: ({ method, path }) => method === "POST" && path === "/channels/dm-p2/messages",
  });
  const t = siteTourney(siteTourneys);
  await cron(e, NOW);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  await cron(e, NOW + 60_000);
  await send(e, press(`gr:reg:${t.id}`, player("p2")));
  await cron(e, START - 5 * 60_000);
  await cron(e, START - 4 * 60_000);
  assert.equal(
    calls.filter((c) => c.method === "POST" && c.path === "/channels/dm-p1/messages").length,
    1,
  );
});

test("one tourney's error doesn't hold up another's DMs", async () => {
  const e = env();
  const siteTourneys = new Map();
  // p1's DM fails with a 500: that tourney's step throws.
  const calls = installFetch({
    siteTourneys,
    discordDown: ({ method, path }) => method === "POST" && path === "/channels/dm-p1/messages",
  });
  const first = siteTourney(siteTourneys, { startsAt: new Date(START - 60_000).toISOString() });
  const second = siteTourney(siteTourneys, { name: "EU FFA 2" });
  await cron(e, NOW);
  await send(e, press(`gr:reg:${first.id}`, player("p1")));
  await send(e, press(`gr:reg:${second.id}`, player("p2")));
  await cron(e, START - 5 * 60_000);
  assert.equal(
    calls.filter((c) => c.method === "POST" && c.path === "/channels/dm-p2/messages").length,
    1,
  );
});

test("a site error in one region's sync doesn't hold up the other's", async () => {
  const e = env();
  const siteTourneys = new Map();
  const calls = installFetch({
    siteTourneys,
    siteDown: (url) => url.pathname === "/api/tourneys" && url.searchParams.get("region") === "eu",
  });
  siteTourney(siteTourneys);
  siteTourney(siteTourneys, { name: "NA FFA", region: "na" });
  await cron(e, NOW);
  assert.deepEqual(
    posts(calls, "signups").map((p) => p.body.embeds[0].title),
    ["🏆 NA FFA"],
  );
});

test("Register while confirming says whether the Confirm DM went out or the DMs are closed", async () => {
  const e = env();
  const siteTourneys = new Map();
  installFetch({ siteTourneys, closedDms: new Set(["p3"]) });
  const t = siteTourney(siteTourneys);
  await cron(e, NOW);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  await send(e, press(`gr:reg:${t.id}`, player("p3")));
  await cron(e, START - 5 * 60_000);
  assert.match(
    (await send(e, press(`gr:reg:${t.id}`, player("p1")))).data.content,
    /press \*\*Confirm\*\* in the DM I sent you/,
  );
  const closed = (await send(e, press(`gr:reg:${t.id}`, player("p3")))).data.content;
  assert.match(closed, /couldn't DM you the \*\*Confirm\*\* button .* so you aren't on the list/);
  assert.doesNotMatch(closed, /in the DM I sent you/);
});

test("deleted on the site just before the start: cancelled, no list", async () => {
  const e = env();
  const siteTourneys = new Map();
  const calls = installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  await cron(e, NOW);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  await cron(e, START - 5 * 60_000);
  siteTourneys.delete(t.id);
  await cron(e, START);
  assert.equal(posts(calls, "signups").length, 1);
  assert.match(
    calls.filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/signups/")).at(-1).body
      .embeds[0].title,
    /Cancelled/,
  );
});

test("a post refresh after a button shows the tourney as it is by then", async () => {
  const e = env();
  const siteTourneys = new Map();
  const calls = installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  await cron(e, NOW);
  const edits = () =>
    calls.filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/signups/"));

  // Moved by the cron before the refresh runs: the post shows the new time.
  const first = await signup(
    e,
    new Site(e),
    new Discord(e),
    press(`gr:reg:${t.id}`, player("p1")),
    "reg",
    t.id,
    NOW,
  );
  e.DB.raw.prepare("UPDATE tournaments SET starts_at = starts_at + 3600 WHERE id = ?").run(t.id);
  await first.refresh();
  assert.match(
    edits().at(-1).body.embeds[0].fields[0].value,
    new RegExp(`<t:${START / 1000 + 3600}:f>`),
  );

  // Cancelled before the refresh runs: the crossed-out post stays, no buttons come back.
  const second = await signup(
    e,
    new Site(e),
    new Discord(e),
    press(`gr:reg:${t.id}`, player("p2")),
    "reg",
    t.id,
    NOW,
  );
  e.DB.raw.prepare("UPDATE tournaments SET phase = 'cancelled' WHERE id = ?").run(t.id);
  const before = edits().length;
  await second.refresh();
  assert.equal(edits().length, before);
});

// ---------- one sign-up list with the site (SITE_TOKEN) ----------

const form = (id, value, member) => ({
  type: 5,
  member,
  data: {
    custom_id: `gr:ign:${id}`,
    components: [{ type: 1, components: [{ type: 4, custom_id: "ign", value }] }],
  },
});
const postEdits = (calls) =>
  calls.filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/signups/messages/"));
const shownCount = (calls) =>
  /\*\*(\d+)\*\*/.exec(JSON.stringify(postEdits(calls).at(-1).body.embeds[0].fields))?.[1];

test("with SITE_TOKEN, Discord and the site share one sign-up list", async () => {
  const e = env({ SITE_TOKEN: "site-token" });
  const siteTourneys = new Map();
  const siteSignups = new Map();
  const calls = installFetch({ siteTourneys, siteSignups });
  const { id } = siteTourney(siteTourneys);
  // Names typed on the tourney's page.
  siteSignups.set(id, [
    { name: "Ada", discordUserId: null, signedUpAt: "2026-10-06T09:00:00Z" },
    { name: "Zed", discordUserId: null, signedUpAt: "2026-10-06T09:01:00Z" },
  ]);

  // The post counts the site's sign-ups.
  await cron(e, NOW);
  assert.match(JSON.stringify(posts(calls, "signups")[0].body.embeds[0].fields), /\*\*2\*\*/);

  // Register asks for the in-game name, the server name filled in.
  const asked = await send(e, press(`gr:reg:${id}`, player("p1")));
  assert.equal(asked.type, 9);
  assert.equal(asked.data.custom_id, `gr:ign:${id}`);
  assert.equal(asked.data.components[0].components[0].value, "Player p1");
  assert.equal(calls.filter((c) => c.site && c.method !== "GET").length, 0);

  // The form signs them up on the site, with their Discord user.
  assert.equal((await send(e, form(id, "  Kenzo ", player("p1")))).type, 5);
  assert.match(lastOriginal(calls).content, /You're registered for \*\*EU FFA Tournament\*\*/);
  const write = calls.filter((c) => c.site && c.method === "POST").at(-1);
  assert.equal(write.auth, "Bearer site-token");
  assert.deepEqual(write.body, { signups: [{ discordUserId: "p1", name: "Kenzo" }] });
  assert.equal(shownCount(calls), "3");

  // A name typed on the page is the same player: p2 takes Ada's sign-up.
  await send(e, form(id, "ada", player("p2")));
  assert.match(
    lastOriginal(calls).content,
    /registered for \*\*EU FFA Tournament\*\* as \*\*Ada\*\*/,
  );
  assert.equal(shownCount(calls), "3");
  // Another Discord user's name is theirs.
  await send(e, form(id, "KENZO", player("p3")));
  assert.match(
    lastOriginal(calls).content,
    /Someone else on Discord signed up .* as \*\*KENZO\*\*/,
  );
  assert.equal(
    await e.DB.prepare("SELECT COUNT(*) AS n FROM entrants WHERE user_id = 'p3'")
      .first()
      .then((r) => r.n),
    0,
  );
  // Registered already: no form.
  assert.match(
    (await send(e, press(`gr:reg:${id}`, player("p1")))).data.content,
    /already registered/,
  );

  // Who's signed up: the site's list.
  const editsBefore = postEdits(calls).length;
  await send(e, press(`gr:who:${id}`, player("p9")));
  assert.equal(
    lastOriginal(calls).content,
    "**3 signed up**\n1. Ada\n2. Zed · on the site\n3. Kenzo",
  );
  // Nothing changed, so the post isn't edited.
  await send(e, press(`gr:unreg:${id}`, player("p9")));
  assert.match(lastOriginal(calls).content, /weren't registered/);
  assert.equal(postEdits(calls).length, editsBefore);

  // A name signed up on the page meanwhile: the post follows on the sync.
  siteSignups
    .get(id)
    .push({ name: "Late", discordUserId: null, signedUpAt: "2026-10-06T11:00:00Z" });
  await cron(e, NOW + 5 * 60_000);
  assert.equal(shownCount(calls), "4");

  // Unregister takes them off the site too.
  await send(e, form(id, "Tidal", player("p4")));
  await send(e, press(`gr:unreg:${id}`, player("p4")));
  assert.match(lastOriginal(calls).content, /no longer registered/);
  assert.ok(!siteSignups.get(id).some((s) => s.name === "Tidal"));
  assert.equal(shownCount(calls), "4");

  // An admin removes Ada (p2) on the site: no DM for them.
  siteSignups.get(id)[0].removed = true;
  await cron(e, START - 5 * 60_000);
  const dms = calls.filter((c) => c.method === "POST" && c.path?.startsWith("/channels/dm-"));
  assert.deepEqual(
    dms.map((c) => c.path),
    ["/channels/dm-p1/messages"],
  );

  // The list: the confirmed Discord players, and apart, who signed up only on the site.
  await send(e, dmPress(`gr:conf:${id}`, "p1"));
  await cron(e, START);
  assert.equal(
    posts(calls, "signups").at(-1).body.content,
    "📋 **EU FFA Tournament** · **1 confirmed player**\n1. <@p1>\n\nAlso signed up on the site, not on Discord (they couldn't confirm):\n- Zed\n- Late\n\nHosts: split the lobbies from this list.",
  );
});

test("registrations from before SITE_TOKEN are sent to the site on the sync", async () => {
  const siteTourneys = new Map();
  const siteSignups = new Map();
  const calls = installFetch({ siteTourneys, siteSignups });
  const { id } = siteTourney(siteTourneys);
  siteSignups.set(id, [
    { name: "Fealthy", discordUserId: null, signedUpAt: "2026-10-06T09:00:00Z" },
  ]);
  const e = env();
  await cron(e, NOW);
  await send(e, press(`gr:reg:${id}`, player("p1", "Fealthy")));
  await send(e, press(`gr:reg:${id}`, player("p2", "Toasty (Toasty#22134)")));
  assert.equal(siteSignups.get(id).length, 1);

  // The token is set: the next sync sends both, under their server names. Fealthy is the same player.
  const synced = { ...e, SITE_TOKEN: "site-token" };
  await cron(synced, NOW + 5 * 60_000);
  assert.deepEqual(
    siteSignups.get(id).map((s) => [s.name, s.discordUserId]),
    [
      ["Fealthy", "p1"],
      ["Toasty (Toasty#22134)", "p2"],
    ],
  );
  const { results } = await e.DB.prepare(
    "SELECT user_id, on_site FROM entrants ORDER BY user_id",
  ).all();
  assert.deepEqual(
    results.map((r) => [r.user_id, r.on_site]),
    [
      ["p1", 1],
      ["p2", 1],
    ],
  );
  assert.equal(shownCount(calls), "2");
  // Nothing is sent twice.
  const writes = () => calls.filter((c) => c.site && c.method === "POST").length;
  const before = writes();
  await cron(synced, NOW + 10 * 60_000);
  assert.equal(writes(), before);
});

test("a player whose name the site refused can register again under another", async () => {
  const siteTourneys = new Map();
  const siteSignups = new Map();
  const calls = installFetch({ siteTourneys, siteSignups });
  const { id } = siteTourney(siteTourneys);
  siteSignups.set(id, [{ name: "Kenzo", discordUserId: "p7", signedUpAt: "2026-10-06T09:00:00Z" }]);
  const e = env();
  await cron(e, NOW);
  await send(e, press(`gr:reg:${id}`, player("p1", "Kenzo")));

  // Another Discord user has Kenzo on the site: p1 stays registered here, off the site's list.
  const synced = { ...e, SITE_TOKEN: "site-token" };
  await cron(synced, NOW + 5 * 60_000);
  const row = () => e.DB.prepare("SELECT name, on_site FROM entrants WHERE user_id = 'p1'").first();
  assert.equal((await row()).on_site, 2);

  // Register asks for a name again, and the form puts them on the site's list.
  assert.equal((await send(synced, press(`gr:reg:${id}`, player("p1", "Kenzo")))).type, 9);
  await send(synced, form(id, "Kenzo2", player("p1")));
  assert.match(lastOriginal(calls).content, /You're registered for/);
  assert.deepEqual({ ...(await row()) }, { name: "Kenzo2", on_site: 1 });
  assert.ok(siteSignups.get(id).some((s) => s.name === "Kenzo2" && s.discordUserId === "p1"));
});

test("a post edit that failed is made again on the next sync", async () => {
  const e = env({ SITE_TOKEN: "site-token" });
  const siteTourneys = new Map();
  const siteSignups = new Map();
  let down = false;
  const calls = installFetch({
    siteTourneys,
    siteSignups,
    discordDown: ({ method }) => down && method === "PATCH",
  });
  const { id } = siteTourney(siteTourneys);
  await cron(e, NOW);
  siteSignups.set(id, [{ name: "Late", discordUserId: null, signedUpAt: "2026-10-06T11:00:00Z" }]);
  down = true;
  await cron(e, NOW + 5 * 60_000);
  assert.equal(postEdits(calls).length, 1);
  down = false;
  await cron(e, NOW + 10 * 60_000);
  assert.equal(postEdits(calls).length, 2);
  assert.equal(shownCount(calls), "1");
});

// ---------- tournament results ----------

const RESULT_PLAYERS = [
  {
    id: 2,
    name: "MauMau",
    roundWins: 7,
    kills: 31,
    place: 2,
    ratingBefore: 1962,
    ratingAfter: 2004,
  },
  {
    id: 1,
    name: "DrunkenWiz",
    roundWins: 11,
    kills: 38,
    place: 1,
    ratingBefore: 2043,
    ratingAfter: 2131,
  },
  {
    id: 3,
    name: "Anubis",
    roundWins: 1,
    kills: 12,
    place: 3,
    ratingBefore: 1736,
    ratingAfter: 1689,
  },
  {
    id: 4,
    name: "New_Guy",
    roundWins: 0,
    kills: 2,
    place: 4,
    ratingBefore: null,
    ratingAfter: 1012,
  },
];
const wins = (n) => Array.from({ length: n }, () => ({ result: "WIN" }));
const tourneyMatch = (fields = {}) => ({
  id: 900,
  region: "eu",
  playedAt: "2026-10-10T19:40:00Z",
  void: false,
  tournament: true,
  tourney: { id: 41, name: "EU FFA Tournament", lobby: "Lobby 1" },
  players: RESULT_PLAYERS,
  rounds: [...wins(19), { result: "NONE" }],
  ...fields,
});
// The feed's own copy of a match: players with ratings, no stats.
const feedCopy = (m) => ({
  ...m,
  players: m.players.map(({ id, name, ratingBefore, ratingAfter }) => ({
    id,
    name,
    ratingBefore,
    ratingAfter,
  })),
});
const RESULTS_MINUTE = Date.UTC(2026, 9, 10, 20, 2); // a :x2 minute, when results are checked

test("the results post: ranked by place, wins, kills and the rating change, no emojis or pings", () => {
  const message = resultsPost(new Site(ENV), tourneyMatch());
  const embed = message.embeds[0];
  assert.equal(embed.title, "EU FFA Tournament · Lobby 1");
  assert.equal(embed.url, "https://genjiball.us/match?id=900");
  assert.equal(embed.color, 0x1c8888);
  assert.equal(
    embed.description,
    "EU · 19 rounds · <t:1791661200:D>\n\n" +
      "`1.` **DrunkenWiz** — 11 wins · 38 kills · 2043 → **2131** **+88**\n" +
      "`2.` **MauMau** — 7 wins · 31 kills · 1962 → **2004** **+42**\n" +
      "`3.` **Anubis** — 1 win · 12 kills · 1736 → **1689** **−47**\n" +
      "`4.` **New\\_Guy** — 0 wins · 2 kills · new → **1012**",
  );
  assert.deepEqual(message.allowed_mentions, { parse: [] });
  assert.doesNotMatch(JSON.stringify(message), /[\u{1F300}-\u{1FAFF}]/u);
});

test("results follow the match feed: posted once rated, edited on a change, deleted when voided", async () => {
  const e = env();
  const feed = { entries: [], details: new Map() };
  const calls = installFetch({ feed });
  const old = tourneyMatch({ id: 800 });
  feed.entries.push({ seq: 1, match: feedCopy(old) });
  feed.details.set(800, old);

  // The first run only takes the cursor: matches from before the bot are never posted.
  await cron(e, RESULTS_MINUTE);
  assert.equal(posts(calls, "results").length, 0);

  // A ranked (not tournament) match and an unrated tournament match: nothing.
  const ranked = tourneyMatch({ id: 901, tournament: false, tourney: null });
  const unrated = tourneyMatch({
    players: RESULT_PLAYERS.map((p) => ({ ...p, ratingBefore: null, ratingAfter: null })),
  });
  feed.entries.push({ seq: 2, match: feedCopy(ranked) }, { seq: 3, match: feedCopy(unrated) });
  feed.details.set(901, ranked);
  feed.details.set(900, unrated);
  await cron(e, RESULTS_MINUTE + 5 * 60_000);
  assert.equal(posts(calls, "results").length, 0);

  // Rated: the feed lists it again, and it's posted.
  const rated = tourneyMatch();
  feed.details.set(900, rated);
  feed.entries.push({ seq: 4, match: feedCopy(rated) });
  await cron(e, RESULTS_MINUTE + 10 * 60_000);
  const [post] = posts(calls, "results");
  assert.match(
    post.body.embeds[0].description,
    /DrunkenWiz\*\* — 11 wins · 38 kills · 2043 → \*\*2131\*\* \*\*\+88\*\*/,
  );

  // Listed again with nothing new: no second post, no edit.
  feed.entries.push({ seq: 5, match: feedCopy(rated) });
  await cron(e, RESULTS_MINUTE + 15 * 60_000);
  assert.equal(posts(calls, "results").length, 1);
  assert.equal(
    calls.filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/results/")).length,
    0,
  );

  // A longer copy changes the numbers: the post is edited.
  const longer = tourneyMatch({
    players: RESULT_PLAYERS.map((p) =>
      p.id === 1 ? { ...p, roundWins: 12, ratingAfter: 2140 } : p,
    ),
  });
  feed.details.set(900, longer);
  feed.entries.push({ seq: 6, match: feedCopy(longer) });
  await cron(e, RESULTS_MINUTE + 20 * 60_000);
  const edit = calls
    .filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/results/"))
    .at(-1);
  assert.match(
    edit.body.embeds[0].description,
    /12 wins · 38 kills · 2043 → \*\*2140\*\* \*\*\+97\*\*/,
  );

  // Voided: the post is deleted.
  feed.entries.push({ seq: 7, match: { ...feedCopy(longer), void: true } });
  await cron(e, RESULTS_MINUTE + 25 * 60_000);
  assert.ok(
    calls.some((c) => c.method === "DELETE" && c.path.startsWith("/channels/results/messages/")),
  );
  assert.equal(posts(calls, "results").length, 1);
});

test("a busy feed is read a page at a time and nothing is skipped", async () => {
  const e = env();
  const feed = { entries: [], details: new Map() };
  const calls = installFetch({ feed });
  await cron(e, RESULTS_MINUTE);
  for (let i = 0; i < 12; i++) {
    const m = tourneyMatch({ id: 1000 + i });
    feed.details.set(m.id, m);
    feed.entries.push({ seq: 10 + i, match: feedCopy(m) });
  }
  await cron(e, RESULTS_MINUTE + 5 * 60_000);
  await cron(e, RESULTS_MINUTE + 10 * 60_000);
  assert.deepEqual(
    posts(calls, "results").map((p) => p.body.embeds[0].url.split("=")[1]),
    Array.from({ length: 12 }, (_, i) => String(1000 + i)),
  );
});

test("a match that keeps failing is skipped after 3 tries; one the site can't answer is kept", async () => {
  const e = env();
  const feed = { entries: [], details: new Map() };
  let detailDown = false;
  const calls = installFetch({
    feed,
    siteDown: (url) => detailDown && url.pathname === "/api/matches/950",
  });
  await cron(e, RESULTS_MINUTE);
  // 950 can't be drawn (a bad answer from the site): it fails the same way every time.
  const bad = tourneyMatch({ id: 950 });
  feed.entries.push(
    { seq: 10, match: feedCopy(bad) },
    { seq: 11, match: feedCopy(tourneyMatch({ id: 951 })) },
  );
  feed.details.set(950, { ...bad, players: 42 });
  feed.details.set(951, tourneyMatch({ id: 951 }));
  const posted = () => posts(calls, "results").map((p) => p.body.embeds[0].url.split("=")[1]);
  await cron(e, RESULTS_MINUTE + 5 * 60_000);
  await cron(e, RESULTS_MINUTE + 10 * 60_000);
  assert.deepEqual(posted(), []);
  await cron(e, RESULTS_MINUTE + 15 * 60_000);
  assert.deepEqual(posted(), ["951"]);
  assert.equal(
    await e.DB.prepare("SELECT 1 FROM bot_state WHERE key = 'match_feed_failure'").first(),
    null,
  );

  // The site failing for a match (a 500): retried every run, never skipped.
  feed.details.set(950, tourneyMatch({ id: 950 }));
  feed.entries.push({ seq: 12, match: feedCopy(bad) });
  detailDown = true;
  for (let i = 4; i <= 8; i++) await cron(e, RESULTS_MINUTE + i * 5 * 60_000);
  assert.deepEqual(posted(), ["951"]);
  detailDown = false;
  await cron(e, RESULTS_MINUTE + 9 * 5 * 60_000);
  assert.deepEqual(posted(), ["951", "950"]);
});

test("the bot routes' answer has the HTTP status, not the body's `status`", async () => {
  const siteTourneys = new Map();
  installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  const site = new Site({ ...ENV, SITE_TOKEN: "site-token" });
  // The sign-ups' body says `status: "scheduled"` (the tourney's).
  assert.equal((await site.signups(t.id)).status, 200);
  assert.equal((await site.signups(999)).status, 404);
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
  const { message } = await renderLeaderboard(new Site(ENV), "asia", 1);
  assert.match(message.content, /I don't know the region \*\*asia\*\*\. Pick EU or NA\./);
  assert.ok(!calls.some((c) => c.site));
  assert.equal((await autocompletePlayers(new Site(ENV), "Fealthy", "asia")).length, 0);
});

test("/gr stats for a player rated only in a region the bot doesn't know: no error", async () => {
  const site = {
    player: async (id, region) => ({
      player: {
        id,
        name: "Kenzo",
        regions: ["asia"],
        rating: region === "asia" ? { rating: 1500, rounds: 10, wins: 4 } : null,
      },
    }),
    history: async () => null,
    stats: async () => null,
    playerUrl: (id, region) => `https://genjiball.us/player?id=${id}&region=${region}`,
  };
  const { embeds } = await renderStats(site, "5");
  assert.equal(embeds[0].title, "Kenzo — ASIA");
});

test("/gr stats: a backtick in a name can't break out of its code span", async () => {
  const site = {
    player: async (id) => ({
      player: {
        id,
        name: "Ken`zo",
        aliases: ["Ken`zo", "Old`*name*"],
        regions: ["eu", "na"],
        rating: { rating: 1500, rounds: 10, wins: 4 },
      },
    }),
    history: async () => null,
    stats: async () => null,
    playerUrl: (id, region) => `https://genjiball.us/player?id=${id}&region=${region}`,
  };
  const { embeds } = await renderStats(site, "5");
  assert.equal(embeds[0].description, "Also known as `Oldˋ*name*`");
  assert.equal(
    embeds[0].fields.at(-1).value,
    "Also ranked in NA: `/gr stats player:Kenˋzo region:na`",
  );
});

// ---------- leaderboard ----------

test("leaderboard: page 2 is titled by its range, and the site's own page size is used", async () => {
  // The site's pages hold 20, not 50: page 2 is the site's page 2.
  const calls = installFetch({ boardPageSize: 20 });
  const { message } = await renderLeaderboard(new Site(ENV), "eu", 2);
  assert.equal(message.embeds[0].title, "🏆 EU Leaderboard — #21–40 by Elo");
  const ranks = message.embeds[0].description
    .split("\n")
    .map((l) => Number(/`\s*(\d+)\.`/.exec(l)[1]));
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
  const { message } = await renderLeaderboard(new Site(ENV), undefined, undefined);
  assert.equal(message.embeds[0].title, "🏆 EU Leaderboard — Top 20 by Elo");
  assert.equal(message.embeds[0].description.split("\n").length, 20);
  assert.match(message.embeds[0].description, /\*\*Fealthy\*\* · 2000 — Grandmaster$/m);
  assert.deepEqual(parseButton("lb:n:na:2"), { region: "na", page: 2 });
  const five = await renderLeaderboard(new Site(ENV), "na", 9);
  assert.equal(five.message.embeds[0].title, "🏆 NA Leaderboard — #81–100 by Elo");
  // EU, NA and the site's leaderboard: no Prev and Next.
  assert.deepEqual(
    five.message.components.map((row) => row.components.map((b) => b.label)),
    [["EU", "NA", "Full leaderboard"]],
  );
  assert.deepEqual(five.message.components[0].components[2], {
    type: 2,
    style: 5,
    label: "Full leaderboard",
    url: "https://genjiball.us/?region=na",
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
  const signature = sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
  const request = new Request("https://bot.example/interactions", {
    method: "POST",
    headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp },
    body,
  });
  const res = await worker.fetch(
    request,
    { ...ENV, DISCORD_PUBLIC_KEY: PUBLIC_KEY_HEX, DB: fakeD1() },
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
  globalThis.fetch = (input, init) =>
    new Promise((_, reject) => {
      const alive = setInterval(() => {}, 1000);
      init.signal.addEventListener("abort", () => {
        clearInterval(alive);
        reject(init.signal.reason);
      });
    });
}

test("a site that doesn't answer in time fails like a site error, and autocomplete shows nothing", async () => {
  hangingFetch();
  const site = new Site(ENV, { timeoutMs: 20 });
  await assert.rejects(
    site.get("/api/players/1"),
    /didn't answer for \/api\/players\/1 within 0.02 s/,
  );
  assert.deepEqual(await autocompletePlayers(site, "Fealthy"), []);
  assert.equal(new Site({ ...ENV, SITE_TIMEOUT_SECONDS: "8" }).timeoutMs, 8000);
  assert.equal(new Site(ENV).timeoutMs, 5000);
});

/** Discord answering each call with the next of `answers` (`{ status, body, headers }`), then 200. */
function discordAnswers(answers) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    calls.push({ method: init.method, url: String(input) });
    const a = answers.shift() ?? { status: 200, body: { id: "1" } };
    return new Response(JSON.stringify(a.body ?? {}), {
      status: a.status,
      headers: { "Content-Type": "application/json", ...a.headers },
    });
  };
  return calls;
}

test("a rate limit longer than the bot waits is thrown at once, not retried too early", async () => {
  const calls = discordAnswers([
    { status: 429, body: { message: "You are being rate limited.", retry_after: 30 } },
  ]);
  const discord = new Discord(ENV, 10);
  await assert.rejects(discord.sendMessage("chan1", { content: "hi" }), (e) => e.status === 429);
  assert.equal(calls.length, 1);
  // A route's limit: the run goes on with other calls.
  assert.equal(discord.left, 9);
});

test("the Retry-After header counts when the body has no retry_after", async () => {
  const calls = discordAnswers([{ status: 429, body: {}, headers: { "Retry-After": "60" } }]);
  await assert.rejects(
    new Discord(ENV).sendMessage("chan1", { content: "hi" }),
    (e) => e.status === 429,
  );
  assert.equal(calls.length, 1);
});

test("a global rate limit stops the rest of the run after its retry", async () => {
  const calls = discordAnswers([{ status: 429, body: { retry_after: 0, global: true } }]);
  const discord = new Discord(ENV, 10);
  assert.deepEqual(await discord.sendMessage("chan1", { content: "hi" }), { id: "1" });
  assert.equal(calls.length, 2);
  assert.equal(discord.left, 0);
  await assert.rejects(discord.sendMessage("chan1", { content: "again" }), /out of request budget/);
});

test("Discord briefly down: an edit is retried once, a new message isn't (it may have been posted)", async () => {
  let calls = discordAnswers([{ status: 503 }]);
  assert.deepEqual(await new Discord(ENV).editMessage("chan1", "m1", { content: "hi" }), {
    id: "1",
  });
  assert.equal(calls.length, 2);
  calls = discordAnswers([{ status: 503 }]);
  await assert.rejects(
    new Discord(ENV).sendMessage("chan1", { content: "hi" }),
    (e) => e.status === 503,
  );
  assert.equal(calls.length, 1);
});

// ---------- fewer reads on the site ----------

const siteReads = (calls, prefix) =>
  calls.filter((c) => c.site && c.path.startsWith(prefix)).length;

test("player answers are cached for a minute: asking again, or typing a name in another case, costs no site read", async () => {
  const calls = installFetch();
  const e = env();
  await send(e, gr("stats", null, [opt("player", "1")]));
  const first = calls.filter((c) => c.site).length;
  await send(e, gr("stats", null, [opt("player", "1")]));
  assert.equal(calls.filter((c) => c.site).length, first);

  const site = new Site(ENV);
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
  await cron(e, NOW);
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
  await cron(e, NOW);
  assert.equal(siteReads(calls, "/api/leaderboard"), 1);
  assert.equal(
    calls.filter((c) => c.method === "PATCH" && /^\/channels\/c\d\//.test(c.path)).length,
    0,
  );
  // The boards stay: tried again on the next refresh.
  assert.equal((await e.DB.prepare("SELECT COUNT(*) AS n FROM boards").first()).n, 3);
});
