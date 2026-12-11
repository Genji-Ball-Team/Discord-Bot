import type { Env, SettingKey } from "./env.ts";

/** A text setting from wrangler.toml or a secret: trimmed, "" when it is not set. */
export const setting = (env: Env, key: SettingKey): string => (env[key] ?? "").trim();

/** A minutes setting from wrangler.toml: 1 to 60, `fallback` when it isn't a number. */
export const minutes = (value: string | undefined, fallback = 5): number =>
  Math.min(60, Math.max(1, Number(value) || fallback));

/** Discord shows <t:…> in each reader's own time zone. */
export const discordTime = (ms: number, style = "F"): string =>
  `<t:${Math.floor(ms / 1000)}:${style}>`;
