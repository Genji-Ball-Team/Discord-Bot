/**
 * The Worker's bindings, its `[vars]` (wrangler.toml) and its secrets. Every var and secret is
 * optional: each is read with a fallback (`setting` and `minutes` in src/time.ts).
 */
export interface Env {
  DB: D1Database;
  /**
   * Cloudflare's browser, for the tourney pictures (src/screenshot.ts): its screenshot quick action,
   * all the bot uses of it. Missing: no pictures.
   */
  BROWSER?: {
    quickAction(action: "screenshot", options: BrowserRunScreenshotOptions): Promise<Response>;
  };
  DISCORD_APPLICATION_ID?: string;
  DISCORD_PUBLIC_KEY?: string;
  DISCORD_GUILD_ID?: string;
  /** Secret: the bot token. */
  DISCORD_TOKEN?: string;
  SITE_URL?: string;
  SITE_TIMEOUT_SECONDS?: string;
  /** Secret: ranked.genjiball.us's BOT_TOKEN, for the tourney sign-ups. Missing: the bot keeps its own list. */
  SITE_TOKEN?: string;
  STAFF_ROLE_ID?: string;
  TOURNEY_CHANNEL_ID?: string;
  RESULTS_CHANNEL_ID?: string;
  TOURNEY_RESULTS_CHANNEL_ID?: string;
  DUELS_CHANNEL_ID?: string;
  TOURNEY_REFRESH_MINUTES?: string;
  CONFIRM_MINUTES?: string;
  LOBBY_STATUS_CHANNEL_ID?: string;
  LOBBY_STATUS_REGION?: string;
  LEADERBOARD_REFRESH_MINUTES?: string;
  RANK_ROLES?: string;
  UNRANKED_ROLE_ID?: string;
  GOD_ROLE_IDS?: string;
  DEMIGOD_ROLE_IDS?: string;
  LEADERBOARD_TITLE_ROLES?: string;
  LEADERBOARD_EMOJIS?: string;
  RANKUP_CHANNEL_ID?: string;
  RANK_REFRESH_MINUTES?: string;
}

/** The text settings: every var and secret, not the bindings. */
export type SettingKey = Exclude<keyof Env, "DB" | "BROWSER">;
