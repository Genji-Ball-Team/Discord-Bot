// Discord keeps its own copy of the slash commands (src/commands.ts). The cron sends them when they
// aren't what it sent last, so a deploy is all a changed command needs.

import { commands } from "./commands.ts";
import type { Budget, Discord } from "./discord.ts";
import type { Env } from "./env.ts";
import { getState, setState } from "./state.ts";
import { setting } from "./time.ts";

/** bot_state: where the commands were sent last, and the commands themselves. */
const stateKey = "commands";

/**
 * Puts the commands in the Genji Ball server, where they show up at once, and drops the ones that are
 * gone. When Discord refuses them, the next run tries again.
 */
export async function registerCommands(env: Env, discord: Discord, budget: Budget): Promise<void> {
  const appId = setting(env, "DISCORD_APPLICATION_ID");
  const guildId = setting(env, "DISCORD_GUILD_ID");
  if (!appId || !guildId) return;
  const path = `/applications/${appId}/guilds/${guildId}/commands`;
  const wanted = JSON.stringify({ path, commands });
  // Two requests: Discord.call may try again once.
  if ((await getState(env, stateKey)) === wanted || budget() < 2) return;
  await discord.call("PUT", path, commands);
  await setState(env, stateKey, wanted);
  console.log("commands: sent to Discord");
}
