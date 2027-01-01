import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Discord } from "../src/discord.ts";
import { Site } from "../src/site.ts";
import { listMessages, resultsMessage } from "../src/tourney-messages.ts";
import { signup } from "../src/tourney-signup.ts";
import { runTournaments } from "../src/tournament.ts";
import {
  type FakeTourney,
  type TestEnv,
  fakeBrowser,
  installFetch,
  on,
  sent,
  staff,
  testEnv,
} from "./helpers.ts";
import { parseInteraction } from "../src/interaction.ts";
import {
  cron,
  dmPress,
  env,
  gr,
  lastOriginal,
  nowMs,
  player,
  posts,
  press,
  send,
  siteTourney,
  startMs,
} from "./worker.ts";

// ---------- the whole tournament ----------

test("a tourney made on the site, from its sign-up post to the final list", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys, closedDms: new Set(["p3"]) });
  const { id } = siteTourney(siteTourneys);

  // The bot never changes the site.
  const siteWrites = () => calls.filter((c) => c.site && c.method !== "GET");

  // The sync (every 5 minutes) posts it once, in the sign-ups channel, with no pings.
  await cron(e, nowMs + 60_000); // minute 1: no sync
  assert.equal(posts(calls, "signups").length, 0);
  await cron(e, nowMs + 5 * 60_000);
  await cron(e, nowMs + 10 * 60_000);
  const [post, ...more] = posts(calls, "signups");
  assert.equal(more.length, 0);
  assert.equal(post.body.content, "");
  assert.deepEqual(post.body.allowed_mentions, { parse: [] });
  assert.equal(post.body.embeds[0].title, "🏆 EU FFA Tournament");
  assert.equal(post.body.embeds[0].url, `https://ranked.genjiball.us/tourney?id=${id}`);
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
  assert.match(JSON.stringify(edits.slice(-1)[0].body.embeds[0].fields), /\*\*3\*\*/);

  // An admin renames it on the site: the post follows on the next sync.
  on(siteTourneys, id).name = "EU Halloween Cup";
  await cron(e, nowMs + 15 * 60_000);
  assert.match(
    calls.filter((c) => c.method === "PATCH").slice(-1)[0].body.embeds[0].title,
    /EU Halloween Cup/,
  );

  // 6 minutes before: nothing yet. 5 minutes before: Confirm DMs. p3 has DMs closed.
  await cron(e, startMs - 6 * 60_000);
  assert.equal(calls.filter((c) => c.path?.startsWith("/channels/dm-")).length, 0);
  await cron(e, startMs - 5 * 60_000);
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
    JSON.stringify(calls.filter((c) => c.method === "PATCH").slice(-1)[0].body),
    /confirming now/,
  );

  // Nobody gets a second DM on the next run.
  await cron(e, startMs - 4 * 60_000);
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
    .slice(-1)[0];
  assert.deepEqual(
    lastEdit.body.embeds[0].fields.find((f) => f.name === "✅ Confirmed")?.value,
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
  await cron(e, startMs);
  assert.ok(
    calls.some((c) => c.method === "DELETE" && c.path.startsWith("/channels/signups/messages/")),
  );
  const list = posts(calls, "signups").slice(-1)[0].body;
  assert.equal(
    list.content,
    "📋 **EU Halloween Cup** · **2 confirmed players**\n1. <@p1>\n2. <@p5>\n\nHosts: split the lobbies from this list.",
  );
  assert.deepEqual(list.allowed_mentions, { parse: [] });

  // Too late to confirm or register now, and the sync doesn't post it again.
  assert.match((await send(e, dmPress(`gr:conf:${id}`, "p2"))).data.content, /Too late/);
  assert.match((await send(e, press(`gr:reg:${id}`, player("p6")))).data.content, /closed/);
  const before = posts(calls, "signups").length;
  await cron(e, startMs + 5 * 60_000);
  assert.equal(posts(calls, "signups").length, before);

  // Standings, once an admin marks it done on the site (checked every 10 minutes).
  Object.assign(on(siteTourneys, id), {
    status: "done",
    lobbies: [
      {
        label: "Lobby 1",
        verified: true,
        standings: [{ place: 1, name: "Fealthy", wins: 12, kills: 40 }],
      },
    ],
  });
  await cron(e, startMs + 60 * 60_000);
  assert.match(posts(calls, "signups").slice(-1)[0].body.embeds[0].title, /standings/);
  await cron(e, startMs + 70 * 60_000);
  assert.equal(
    posts(calls, "signups").filter((p) => p.body.embeds?.[0]?.title?.includes("standings")).length,
    1,
  );
  assert.deepEqual(siteWrites(), []);
});

