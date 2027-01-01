// Per-client bearer tokens for tailnet clients that cannot do Cloudflare Access
// sign-in (dsh, M-1117). MMX_CLIENT_TOKENS is a JSON object, client name -> token.
import { createHash, timingSafeEqual } from "node:crypto";

const digest = (s) => createHash("sha256").update(s).digest();

export function parseClientTokens(raw) {
  if (!raw?.trim()) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MMX_CLIENT_TOKENS must be a JSON object (client name -> token)"); // never echo the value
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("MMX_CLIENT_TOKENS must be a JSON object (client name -> token)");
  return Object.entries(parsed).map(([client, token]) => {
    if (typeof token !== "string" || token.length < 32)
      throw new Error(`MMX_CLIENT_TOKENS: token for ${client} must be at least 32 characters`);
    return { client, hash: digest(token) };
  });
}

/** Client name for a valid `Authorization: Bearer` header, else null. */
export function bearerClient(header, clients) {
  const token = /^Bearer +(\S+) *$/i.exec(header || "")?.[1];
  if (!token) return null;
  const hash = digest(token);
  let found = null;
  for (const c of clients) if (timingSafeEqual(c.hash, hash)) found = c.client;
  return found;
}
