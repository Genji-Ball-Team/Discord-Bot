import assert from "node:assert/strict";
import { test } from "node:test";
import { Site } from "../src/site.ts";
import {
  type Call,
  type FakeSignup,
  type FakeTourney,
  installFetch,
  signupsOf,
  testEnv,
} from "./helpers.ts";
import {
  cron,
  dmPress,
  env,
  lastOriginal,
  nowMs,
  player,
  posts,
  press,
  send,
  siteTourney,
  startMs,
} from "./worker.ts";

// ---------- one sign-up list with the site (SITE_TOKEN) ----------

const form = (id: number, value: string, member: object) => ({
  type: 5,
  member,
  data: {
    custom_id: `gr:ign:${id}`,
    components: [{ type: 1, components: [{ type: 4, custom_id: "ign", value }] }],
  },
});
const postEdits = (calls: Call[]) =>
  calls.filter((c) => c.method === "PATCH" && c.path.startsWith("/channels/signups/messages/"));
const shownCount = (calls: Call[]) =>
  /\*\*(\d+)\*\*/.exec(JSON.stringify(postEdits(calls).slice(-1)[0].body.embeds[0].fields))?.[1];

test("with SITE_TOKEN, Discord and the site share one sign-up list", async () => {
  const e = env({ SITE_TOKEN: "site-token" });
  const siteTourneys = new Map<number, FakeTourney>();
  const siteSignups = new Map<number, FakeSignup[]>();
  const calls = installFetch({ siteTourneys, siteSignups });
  const { id } = siteTourney(siteTourneys);
  // Names typed on the tourney's page.
  siteSignups.set(id, [
    { name: "Ada", discordUserId: null, signedUpAt: "2026-10-06T09:00:00Z" },
    { name: "Zed", discordUserId: null, signedUpAt: "2026-10-06T09:01:00Z" },
  ]);

  // The post counts the site's sign-ups.
  await cron(e, nowMs);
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
  const write = calls.filter((c) => c.site && c.method === "POST").slice(-1)[0];
  assert.ok(write);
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
      .first<Record<string, unknown>>()
      .then((r) => r?.n),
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
  signupsOf(siteSignups, id).push({
    name: "Late",
    discordUserId: null,
    signedUpAt: "2026-10-06T11:00:00Z",
  });
  await cron(e, nowMs + 5 * 60_000);
  assert.equal(shownCount(calls), "4");

  // Unregister takes them off the site too.
  await send(e, form(id, "Tidal", player("p4")));
  await send(e, press(`gr:unreg:${id}`, player("p4")));
  assert.match(lastOriginal(calls).content, /no longer registered/);
  assert.ok(!signupsOf(siteSignups, id).some((s) => s.name === "Tidal"));
  assert.equal(shownCount(calls), "4");

  // An admin removes Ada (p2) on the site: no DM for them.
  signupsOf(siteSignups, id)[0].removed = true;
  await cron(e, startMs - 5 * 60_000);
  const dms = calls.filter((c) => c.method === "POST" && c.path?.startsWith("/channels/dm-"));
  assert.deepEqual(
    dms.map((c) => c.path),
    ["/channels/dm-p1/messages"],
  );

  // The list: the confirmed Discord players, and apart, who signed up only on the site.
  await send(e, dmPress(`gr:conf:${id}`, "p1"));
  await cron(e, startMs);
  assert.equal(
    posts(calls, "signups").slice(-1)[0].body.content,
    "📋 **EU FFA Tournament** · **1 confirmed player**\n1. <@p1>\n\nAlso signed up on the site, not on Discord (they couldn't confirm):\n- Zed\n- Late\n\nHosts: split the lobbies from this list.",
  );
});

