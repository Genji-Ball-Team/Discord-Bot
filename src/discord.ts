// Talking to Discord: checking that a request really comes from Discord, and the few REST calls the
// bot makes (post, edit and delete messages, upload a picture, open DMs, read the members and change
// their rank roles).

import type { Env } from "./env.ts";
import { fields, isFields, list, optList, text } from "./parse.ts";

const apiBase = "https://discord.com/api/v10";

export const interactionType = {
  ping: 1,
  command: 2,
  component: 3,
  autocomplete: 4,
  modalSubmit: 5,
};
export const responseType = {
  pong: 1,
  message: 4,
  deferredMessage: 5,
  deferredUpdate: 6,
  updateMessage: 7,
  autocomplete: 8,
  modal: 9,
};
export const ephemeral = 64;

/** Most members one list call returns. */
export const membersPage = 1000;

/** Discord's limit for a message's text. */
export const messageMax = 2000;

/** Nobody gets a notification from a message sent with this. */
export const noPings: AllowedMentions = { parse: [] };

/** The side line of the bot's embeds: the leaderboard, tourney posts and results. The bot role's colour. */
export const embedColor = 0x1c8888;

/** How many requests the cron run has left, Discord's and the site's together. */
export type Budget = () => number;

/** Who a message may notify. */
export interface AllowedMentions {
  parse: string[];
}

export interface EmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface Embed {
  title?: string;
  url?: string;
  description?: string | undefined;
  color?: number;
  fields?: EmbedField[];
  footer?: { text: string };
  image?: { url: string };
  timestamp?: string;
}

/** A button, or a form's text box. */
export interface Component {
  type: number;
  style: number;
  label: string;
  custom_id?: string;
  url?: string;
  emoji?: { name: string };
  disabled?: boolean;
  placeholder?: string;
  min_length?: number;
  max_length?: number;
  required?: boolean;
  value?: string | undefined;
}

export interface ActionRow {
  type: number;
  components: Component[];
}

/** A message the bot posts or edits, or the data of an interaction's answer. */
export interface Message {
  content?: string;
  embeds?: Embed[];
  components?: ActionRow[];
  allowed_mentions?: AllowedMentions;
  flags?: number;
  message_reference?: { message_id: string; fail_if_not_exists: boolean };
}

/** A form (modal) to open. */
export interface Form {
  custom_id: string;
  title: string;
  components: ActionRow[];
}

/** A server member as the members list answers: their user and role ids. */
export interface GuildMember {
  userId: string;
  roles: string[];
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** How far a request's signed time may be from now, so an old signed request can't be sent again. */
const signatureMaxAgeMs = 5 * 60 * 1000;

/** Discord signs every request with the app's key. Anything unsigned, or signed too long ago, is refused. */
export async function verifyRequest(
  request: Request,
  publicKey: string | undefined,
  nowMs = Date.now(),
): Promise<{ ok: boolean; body: string }> {
  const signature = hexToBytes(request.headers.get("X-Signature-Ed25519") ?? "");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  const keyBytes = hexToBytes(publicKey ?? "");
  const body = await request.text();
  if (!signature || !timestamp || !keyBytes) return { ok: false, body };
  if (!(Math.abs(nowMs - Number(timestamp) * 1000) <= signatureMaxAgeMs))
    return { ok: false, body };
  try {
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "Ed25519" }, false, [
      "verify",
    ]);
    const ok = await crypto.subtle.verify(
      "Ed25519",
      key,
      signature,
      new TextEncoder().encode(timestamp + body),
    );
    return { ok, body };
  } catch {
    // A key or signature WebCrypto can't use: not signed by Discord.
    return { ok: false, body };
  }
}

/** A Discord request that failed. `status` 0: no answer (a timeout, no connection, no budget left). */
export class DiscordError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(`Discord ${status}: ${message}`);
    this.status = status;
  }
}

/** The channel or message is gone, or the bot can't see it any more. */
export const lostAccess = (e: unknown): boolean =>
  e instanceof DiscordError && (e.status === 403 || e.status === 404);

/** Longest wait before a retry, in seconds. */
const maxRetryWait = 5;
/** Discord briefly down: worth one retry, unless the request may have gone through (a POST could post twice). */
const retryStatuses = new Set([502, 503, 504]);
const retryMethods = new Set(["GET", "PUT", "PATCH", "DELETE"]);
/** A request still unanswered after this counts as failed. */
const requestTimeoutMs = 10_000;

const sleep = (seconds: number): Promise<void> => new Promise((r) => setTimeout(r, seconds * 1000));

