// bot_state: small values the cron keeps between runs (where the match feed and duels are, the lobby
// status message, the rank check), by key.

import type { Env } from "./env.ts";

/** A value from bot_state, or null. */
export async function getState(env: Env, key: string): Promise<string | null> {
  return (
    (
      await env.DB.prepare("SELECT value FROM bot_state WHERE key = ?")
        .bind(key)
        .first<{ value: string }>()
    )?.value ?? null
  );
}

/** Saves a value in bot_state, as text. */
export function setState(env: Env, key: string, value: string | number): Promise<D1Result> {
  return env.DB.prepare("INSERT OR REPLACE INTO bot_state (key, value) VALUES (?, ?)")
    .bind(key, String(value))
    .run();
}
