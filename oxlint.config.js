import { styleConfig } from "@genji-ball-team/style/oxlint";

// `.wrangler/` is wrangler's local state and dry-run bundles.
export default styleConfig({ root: import.meta.dirname, ignores: [".wrangler/"] });
