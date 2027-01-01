import { afterEach, describe, expect, it } from "vitest";
import { parseTeamTokens } from "../../src/surfaces/http/team-auth.js";
import { cleanupHarnesses, postJson, startHarness } from "./http-harness.js";

afterEach(cleanupHarnesses);

const HUMAN_TOKEN = "human-token-0123456789abcdef0123456789";
const MEMBER_TOKEN = "member-token-0123456789abcdef012345678";
const TEAM_TOKENS = parseTeamTokens(
  JSON.stringify({
    [HUMAN_TOKEN]: {
      kind: "human",
      id: "multica:user:11111111-1111-4111-8111-111111111111",
      isOwner: true,
    },
    [MEMBER_TOKEN]: { kind: "member", id: "multica:agent:22222222-2222-4222-8222-222222222222" },
  }),
);
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describe("presence — http", () => {
  it("POST /team/v1/presence/heartbeat and GET /team/v1/presence", async () => {
    const h = await startHarness({ teamTokens: TEAM_TOKENS });
    // Body isOwner is ignored: the human credential carries isOwner.
    const hb = await h.request(
      "/team/v1/presence/heartbeat",
      postJson(
        { workspaceId: "ws", actorRef: "u", isOwner: false, clientId: "c1", surface: "web" },
        auth(HUMAN_TOKEN),
      ),
    );
    expect(hb.status).toBe(200);
    const hbBody = await hb.json();
    expect(hbBody.ok).toBe(true);
    expect(hbBody.state).toBe("online");
    expect(Array.isArray(hbBody.surfaces)).toBe(true);

    const get = await h.request("/team/v1/presence?workspaceId=ws");
    expect(get.status).toBe(200);
    const getBody = await get.json();
    expect(getBody.ok).toBe(true);
    expect(getBody.state).toBe("online");

    const missing = await h.request("/team/v1/presence");
    expect(missing.status).toBe(400);
  });

  it("rejects an unauthenticated heartbeat and ignores isOwner on a member credential", async () => {
    const h = await startHarness({ teamTokens: TEAM_TOKENS });
    const anon = await h.request(
      "/team/v1/presence/heartbeat",
      postJson({ workspaceId: "ws", actorRef: "u", isOwner: true, clientId: "c1", surface: "web" }),
    );
    expect(anon.status).toBe(401);
    expect(await anon.json()).toMatchObject({ ok: false, code: "UNAUTHORIZED" });
    expect((await (await h.get("/team/v1/presence?workspaceId=ws")).json()).state).toBe("offline");

    const member = await h.request(
      "/team/v1/presence/heartbeat",
      postJson(
        { workspaceId: "ws", actorRef: "u", isOwner: true, clientId: "c1", surface: "web" },
        auth(MEMBER_TOKEN),
      ),
    );
    expect(member.status).toBe(200);
    expect(await member.json()).toMatchObject({ ok: true, state: "offline" });
  });
});
