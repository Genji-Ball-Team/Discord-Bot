import assert from "node:assert/strict";
import { test } from "node:test";
import { duelLine } from "../src/duels.ts";
import worker from "../src/index.ts";
import type { Duel } from "../src/site-answers.ts";
import { type Call, type TestEnv, fakeD1, installFetch, testEnv } from "./helpers.ts";

const channel = "ranked-results";
const env = (): TestEnv => ({ ...testEnv, DB: fakeD1(), DUELS_CHANNEL_ID: channel });
// 10:02 UTC: the results and duels beat.
const cron = (e: TestEnv, minute = 2) =>
  worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 5, 10, minute) }, e);
const posts = (calls: Call[]) =>
  calls.filter((c) => c.method === "POST" && c.path === `/channels/${channel}/messages`);
const edits = (calls: Call[]) =>
  calls.filter((c) => c.method === "PATCH" && c.path.startsWith(`/channels/${channel}/messages/`));
const deletes = (calls: Call[]) =>
  calls.filter((c) => c.method === "DELETE" && c.path.startsWith(`/channels/${channel}/messages/`));

const side = (id: number, name: string, before?: number, after?: number) => ({
  id,
  name,
  ratingBefore: before,
  ratingAfter: after,
});
const duel = (id: number, winner: string, loser: string, loserScore = 8, rated = true) => ({
  id,
  playedAt: "2026-11-05T10:00:00Z",
  winnerScore: 15,
  loserScore,
  rated,
  winner: side(1, winner, rated ? 1612.4 : undefined, rated ? 1623.2 : undefined),
  loser: side(2, loser, rated ? 1540 : undefined, rated ? 1529 : undefined),
});

test("duels: a line with the region, both names, the score and both changes", () => {
  assert.equal(
    duelLine("eu", duel(1, "MrMarlow", "Lipton")),
    "⚔️ EU · **MrMarlow** beat **Lipton** 15–8 · **+11** / **−11**",
  );
  assert.equal(
    duelLine("na", duel(1, "*Star*", "Lipton", 3, false)),
    "⚔️ NA · **\\*Star\\*** beat **Lipton** 15–3 · not rated",
  );
});

test("duels: the first run posts nothing, then new duels go in one message per region, oldest first", async () => {
  const e = env();
  const duels: Record<string, Duel[]> = { eu: [duel(10, "Old", "Duel")], na: [] };
  const calls = installFetch({ duels });
  await cron(e);
  assert.equal(posts(calls).length, 0);
  assert.ok(calls.some((c) => c.site && c.path === "/api/duels?region=eu"));
  assert.ok(calls.some((c) => c.site && c.path === "/api/duels?region=na"));

  duels.eu.push(duel(12, "Muddie", "Ayashiru", 12), duel(11, "MrMarlow", "Lipton"));
  duels.na.push(duel(13, "NaKing", "Ipseity"));
  await cron(e);
  assert.equal(posts(calls).length, 2);
  const [eu, na] = posts(calls).map((c) => c.body);
  assert.equal(
    eu.content,
    "⚔️ EU · **MrMarlow** beat **Lipton** 15–8 · **+11** / **−11**\n⚔️ EU · **Muddie** beat **Ayashiru** 15–12 · **+11** / **−11**",
  );
  assert.equal(na.content, "⚔️ NA · **NaKing** beat **Ipseity** 15–8 · **+11** / **−11**");
  assert.deepEqual(eu.allowed_mentions, { parse: [] });
  assert.equal(eu.embeds, undefined);

  // Nothing new: nothing posted.
  await cron(e);
  assert.equal(posts(calls).length, 2);
});

test("duels: only on the 5-minute beat", async () => {
  const e = env();
  const calls = installFetch({ duels: { eu: [] } });
  await cron(e, 1);
  assert.ok(!calls.some((c) => c.site && c.path.startsWith("/api/duels")));
});

test("duels: a voided duel's line is taken out, and the message deleted when none is left", async () => {
  const e = env();
  const duels: Record<string, Duel[]> = { eu: [], na: [] };
  const calls = installFetch({ duels });
  await cron(e);
  duels.eu.push(duel(1, "A", "B"), duel(2, "C", "D"));
  await cron(e);
  assert.equal(posts(calls).length, 1);
  const messageId = "5000";

  duels.eu = duels.eu.filter((d) => d.id !== 1);
  await cron(e);
  assert.equal(edits(calls).length, 1);
  assert.equal(edits(calls)[0].path, `/channels/${channel}/messages/${messageId}`);
  assert.equal(edits(calls)[0].body.content, "⚔️ EU · **C** beat **D** 15–8 · **+11** / **−11**");

  duels.eu = [];
  await cron(e);
  assert.equal(deletes(calls).length, 1);
  assert.equal(deletes(calls)[0].path, `/channels/${channel}/messages/${messageId}`);
  assert.equal(posts(calls).length, 1);
});

test("duels: many at once are split under Discord's 2000 characters", async () => {
  const e = env();
  const duels: Record<string, Duel[]> = { eu: [], na: [] };
  const calls = installFetch({ duels });
  await cron(e);
  duels.eu = Array.from({ length: 30 }, (_, i) =>
    duel(i + 1, `LongPlayerName${i}`.padEnd(32, "x"), `OtherLongName${i}`.padEnd(32, "y")),
  );
  await cron(e);
  assert.ok(posts(calls).length > 1);
  for (const p of posts(calls)) assert.ok(p.body.content.length <= 2000);
  assert.equal(posts(calls).flatMap((p) => p.body.content.split("\n")).length, 30);
});

test("duels: off without DUELS_CHANNEL_ID, and a site error posts nothing", async () => {
  let calls = installFetch({ duels: { eu: [duel(1, "A", "B")] } });
  await cron({ ...testEnv, DB: fakeD1() });
  assert.ok(!calls.some((c) => c.site && c.path.startsWith("/api/duels")));

  const e = env();
  calls = installFetch({ duels: { eu: [] }, siteDown: true });
  await cron(e);
  assert.equal(posts(calls).length, 0);
});