/** Seconds Discord asks to wait: the body's `retry_after` (it has decimals), else the Retry-After header. */
function retryAfter(res: Response, info: Record<string, unknown>): number {
  const seconds = Number(info.retry_after ?? res.headers.get("Retry-After") ?? NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : 1;
}

/** Whether fetch gave up on its timeout signal (a DOMException, which needn't be an Error). */
export const isTimeout = (e: unknown): boolean => isFields(e) && e.name === "TimeoutError";

/** Text for an error from fetch: its message, or what it is. */
export const describe = (e: unknown): string =>
  isFields(e) && typeof e.message === "string" ? e.message : String(e);

async function send(
  token: string | undefined,
  method: string,
  path: string,
  body: unknown,
  auth: boolean,
): Promise<Response> {
  // A file upload is multipart: fetch sets its Content-Type, boundary included.
  const form = body instanceof FormData;
  const headers: Record<string, string> = form ? {} : { "Content-Type": "application/json" };
  if (auth) headers.Authorization = `Bot ${token}`;
  try {
    return await fetch(apiBase + path, {
      method,
      headers,
      body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch (e) {
    if (isTimeout(e))
      throw new DiscordError(
        0,
        `no answer to ${method} ${path} within ${requestTimeoutMs / 1000} s`,
      );
    // No connection: no answer, like a timeout.
    throw new DiscordError(0, `no answer to ${method} ${path}: ${describe(e)}`);
  }
}

/** The text of a Discord error answer's `message`, if it has one. */
const messageOf = (data: unknown): string | undefined =>
  isFields(data) && typeof data.message === "string" ? data.message : undefined;

/** A message Discord just posted, or a DM channel it opened: its id. */
const idOf = (data: unknown, what: string): { id: string } => ({
  id: text(fields(data, what).id, `${what}.id`),
});

function guildMember(value: unknown, what: string): GuildMember {
  const member = fields(value, what);
  return {
    userId: text(fields(member.user, `${what}.user`).id, `${what}.user.id`),
    roles: optList(member.roles, `${what}.roles`, text) ?? [],
  };
}

/** The Discord REST calls the bot makes, within a budget of requests. */
export class Discord {
  token: string | undefined;
  appId: string | undefined;
  budget: number;
  used: number;

  /** `budget`: most requests this run may make (the free plan allows 50 subrequests a run). */
  constructor(env: Env, budget = Infinity) {
    this.token = env.DISCORD_TOKEN;
    this.appId = env.DISCORD_APPLICATION_ID;
    this.budget = budget;
    this.used = 0;
  }

  get left(): number {
    return this.budget - this.used;
  }

  /** One request, retried once for a short rate limit or a 502–504. Answers its JSON, or null for a 204. */
  async call(
    method: string,
    path: string,
    body?: unknown,
    { auth = true }: { auth?: boolean } = {},
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      if (this.used >= this.budget) throw new DiscordError(0, "out of request budget for this run");
      this.used++;
      const res = await send(this.token, method, path, body, auth);
      const retry = attempt === 0;
      if (res.status === 429) {
        const answer: unknown = await res.json().catch(() => ({}));
        const info = isFields(answer) ? answer : {};
        const wait = retryAfter(res, info);
        const global = info.global === true || res.headers.get("X-RateLimit-Scope") === "global";
        console.warn(
          `Discord rate limit${global ? " (global)" : ""} on ${method} ${path}: wait ${wait} s`,
        );
        // A longer wait than this is left to the next cron run (or the user's next try).
        const again = retry && wait <= maxRetryWait;
        // A global limit holds every route: this run makes no more requests after the retry.
        if (global) this.budget = this.used + (again ? 1 : 0);
        if (!again) throw new DiscordError(429, messageOf(info) ?? "rate limited");
        await sleep(wait);
        continue;
      }
      if (retryStatuses.has(res.status) && retryMethods.has(method) && retry) {
        await sleep(1);
        continue;
      }
      if (res.status === 204) return null;
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) throw new DiscordError(res.status, messageOf(data) ?? res.statusText);
      return data;
    }
  }

  // Interaction follow-ups use the interaction token, not the bot token.
  editOriginal(token: string, message: Message): Promise<unknown> {
    return this.call("PATCH", `/webhooks/${this.appId}/${token}/messages/@original`, message, {
      auth: false,
    });
  }

  async sendMessage(channelId: string, message: Message): Promise<{ id: string }> {
    return idOf(await this.call("POST", `/channels/${channelId}/messages`, message), "message");
  }

  /** A message with one file attached: `file` is `{ name, type, data }`, `data` the bytes. */
  async sendFile(
    channelId: string,
    message: Message,
    file: { name: string; type: string; data: Uint8Array<ArrayBuffer> },
  ): Promise<{ id: string }> {
    const form = new FormData();
    form.set(
      "payload_json",
      JSON.stringify({ ...message, attachments: [{ id: 0, filename: file.name }] }),
    );
    form.set("files[0]", new Blob([file.data], { type: file.type }), file.name);
    return idOf(await this.call("POST", `/channels/${channelId}/messages`, form), "message");
  }

  editMessage(channelId: string, messageId: string, message: Message): Promise<unknown> {
    return this.call("PATCH", `/channels/${channelId}/messages/${messageId}`, message);
  }

  deleteMessage(channelId: string, messageId: string): Promise<unknown> {
    return this.call("DELETE", `/channels/${channelId}/messages/${messageId}`);
  }

  async openDm(userId: string): Promise<{ id: string }> {
    return idOf(await this.call("POST", "/users/@me/channels", { recipient_id: userId }), "DM");
  }

  /** One page of members after `after` (a user id), with their roles. Needs the Server Members intent. */
  async listMembers(guildId: string, after = "0"): Promise<GuildMember[]> {
    const page = await this.call(
      "GET",
      `/guilds/${guildId}/members?limit=${membersPage}&after=${after}`,
    );
    return list(page, "members", guildMember);
  }

  addRole(guildId: string, userId: string, roleId: string): Promise<unknown> {
    return this.call("PUT", `/guilds/${guildId}/members/${userId}/roles/${roleId}`);
  }

  removeRole(guildId: string, userId: string, roleId: string): Promise<unknown> {
    return this.call("DELETE", `/guilds/${guildId}/members/${userId}/roles/${roleId}`);
  }
}