test("registrations from before SITE_TOKEN are sent to the site on the sync", async () => {
  const siteTourneys = new Map<number, FakeTourney>();
  const siteSignups = new Map<number, FakeSignup[]>();
  const calls = installFetch({ siteTourneys, siteSignups });
  const { id } = siteTourney(siteTourneys);
  siteSignups.set(id, [
    { name: "Fealthy", discordUserId: null, signedUpAt: "2026-10-06T09:00:00Z" },
  ]);
  const e = env();
  await cron(e, nowMs);
  await send(e, press(`gr:reg:${id}`, player("p1", "Fealthy")));
  await send(e, press(`gr:reg:${id}`, player("p2", "Toasty (Toasty#22134)")));
  assert.equal(signupsOf(siteSignups, id).length, 1);

  // The token is set: the next sync sends both, under their server names. Fealthy is the same player.
  const synced = { ...e, SITE_TOKEN: "site-token" };
  await cron(synced, nowMs + 5 * 60_000);
  assert.deepEqual(
    signupsOf(siteSignups, id).map((s) => [s.name, s.discordUserId]),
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
  await cron(synced, nowMs + 10 * 60_000);
  assert.equal(writes(), before);
});

test("a player whose name the site refused can register again under another", async () => {
  const siteTourneys = new Map<number, FakeTourney>();
  const siteSignups = new Map<number, FakeSignup[]>();
  const calls = installFetch({ siteTourneys, siteSignups });
  const { id } = siteTourney(siteTourneys);
  siteSignups.set(id, [{ name: "Kenzo", discordUserId: "p7", signedUpAt: "2026-10-06T09:00:00Z" }]);
  const e = env();
  await cron(e, nowMs);
  await send(e, press(`gr:reg:${id}`, player("p1", "Kenzo")));

  // Another Discord user has Kenzo on the site: p1 stays registered here, off the site's list.
  const synced = { ...e, SITE_TOKEN: "site-token" };
  await cron(synced, nowMs + 5 * 60_000);
  const row = () =>
    e.DB.prepare("SELECT name, on_site FROM entrants WHERE user_id = 'p1'").first<
      Record<string, unknown>
    >();
  assert.equal((await row())?.on_site, 2);

  // Register asks for a name again, and the form puts them on the site's list.
  assert.equal((await send(synced, press(`gr:reg:${id}`, player("p1", "Kenzo")))).type, 9);
  await send(synced, form(id, "Kenzo2", player("p1")));
  assert.match(lastOriginal(calls).content, /You're registered for/);
  assert.deepEqual({ ...(await row()) }, { name: "Kenzo2", on_site: 1 });
  assert.ok(
    signupsOf(siteSignups, id).some((s) => s.name === "Kenzo2" && s.discordUserId === "p1"),
  );
});

test("a post edit that failed is made again on the next sync", async () => {
  const e = env({ SITE_TOKEN: "site-token" });
  const siteTourneys = new Map<number, FakeTourney>();
  const siteSignups = new Map<number, FakeSignup[]>();
  let down = false;
  const calls = installFetch({
    siteTourneys,
    siteSignups,
    discordDown: ({ method }) => down && method === "PATCH",
  });
  const { id } = siteTourney(siteTourneys);
  await cron(e, nowMs);
  siteSignups.set(id, [{ name: "Late", discordUserId: null, signedUpAt: "2026-10-06T11:00:00Z" }]);
  down = true;
  await cron(e, nowMs + 5 * 60_000);
  assert.equal(postEdits(calls).length, 1);
  down = false;
  await cron(e, nowMs + 10 * 60_000);
  assert.equal(postEdits(calls).length, 2);
  assert.equal(shownCount(calls), "1");
});

test("the bot routes' answer has the HTTP status, not the body's `status`", async () => {
  const siteTourneys = new Map<number, FakeTourney>();
  installFetch({ siteTourneys });
  const t = siteTourney(siteTourneys);
  const site = new Site({ ...testEnv, SITE_TOKEN: "site-token" });
  // The sign-ups' body says `status: "scheduled"` (the tourney's).
  assert.equal((await site.signups(t.id)).status, 200);
  assert.equal((await site.signups(999)).status, 404);
});
