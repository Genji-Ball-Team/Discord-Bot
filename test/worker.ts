// The Worker as Discord and the cron call it: signed interactions, cron runs, and the test's clock
// (the last cron run's time, when buttons are pressed too).

import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mock } from "node:test";
import worker from "../src/index.ts";
import {
  type Call,
  type FakeTourney,
  type Sent,
  type TestEnv,
  fakeCtx,
  fakeD1,
  staff,
  testEnv,
} from "./helpers.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
export const publicKeyHex = publicKey
  .export({ format: "der", type: "spki" })
  .subarray(-32)
  .toString("hex");

/** Signs a request as Discord does: the timestamp and body, with the app's key. */
export const signed = (text: string): string =>
  sign(null, new TextEncoder().encode(text), privateKey).toString("hex");

// Tue 6 Oct 2026 10:00 UTC. The tourney starts Saturday 10 Oct, 19:00 UTC (21:00 CEST).
export const nowMs = Date.UTC(2026, 9, 6, 10, 0);
export const startMs = Date.UTC(2026, 9, 10, 19, 0);
/** The test's clock: the last cron run's time. */
let clock = nowMs;

/** A fresh env and database, the clock back at `nowMs`. */
export function env(extra: Partial<TestEnv> = {}): TestEnv {
  clock = nowMs;
  return { ...testEnv, DISCORD_PUBLIC_KEY: publicKeyHex, DB: fakeD1(), ...extra };
}

/** The Worker's answer to an interaction. */
export interface Reply {
  type: number;
  data: Sent;
}

/** Sends an interaction as Discord does, signed now, and waits for the work it left running. */
export async function send(e: TestEnv, interaction: object): Promise<Reply> {
  const body = JSON.stringify({
    token: "itoken",
    channel_id: "chan1",
    guild_id: "guild1",
    ...interaction,
  });
  // Signed now: the bot refuses a request signed long ago.
  const timestamp = String(Math.floor(clock / 1000));
  const signature = signed(timestamp + body);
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
    // The Worker's own answer: the assertions check it.
    return await res.json<Reply>();
  } finally {
    now.mock.restore();
  }
}

/** A cron run at `ms`, the clock moved there. */
export async function cron(e: TestEnv, ms: number): Promise<void> {
  clock = ms;
  await worker.scheduled({ scheduledTime: ms }, e);
}

/** `/gr <group> [sub]` with its options, by staff. */
export const gr = (group: string, sub: string | null, options: object[] = []) => ({
  type: 2,
  member: staff,
  data: {
    name: "gr",
    options: sub
      ? [{ type: 2, name: group, options: [{ type: 1, name: sub, options }] }]
      : [{ type: 1, name: group, options }],
  },
});
export const opt = (name: string, value: string) => ({ type: 3, name, value });

/** A server member who isn't staff. */
export const player = (id: string, nick = `Player ${id}`) => ({
  user: { id, username: nick.toLowerCase() },
  nick,
  roles: [],
  permissions: "0",
});
export const press = (customId: string, member: object) => ({
  type: 3,
  member,
  data: { custom_id: customId, component_type: 2 },
});
export const dmPress = (customId: string, id: string) => ({
  type: 3,
  user: { id, username: id },
  guild_id: undefined,
  data: { custom_id: customId, component_type: 2 },
});

/** What the bot posted to Discord, by call. */
export const posts = (calls: Call[], channel: string): Call[] =>
  calls.filter((c) => c.method === "POST" && c.path === `/channels/${channel}/messages`);
/** The last edit of an interaction's answer (fails when there's none). */
export function lastOriginal(calls: Call[]): Sent {
  const edit = calls.filter((c) => c.method === "PATCH" && c.path.endsWith("/@original")).at(-1);
  assert.ok(edit, "no answer was edited");
  return edit.body;
}

/** A tourney an admin made on the site. */
export function siteTourney(
  siteTourneys: Map<number, FakeTourney>,
  fields: Partial<FakeTourney> = {},
): FakeTourney {
  const t = {
    id: 41 + siteTourneys.size,
    name: "EU FFA Tournament",
    region: "eu",
    startsAt: new Date(startMs).toISOString(),
    status: "scheduled",
    lobbies: [],
    ...fields,
  };
  siteTourneys.set(t.id, t);
  return t;
}
