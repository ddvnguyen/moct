import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTeamTokens, teamTokensFromEnv } from "../../src/surfaces/http/team-auth.js";

const HUMAN_TOKEN = "human-token-0123456789abcdef0123456789";
const MEMBER_TOKEN = "member-token-0123456789abcdef012345678";
const HUMAN_ID = "multica:user:11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "multica:agent:22222222-2222-4222-8222-222222222222";

const validRaw = JSON.stringify({
  [HUMAN_TOKEN]: { kind: "human", id: HUMAN_ID, isOwner: true },
  [MEMBER_TOKEN]: { kind: "member", id: MEMBER_ID },
});

describe("team-auth — MOCT_TEAM_TOKENS registry", () => {
  it("resolves a bearer token to the actor bound to it", () => {
    const registry = parseTeamTokens(validRaw);
    expect(registry.size).toBe(2);
    expect(registry.authenticate(`Bearer ${HUMAN_TOKEN}`)).toEqual({
      actor: { kind: "human", id: HUMAN_ID },
      isOwner: true,
    });
    expect(registry.authenticate(`Bearer ${MEMBER_TOKEN}`)).toEqual({
      actor: { kind: "member", id: MEMBER_ID },
      isOwner: false,
    });
    expect(registry.authenticate("bearer " + MEMBER_TOKEN)).toEqual({
      actor: { kind: "member", id: MEMBER_ID },
      isOwner: false,
    });
  });

  it("refuses missing, wrong and non-Bearer credentials", () => {
    const registry = parseTeamTokens(validRaw);
    expect(registry.authenticate(undefined)).toBeNull();
    expect(registry.authenticate("")).toBeNull();
    expect(registry.authenticate(`Bearer ${"x".repeat(40)}`)).toBeNull();
    expect(registry.authenticate(`Basic ${HUMAN_TOKEN}`)).toBeNull();
    expect(registry.authenticate(HUMAN_TOKEN)).toBeNull();
    expect(registry.authenticate("Bearer ")).toBeNull();
  });

  it("fails closed when the env is unset, empty or not a JSON object", () => {
    for (const raw of [undefined, "", "   "]) {
      const warnings: string[] = [];
      const registry = parseTeamTokens(raw, (m) => warnings.push(m));
      expect(registry.size).toBe(0);
      expect(registry.authenticate(`Bearer ${HUMAN_TOKEN}`)).toBeNull();
      expect(warnings).toEqual([]);
    }
    for (const raw of ["{not json", "[]", '"a string"', "null"]) {
      const warnings: string[] = [];
      const registry = parseTeamTokens(raw, (m) => warnings.push(m));
      expect(registry.size).toBe(0);
      expect(registry.authenticate(`Bearer ${HUMAN_TOKEN}`)).toBeNull();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).not.toContain(HUMAN_TOKEN);
    }
    expect(teamTokensFromEnv({}).size).toBe(0);
  });

  it("ignores malformed entries with one warning that echoes no secret or id", () => {
    const shortToken = "too-short";
    const badOwnerToken = "member-owner-token-0123456789abcdef0123";
    const badIdToken = "bad-id-token-0123456789abcdef0123456789";
    const badKindToken = "bad-kind-token-0123456789abcdef01234567";
    const raw = JSON.stringify({
      [HUMAN_TOKEN]: { kind: "human", id: HUMAN_ID, isOwner: true },
      [shortToken]: { kind: "member", id: MEMBER_ID },
      [badOwnerToken]: { kind: "member", id: MEMBER_ID, isOwner: true },
      [badIdToken]: { kind: "member", id: "multica:agent:not-a-uuid" },
      [badKindToken]: { kind: "robot", id: MEMBER_ID },
    });
    const warnings: string[] = [];
    const registry = parseTeamTokens(raw, (m) => warnings.push(m));
    expect(registry.size).toBe(1);
    expect(registry.authenticate(`Bearer ${HUMAN_TOKEN}`)?.actor).toEqual({
      kind: "human",
      id: HUMAN_ID,
    });
    expect(registry.authenticate(`Bearer ${shortToken}`)).toBeNull();
    expect(registry.authenticate(`Bearer ${badOwnerToken}`)).toBeNull();
    expect(registry.authenticate(`Bearer ${badIdToken}`)).toBeNull();
    expect(registry.authenticate(`Bearer ${badKindToken}`)).toBeNull();
    expect(warnings).toHaveLength(1);
    for (const secret of [
      HUMAN_TOKEN,
      shortToken,
      badOwnerToken,
      badIdToken,
      badKindToken,
      HUMAN_ID,
      MEMBER_ID,
    ]) {
      expect(warnings[0]).not.toContain(secret);
    }
  });

  it("rejects a human id under a member kind and a member id under a human kind", () => {
    const raw = JSON.stringify({
      [HUMAN_TOKEN]: { kind: "member", id: HUMAN_ID },
      [MEMBER_TOKEN]: { kind: "human", id: MEMBER_ID },
    });
    const registry = parseTeamTokens(raw);
    expect(registry.size).toBe(0);
    expect(registry.authenticate(`Bearer ${HUMAN_TOKEN}`)).toBeNull();
    expect(registry.authenticate(`Bearer ${MEMBER_TOKEN}`)).toBeNull();
  });
});

describe("team-auth — MOCT_TEAM_TOKENS_FILE", () => {
  it("reads the registry from a file and prefers it over inline env", () => {
    const dir = mkdtempSync(join(tmpdir(), "moct-team-auth-"));
    const file = join(dir, "tokens.json");
    writeFileSync(file, validRaw, { mode: 0o600 });
    const inline = JSON.stringify({
      [MEMBER_TOKEN]: { kind: "member", id: MEMBER_ID },
    });
    const registry = teamTokensFromEnv({
      MOCT_TEAM_TOKENS_FILE: file,
      MOCT_TEAM_TOKENS: inline,
    });
    expect(registry.size).toBe(2);
    expect(registry.authenticate(`Bearer ${HUMAN_TOKEN}`)?.actor).toEqual({
      kind: "human",
      id: HUMAN_ID,
    });
    expect(registry.authenticate(`Bearer ${MEMBER_TOKEN}`)?.actor).toEqual({
      kind: "member",
      id: MEMBER_ID,
    });
  });

  it("fails closed with a warning when the file is missing or malformed", () => {
    const dir = mkdtempSync(join(tmpdir(), "moct-team-auth-"));
    const missing = join(dir, "missing.json");
    const warnings: string[] = [];
    const registry = teamTokensFromEnv(
      { MOCT_TEAM_TOKENS_FILE: missing, MOCT_TEAM_TOKENS: validRaw },
      (m) => warnings.push(m),
    );
    expect(registry.size).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("MOCT_TEAM_TOKENS_FILE");
    expect(warnings[0]).not.toContain(HUMAN_TOKEN);

    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{not json", { mode: 0o600 });
    const badWarnings: string[] = [];
    const badRegistry = teamTokensFromEnv({ MOCT_TEAM_TOKENS_FILE: bad }, (m) =>
      badWarnings.push(m),
    );
    expect(badRegistry.size).toBe(0);
    expect(badWarnings).toHaveLength(1);
    expect(badWarnings[0]).not.toContain(HUMAN_TOKEN);
  });
});
