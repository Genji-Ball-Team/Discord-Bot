// What Discord sends to /interactions: slash commands, button presses, autocomplete and forms. The
// parser keeps the fields the bot reads and never throws on a missing one: an interaction the bot
// can't use gets its usual answer ("I don't know that command") rather than an error.

import { type Fields, isFields } from "./parse.ts";
import type { OptionValue } from "./site.ts";

export interface DiscordUser {
  id: string;
  username?: string;
  global_name?: string;
}

/** The member who pressed or typed: in a server, with their roles and permissions. */
export interface Member {
  user?: DiscordUser;
  nick?: string;
  roles: string[];
  permissions?: string;
}

/** A slash command's option: a subcommand (1), a group (2) with options, or a value. */
export interface CommandOption {
  type: number;
  name: string;
  value?: OptionValue;
  focused?: boolean;
  options?: CommandOption[];
}

export interface InteractionData {
  name?: string;
  options?: CommandOption[];
  custom_id?: string;
  /** A form's rows of text boxes. */
  components?: { components: { custom_id?: string; value?: string }[] }[];
  /** The members a user option picked, by user id: their roles. */
  resolvedRoles: Record<string, string[]>;
}

export interface Interaction {
  type?: number;
  token: string;
  guild_id?: string;
  channel_id?: string;
  /** In a server. */
  member?: Member;
  /** In a DM. */
  user?: DiscordUser;
  data: InteractionData;
  /** The message a button is on. */
  message?: { id?: string };
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
const objects = (value: unknown): Fields[] => (Array.isArray(value) ? value.filter(isFields) : []);

function user(value: unknown): DiscordUser | undefined {
  if (!isFields(value) || typeof value.id !== "string") return undefined;
  return { id: value.id, username: str(value.username), global_name: str(value.global_name) };
}

function member(value: unknown): Member | undefined {
  if (!isFields(value)) return undefined;
  return {
    user: user(value.user),
    nick: str(value.nick),
    roles: strings(value.roles),
    permissions: str(value.permissions),
  };
}

function optionValue(value: unknown): OptionValue {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : undefined;
}

function options(value: unknown): CommandOption[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return objects(value).map((o) => ({
    type: typeof o.type === "number" ? o.type : 0,
    name: str(o.name) ?? "",
    value: optionValue(o.value),
    focused: o.focused === true,
    options: options(o.options),
  }));
}

function resolvedRoles(value: unknown): Record<string, string[]> {
  const members = isFields(value) && isFields(value.members) ? value.members : {};
  const roles: Record<string, string[]> = {};
  for (const [id, m] of Object.entries(members)) {
    if (isFields(m)) roles[id] = strings(m.roles);
  }
  return roles;
}

function data(value: unknown): InteractionData {
  const d = isFields(value) ? value : {};
  return {
    name: str(d.name),
    options: options(d.options),
    custom_id: str(d.custom_id),
    components: Array.isArray(d.components)
      ? objects(d.components).map((row) => ({
          components: objects(row.components).map((c) => ({
            custom_id: str(c.custom_id),
            value: str(c.value),
          })),
        }))
      : undefined,
    resolvedRoles: resolvedRoles(d.resolved),
  };
}

/** An interaction from its JSON body (already checked as Discord's). */
export function parseInteraction(body: unknown): Interaction {
  const i = isFields(body) ? body : {};
  return {
    type: typeof i.type === "number" ? i.type : undefined,
    token: str(i.token) ?? "",
    guild_id: str(i.guild_id),
    channel_id: str(i.channel_id),
    member: member(i.member),
    user: user(i.user),
    data: data(i.data),
    message: isFields(i.message) ? { id: str(i.message.id) } : undefined,
  };
}