/** A tourney that started an hour ago, marked done on the site now. */
async function finishedTourney(e: TestEnv, siteTourneys: Map<number, FakeTourney>) {
  const t = siteTourney(siteTourneys, { name: "EU #FFA 002" });
  await cron(e, nowMs);
  await cron(e, startMs);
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
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys });
  const t = await finishedTourney(e, siteTourneys);
  await cron(e, startMs + 60 * 60_000);
  const url = `https://ranked.genjiball.us/tourney?id=${t.id}`;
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
  assert.match(posts(calls, "signups").slice(-1)[0].body.embeds[0].title, /standings/);
  await cron(e, startMs + 70 * 60_000);
  assert.equal(posts(calls, "tourney-results").length, 1);
  assert.equal(browser.shots.length, 1);
});

test("no picture when the browser fails: the embed goes without it", async () => {
  const e = env({ BROWSER: fakeBrowser({ down: true }) });
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys });
  const t = await finishedTourney(e, siteTourneys);
  const error = mock.method(console, "error", () => {});
  await cron(e, startMs + 60 * 60_000);
  error.mock.restore();
  const [post] = posts(calls, "tourney-results");
  assert.equal(post.files, undefined);
  assert.equal(post.body.embeds[0].description, `https://ranked.genjiball.us/tourney?id=${t.id}`);
  assert.equal(post.body.embeds[0].image, undefined);
});

test("a finished tourney with no tourney results channel: no picture taken", async () => {
  const browser = fakeBrowser();
  const e = env({ BROWSER: browser, TOURNEY_RESULTS_CHANNEL_ID: "" });
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys });
  await finishedTourney(e, siteTourneys);
  await cron(e, startMs + 60 * 60_000);
  assert.equal(browser.shots.length, 0);
  assert.equal(posts(calls, "tourney-results").length, 0);
});

test("a new sign-up channel: the open sign-up moves there with its registrations, and its list follows", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  await cron(e, nowMs);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  const old = posts(calls, "signups")[0];
  e.TOURNEY_CHANNEL_ID = "new-signups";
  await cron(e, nowMs + 5 * 60_000);
  const [moved] = posts(calls, "new-signups");
  assert.equal(moved.body.embeds[0].fields.find((f) => f.name === "👥 Signed up")?.value, "**1**");
  assert.ok(
    calls.some((c) => c.method === "DELETE" && c.path.startsWith("/channels/signups/messages/")),
  );
  // Moved once; the old channel gets nothing more.
  await cron(e, nowMs + 10 * 60_000);
  assert.equal(posts(calls, "new-signups").length, 1);
  await cron(e, startMs);
  assert.match(posts(calls, "new-signups").slice(-1)[0].body.content, /confirmed players/);
  assert.deepEqual(posts(calls, "signups"), [old]);
});

test("/gr results: staff post an older finished tourney's picture by hand", async () => {
  const browser = fakeBrowser();
  const e = env({ BROWSER: browser });
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys });
  const done = siteTourney(siteTourneys, { name: "EU #FFA 001", status: "done" });
  const later = siteTourney(siteTourneys, { name: "EU #FFA 004" });
  const results = (id: number, member: object = staff) =>
    send(e, { ...gr("results", null, [{ type: 4, name: "tourney", value: id }]), member });

  assert.match((await results(done.id, player("p1"))).data.content, /Only \*\*Staff\*\*/);
  const answer = await results(done.id);
  assert.equal(answer.data.flags, 64);
  assert.equal(lastOriginal(calls).content, "Posted **EU \\#FFA 001** in <#tourney-results>.");
  const [post] = posts(calls, "tourney-results");
  assert.equal(post.body.embeds[0].image?.url, `attachment://tourney-${done.id}.png`);
  assert.equal(browser.shots[0].url, `https://ranked.genjiball.us/tourney?id=${done.id}`);

  await results(later.id);
  assert.match(lastOriginal(calls).content, /isn't done yet/);
  await results(999);
  assert.equal(lastOriginal(calls).content, "There's no tourney #999 on the site.");
  assert.equal(posts(calls, "tourney-results").length, 1);
});

