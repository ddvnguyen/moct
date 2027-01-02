/**
 * Hook signature check for the com.moct.memory-insights plugin (M-1229).
 *
 * Multica signs every hook call the same way (multica-x plugin_hook.go):
 *   X-Multica-Timestamp:          unix seconds
 *   X-Multica-Signature:          "v1=" + hex(HMAC-SHA256(key, timestamp + "." + rawBody))
 *   X-Multica-Plugin-Installation: installation UUID
 * The key is the installation's whsec_ secret (hex after the prefix), shown to the
 * administrator once at install time. A request is accepted only when the timestamp
 * is within the tolerance window and the signature matches under that installation's
 * key. Comparison is constant-time.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const HOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;
export const HOOK_SIGNATURE_PREFIX = "v1=";
const WHSEC_PREFIX = "whsec_";

export type SignatureCheck =
  | { ok: true }
  | {
      ok: false;
      reason: "missing_headers" | "bad_timestamp" | "stale_timestamp" | "bad_signature";
    };

/** Decodes a whsec_<hex> secret to its key bytes. Throws on malformed input. */
export function keyFromWhsec(secret: string): Buffer {
  if (!secret.startsWith(WHSEC_PREFIX)) throw new Error("hook secret must start with whsec_");
  const hex = secret.slice(WHSEC_PREFIX.length);
  if (hex.length < 64 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new Error("hook secret must be whsec_ followed by at least 32 bytes of hex");
  }
  return Buffer.from(hex, "hex");
}

export function signHookBody(key: Buffer, timestamp: string, rawBody: Buffer): string {
  return (
    HOOK_SIGNATURE_PREFIX +
    createHmac("sha256", key).update(timestamp).update(".").update(rawBody).digest("hex")
  );
}

export function verifyHookSignature(input: {
  key: Buffer;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: Buffer;
  nowSeconds: number;
}): SignatureCheck {
  if (!input.timestamp || !input.signature) return { ok: false, reason: "missing_headers" };
  if (!/^\d+$/.test(input.timestamp)) return { ok: false, reason: "bad_timestamp" };
  const sent = Number(input.timestamp);
  if (Math.abs(input.nowSeconds - sent) > HOOK_TIMESTAMP_TOLERANCE_SECONDS) {
    return { ok: false, reason: "stale_timestamp" };
  }
  const expected = Buffer.from(signHookBody(input.key, input.timestamp, input.rawBody));
  const got = Buffer.from(input.signature);
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
    return { ok: false, reason: "bad_signature" };
  }
  return { ok: true };
}
