import { afterEach, describe, expect, it } from "vitest";
import { cleanupHarnesses, postJson, startHarness } from "./http-harness.js";

afterEach(cleanupHarnesses);

describe("presence — http", () => {
  it("POST /team/v1/presence/heartbeat and GET /team/v1/presence", async () => {
    const h = await startHarness();
    const hb = await h.request(
      "/team/v1/presence/heartbeat",
      postJson({ workspaceId: "ws", actorRef: "u", isOwner: true, clientId: "c1", surface: "web" }),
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
});