test("cancelled on the site: the post is crossed out, no DMs or list", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  await cron(e, nowMs);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  t.status = "cancelled";
  await cron(e, nowMs + 5 * 60_000);
  const edit = calls
    .filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/signups/"))
    .slice(-1)[0].body;
  assert.match(edit.embeds[0].title, /Cancelled/);
  assert.deepEqual(edit.components, []);
  assert.match((await send(e, press(`gr:reg:${t.id}`, player("p2")))).data.content, /cancelled/);
  await cron(e, startMs - 5 * 60_000);
  await cron(e, startMs);
  assert.equal(calls.filter((c) => c.path?.startsWith("/channels/dm-")).length, 0);
  assert.equal(posts(calls, "signups").length, 1);
});

test("moved later on the site while confirming: back to sign-ups, DMs again at the new time", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  await cron(e, nowMs);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  await cron(e, startMs - 5 * 60_000);
  const dmCount = () =>
    calls.filter((c) => c.method === "POST" && c.path?.startsWith("/channels/dm-")).length;
  assert.equal(dmCount(), 1);

  const later = startMs + 60 * 60_000;
  t.startsAt = new Date(later).toISOString();
  await cron(e, startMs - 5 * 60_000 + 5 * 60_000); // the next sync, at the old start: no list
  assert.equal(
    calls.some((c) => c.method === "DELETE"),
    false,
  );
  assert.match(
    calls.filter((c) => c.method === "PATCH").slice(-1)[0].body.embeds[0].fields[0].value,
    new RegExp(`<t:${later / 1000}:f>`),
  );
  await cron(e, later - 5 * 60_000);
  assert.equal(dmCount(), 2);
});

test("a site error never cancels a tourney, and past ones aren't posted", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys });
  siteTourney(siteTourneys, { startsAt: new Date(nowMs - 60_000).toISOString() });
  const t = siteTourney(siteTourneys);
  await cron(e, nowMs);
  assert.equal(posts(calls, "signups").length, 1);
  installFetch({ siteTourneys, siteDown: true });
  await cron(e, nowMs + 5 * 60_000);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  installFetch({ siteTourneys });
  assert.ok(
    (
      await e.DB.prepare("SELECT phase FROM tournaments WHERE id = ?")
        .bind(t.id)
        .first<Record<string, unknown>>()
    )?.phase === "open",
  );
});

test("no tourney channel set: nothing is posted", async () => {
  const e = env({ TOURNEY_CHANNEL_ID: "" });
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys });
  siteTourney(siteTourneys);
  await cron(e, nowMs);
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
  assert.equal(messages.join("\n").match(/<@/g)?.length, 120);
  assert.match(messages.slice(-1)[0], /Hosts: split the lobbies/);
  assert.deepEqual(listMessages({ name: "X" }, []), [
    "📋 **X** · **0 confirmed players**\nNobody confirmed, so this tournament has no players.",
  ]);
});

test("standings past Discord's embed limits are cut, saying how many lobbies are left out", () => {
  const site = new Site(testEnv);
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
  const embed = sent(resultsMessage(site, { id: 7, name: "EU FFA", status: "done", lobbies }))
    .embeds[0];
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
    `…and ${30 - embed.fields.length} more lobbies: open the tourney on ranked.genjiball.us for all the standings.`,
  );
  // A few lobbies: all of them, no line.
  const small = sent(
    resultsMessage(site, {
      id: 7,
      name: "EU FFA",
      status: "done",
      lobbies: lobbies.slice(1, 3),
    }),
  ).embeds[0];
  assert.equal(small.fields.length, 2);
  assert.equal(small.description, undefined);
});

test("a list the run can't send whole waits for the next run, and is posted once", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  // Every list message is rate limited once: each costs two requests.
  let tries = 0;
  const rateLimited = ({ method, path }: { method: string; path: string }) =>
    method === "POST" && path === "/channels/signups/messages" && ++tries % 2 === 1 && 429;
  let limit = false;
  const calls = installFetch({ siteTourneys, discordDown: (c) => limit && rateLimited(c) });
  const t = siteTourney(siteTourneys);
  await cron(e, nowMs);
  // 180 confirmed players: three list messages.
  for (let i = 0; i < 180; i++) {
    e.DB.raw
      .prepare(
        "INSERT INTO entrants (tournament_id, user_id, name, registered_at, confirmed) VALUES (?, ?, 'x', ?, 1)",
      )
      .run(t.id, `1234567890123456${String(i).padStart(3, "0")}`, i);
  }
  e.DB.raw.prepare("UPDATE tournaments SET phase = 'confirming' WHERE id = ?").run(t.id);
  assert.equal(listMessages(t, new Array<string>(180).fill("1234567890123456789")).length, 3);

  // Five requests left: the last look at the site, then four, not enough for three messages and their retries.
  limit = true;
  const discord = new Discord(e, 5);
  const site = new Site(e);
  await runTournaments(e, discord, site, () => discord.left - site.calls, startMs);
  // Every post after the sign-up post is part of the list.
  const lists = () => posts(calls, "signups").length - 1;
  assert.equal(lists(), 0);
  await cron(e, startMs + 60_000);
  // Three messages, each tried twice.
  assert.equal(lists(), 6);
  assert.equal(
    (
      await e.DB.prepare("SELECT phase FROM tournaments WHERE id = ?")
        .bind(t.id)
        .first<Record<string, unknown>>()
    )?.phase,
    "started",
  );
});

