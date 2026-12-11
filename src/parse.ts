// Small parsers for what comes from outside the Worker (the site's answers, Discord's): each returns a
// real type, or throws BadAnswer when a value isn't the type the bot reads (STYLE.md, Types). Missing
// (null or undefined) is fine where the bot has a fallback; the `opt` helpers give undefined for it.

/** An answer from the site or Discord that isn't the shape the bot reads. */
export class BadAnswer extends Error {}

/** A JSON object, its fields not read yet. */
export type Fields = Record<string, unknown>;

const missing = (value: unknown): value is null | undefined =>
  value === null || value === undefined;

/** Whether a value is a JSON object (not an array or null). */
export const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A JSON object. `what` names it in the error. */
export function fields(value: unknown, what: string): Fields {
  if (!isFields(value)) throw new BadAnswer(`${what} isn't an object`);
  return value;
}

/** A JSON object, or undefined when missing. */
export const optFields = (value: unknown, what: string): Fields | undefined =>
  missing(value) ? undefined : fields(value, what);

/** A list, each item read by `item`. */
export function list<T>(
  value: unknown,
  what: string,
  item: (value: unknown, what: string) => T,
): T[] {
  if (!Array.isArray(value)) throw new BadAnswer(`${what} isn't a list`);
  return value.map((entry: unknown, i) => item(entry, `${what}[${i}]`));
}

/** A list, or undefined when missing. */
export const optList = <T>(
  value: unknown,
  what: string,
  item: (value: unknown, what: string) => T,
): T[] | undefined => (missing(value) ? undefined : list(value, what, item));

export function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new BadAnswer(`${what} isn't text`);
  return value;
}

export const optText = (value: unknown, what: string): string | undefined =>
  missing(value) ? undefined : text(value, what);

export function num(value: unknown, what: string): number {
  if (typeof value !== "number") throw new BadAnswer(`${what} isn't a number`);
  return value;
}

export const optNum = (value: unknown, what: string): number | undefined =>
  missing(value) ? undefined : num(value, what);

export function optBool(value: unknown, what: string): boolean | undefined {
  if (missing(value)) return undefined;
  if (typeof value !== "boolean") throw new BadAnswer(`${what} isn't true or false`);
  return value;
}

/** An id the site may send as a number or as text (a cursor): as text. */
export function idText(value: unknown, what: string): string {
  if (typeof value === "number") return String(value);
  return text(value, what);
}
