import assert from "node:assert/strict";
import { test } from "node:test";
import { commands } from "../src/commands.ts";
import { setState } from "../src/state.ts";
import { type Call, installFetch } from "./helpers.ts";
import { cron, env, nowMs } from "./worker.ts";

const minute = 60_000;
/** The times Discord was sent the commands. */
const registered = (calls: Call[]): Call[] =>
  calls.filter((c) => c.method === "PUT" && c.path.endsWith("/commands"));

test("the cron sends Discord the slash commands once", async () => {
  const e = env({ DISCORD_GUILD_ID: "guild1" });
  const calls = installFetch();
  await cron(e, nowMs);
  await cron(e, nowMs + minute);
  assert.equal(registered(calls).length, 1);
  assert.equal(registered(calls)[0].path, "/applications/app1/guilds/guild1/commands");
  assert.deepEqual(registered(calls)[0].body, JSON.parse(JSON.stringify(commands)));
});

test("commands that changed, or go to another server, are sent again", async () => {
  const e = env({ DISCORD_GUILD_ID: "guild1" });
  const calls = installFetch();
  await setState(e, "commands", "what an older version sent");
  await cron(e, nowMs);
  await cron({ ...e, DISCORD_GUILD_ID: "guild2" }, nowMs + minute);
  assert.deepEqual(
    registered(calls).map((c) => c.path),
    ["/applications/app1/guilds/guild1/commands", "/applications/app1/guilds/guild2/commands"],
  );
});

test("commands Discord didn't take are sent again the next minute", async () => {
  const e = env({ DISCORD_GUILD_ID: "guild1" });
  let down = true;
  const calls = installFetch({
    discordDown: ({ path }) => down && path.endsWith("/commands"),
  });
  await cron(e, nowMs);
  down = false;
  await cron(e, nowMs + minute);
  await cron(e, nowMs + 2 * minute);
  assert.equal(registered(calls).length, 2);
});

test("without a server set, no commands are sent", async () => {
  const calls = installFetch();
  await cron(env(), nowMs);
  assert.equal(registered(calls).length, 0);
});