test("a list cut off halfway carries on where it stopped, and a channel without access is tried again", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  let failNext = 0;
  let noAccess = false;
  const listPost = ({ method, path }: { method: string; path: string }) =>
    method === "POST" && path === "/channels/signups/messages";
  // The third list message fails once (a 500: a POST isn't retried); or every post is refused (404).
  const calls = installFetch({
    siteTourneys,
    discordDown: (c) => listPost(c) && (noAccess ? 404 : failNext > 0 && --failNext === 0),
  });
  const t = siteTourney(siteTourneys);
  await cron(e, nowMs);
  for (let i = 0; i < 180; i++) {
    e.DB.raw
      .prepare(
        "INSERT INTO entrants (tournament_id, user_id, name, registered_at, confirmed) VALUES (?, ?, 'x', ?, 1)",
      )
      .run(t.id, `1234567890123456${String(i).padStart(3, "0")}`, i);
  }
  e.DB.raw.prepare("UPDATE tournaments SET phase = 'confirming' WHERE id = ?").run(t.id);
  failNext = 3;
  await cron(e, startMs);
  await cron(e, startMs + 60_000);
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
    .first<Record<string, unknown>>();
  assert.deepEqual({ ...row }, { phase: "started", list_message_id: "5001", list_pending: null });

  // No access to the channel at the start: tried again next minute, then posted.
  const u = siteTourney(siteTourneys, { name: "EU FFA 2" });
  await cron(e, nowMs + 5 * 60_000);
  await send(e, press(`gr:reg:${u.id}`, player("p1")));
  e.DB.raw.prepare("UPDATE entrants SET confirmed = 1 WHERE tournament_id = ?").run(u.id);
  e.DB.raw.prepare("UPDATE tournaments SET phase = 'confirming' WHERE id = ?").run(u.id);
  noAccess = true;
  await cron(e, startMs);
  assert.equal(
    (
      await e.DB.prepare("SELECT phase FROM tournaments WHERE id = ?")
        .bind(u.id)
        .first<Record<string, unknown>>()
    )?.phase,
    "confirming",
  );
  noAccess = false;
  await cron(e, startMs + 2 * 60_000);
  assert.match(posts(calls, "signups").slice(-1)[0].body.content, /EU FFA 2.*\n1\. <@p1>/);
  assert.equal(
    (
      await e.DB.prepare("SELECT phase FROM tournaments WHERE id = ?")
        .bind(u.id)
        .first<Record<string, unknown>>()
    )?.phase,
    "started",
  );
});

test("a list the bot can't post for an hour is given up", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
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
    .run(t.id, startMs / 1000);
  await cron(e, startMs + 30 * 60_000);
  assert.equal(
    (
      await e.DB.prepare("SELECT phase FROM tournaments WHERE id = ?")
        .bind(t.id)
        .first<Record<string, unknown>>()
    )?.phase,
    "confirming",
  );
  await cron(e, startMs + 61 * 60_000);
  assert.equal(
    (
      await e.DB.prepare("SELECT phase FROM tournaments WHERE id = ?")
        .bind(t.id)
        .first<Record<string, unknown>>()
    )?.phase,
    "started",
  );
});

test("tourneys waiting for their standings don't hold up a starting one", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  await cron(e, nowMs);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  // Five earlier tourneys, started, their standings not on the site yet.
  for (let id = 1; id <= 5; id++) {
    e.DB.raw
      .prepare(
        "INSERT INTO tournaments (id, region, name, starts_at, channel_id, phase, created_by, created_at) VALUES (?, 'eu', 'Old', ?, 'signups', 'started', 'site', 0)",
      )
      .run(id, startMs / 1000 - id * 3600);
  }
  await cron(e, startMs - 5 * 60_000);
  assert.deepEqual(
    calls
      .filter((c) => c.method === "POST" && c.path?.startsWith("/channels/dm-"))
      .map((c) => c.path),
    ["/channels/dm-p1/messages"],
  );
});

