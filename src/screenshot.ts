// Pictures of ranked.genjiball.us's pages, taken by Cloudflare's browser (Browser Run): the BROWSER binding
// in wrangler.toml, whose "screenshot" quick action opens the page, waits for it and answers a PNG.
// No API token: the binding is the Worker's own. Free plan: 10 browser minutes a day and one quick
// action every 10 seconds, plenty for a picture per finished tourney.

import type { Env } from "./env.ts";

/**
 * 720 wide: a wide picture shows bigger in Discord, which fits it in a box, and the standings table
 * keeps its columns. Doubled for sharp text: about 1440 pixels wide.
 */
const viewport = { width: 720, height: 900, deviceScaleFactor: 2 };

/**
 * Thin margins, so the tourney fills the picture. The host's in-game screenshot beside each table is
 * left out: at this width it squeezed the table and cut off the "Out" column, and the table already
 * says what it shows. The one-column grid is !important: the site's own rule is scoped
 * (`.tourneys .lobby-body`, more specific than ours) and still sees the hidden screenshot, so without
 * it the table keeps only part of the width and loses its last columns.
 */
const pictureCss =
  ".top, .tabbar { display: none } main { flex: none; padding: 1rem } " +
  ".lobby-body { grid-template-columns: minmax(0, 1fr) !important } .proof { display: none }";

/** The tourney page: its `main` (title, facts, every lobby's standings), once the lobbies have loaded. */
export async function tourneyScreenshot(
  env: Env,
  url: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const browser = env.BROWSER;
  if (typeof browser?.quickAction !== "function") return null;
  const res: Response | undefined = await browser.quickAction("screenshot", {
    url,
    viewport,
    gotoOptions: { waitUntil: "networkidle0", timeout: 30_000 },
    // site.js takes aria-busy off #lobbies once it has drawn them.
    waitForSelector: { selector: "#lobbies:not([aria-busy])", timeout: 15_000 },
    selector: "main",
    // Just the tourney: no header (its nav's underline would show at the top), no tab bar over it, no
    // space for the footer under it and no host screenshot.
    addStyleTag: [{ content: pictureCss }],
  });
  if (!res?.ok) throw new Error(`screenshot of ${url}: ${res?.status ?? "no answer"}`);
  return new Uint8Array(await res.arrayBuffer());
}
