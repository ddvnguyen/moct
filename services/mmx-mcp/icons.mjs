// MMX icon for MCP clients (M-1145): served unauthenticated at /icon.svg and
// /icon.png (also /mmx/icon.* via the path prefix strip in server.mjs), and
// advertised in serverInfo.icons as a data: URI (works behind Cloudflare Access)
// plus a public URL (MMX_ICON_URL, default the /mmx path on the public host).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "assets");
const svg = readFileSync(path.join(dir, "icon.svg"));
const png = readFileSync(path.join(dir, "icon.png"));

export const DEFAULT_ICON_URL = "https://multica.ddvnguyen.com/mmx/icon.png";

const FILES = new Map([
  ["/icon.svg", { type: "image/svg+xml", body: svg }],
  ["/icon.png", { type: "image/png", body: png }],
]);

/** The icon file for a (prefix-stripped) request pathname, or null. */
export function iconFile(pathname) {
  return FILES.get(pathname) || null;
}

/**
 * serverInfo.icons entries: the data: URI first so clients that cannot fetch a
 * Cloudflare-Access-gated URL still render it, then the configured URL
 * (MMX_ICON_URL, or "" to omit). MMX_ICON_DATA_URI=0 omits the inline copy.
 */
export function iconEntries(env = process.env) {
  const list = [];
  if (env.MMX_ICON_DATA_URI !== "0") {
    list.push({
      src: `data:image/png;base64,${png.toString("base64")}`,
      mimeType: "image/png",
      sizes: ["256x256"],
    });
  }
  const url = env.MMX_ICON_URL === undefined ? DEFAULT_ICON_URL : env.MMX_ICON_URL;
  if (url) list.push({ src: url, mimeType: "image/png", sizes: ["256x256"] });
  return list;
}

export const iconBytes = { svg: svg.length, png: png.length };