test("a DM error stops the run, but nobody gets their DM twice", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({
    siteTourneys,
    discordDown: ({ method, path }) => method === "POST" && path === "/channels/dm-p2/messages",
  });
  const t = siteTourney(siteTourneys);
  await cron(e, nowMs);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  await cron(e, nowMs + 60_000);
  await send(e, press(`gr:reg:${t.id}`, player("p2")));
  await cron(e, startMs - 5 * 60_000);
  await cron(e, startMs - 4 * 60_000);
  assert.equal(
    calls.filter((c) => c.method === "POST" && c.path === "/channels/dm-p1/messages").length,
    1,
  );
});

test("one tourney's error doesn't hold up another's DMs", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  // p1's DM fails with a 500: that tourney's step throws.
  const calls = installFetch({
    siteTourneys,
    discordDown: ({ method, path }) => method === "POST" && path === "/channels/dm-p1/messages",
  });
  const first = siteTourney(siteTourneys, { startsAt: new Date(startMs - 60_000).toISOString() });
  const second = siteTourney(siteTourneys, { name: "EU FFA 2" });
  await cron(e, nowMs);
  await send(e, press(`gr:reg:${first.id}`, player("p1")));
  await send(e, press(`gr:reg:${second.id}`, player("p2")));
  await cron(e, startMs - 5 * 60_000);
  assert.equal(
    calls.filter((c) => c.method === "POST" && c.path === "/channels/dm-p2/messages").length,
    1,
  );
});

test("a site error in one region's sync doesn't hold up the other's", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({
    siteTourneys,
    siteDown: (url) => url.pathname === "/api/tourneys" && url.searchParams.get("region") === "eu",
  });
  siteTourney(siteTourneys);
  siteTourney(siteTourneys, { name: "NA FFA", region: "na" });
  await cron(e, nowMs);
  assert.deepEqual(
    posts(calls, "signups").map((p) => p.body.embeds[0].title),
    ["🏆 NA FFA"],
  );
});

test("Register while confirming says whether the Confirm DM went out or the DMs are closed", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  installFetch({ siteTourneys, closedDms: new Set(["p3"]) });
  const t = siteTourney(siteTourneys);
  await cron(e, nowMs);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  await send(e, press(`gr:reg:${t.id}`, player("p3")));
  await cron(e, startMs - 5 * 60_000);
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
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  await cron(e, nowMs);
  await send(e, press(`gr:reg:${t.id}`, player("p1")));
  await cron(e, startMs - 5 * 60_000);
  siteTourneys.delete(t.id);
  await cron(e, startMs);
  assert.equal(posts(calls, "signups").length, 1);
  assert.match(
    calls
      .filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/signups/"))
      .slice(-1)[0]?.body.embeds[0].title,
    /Cancelled/,
  );
});

test("a post refresh after a button shows the tourney as it is by then", async () => {
  const e = env();
  const siteTourneys = new Map<number, FakeTourney>();
  const calls = installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  await cron(e, nowMs);
  const edits = () =>
    calls.filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/signups/"));

  // Moved by the cron before the refresh runs: the post shows the new time.
  const first = await signup(
    e,
    {
      site: new Site(e),
      discord: new Discord(e),
      interaction: parseInteraction(press(`gr:reg:${t.id}`, player("p1"))),
      nowMs,
    },
    "reg",
    t.id,
  );
  e.DB.raw.prepare("UPDATE tournaments SET starts_at = starts_at + 3600 WHERE id = ?").run(t.id);
  assert.ok(first.refresh);
  await first.refresh();
  assert.match(
    edits().slice(-1)[0].body.embeds[0].fields[0].value,
    new RegExp(`<t:${startMs / 1000 + 3600}:f>`),
  );

  // Cancelled before the refresh runs: the crossed-out post stays, no buttons come back.
  const second = await signup(
    e,
    {
      site: new Site(e),
      discord: new Discord(e),
      interaction: parseInteraction(press(`gr:reg:${t.id}`, player("p2"))),
      nowMs,
    },
    "reg",
    t.id,
  );
  e.DB.raw.prepare("UPDATE tournaments SET phase = 'cancelled' WHERE id = ?").run(t.id);
  const before = edits().length;
  assert.ok(second.refresh);
  await second.refresh();
  assert.equal(edits().length, before);
});
