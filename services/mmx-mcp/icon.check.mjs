// Run: npm test. Icon assets + serverInfo.icons (M-1145): the icons are public
// (served before auth at /icon.svg|/icon.png and under /mmx/) and advertised in
// the MCP initialize result as a data: URI plus the public URL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

const icons = await import("./icons.mjs");

test("icon assets exist and are served from the expected paths", () => {
  const png = readFileSync(new URL("./assets/icon.png", import.meta.url));
  const svg = readFileSync(new URL("./assets/icon.svg", import.meta.url));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), 256);
  assert.equal(png.readUInt32BE(20), 256);
  assert.match(svg.toString("utf8"), /<svg[^>]+width="256"/);
  assert.deepEqual(icons.iconFile("/icon.png"), { type: "image/png", body: png });
  assert.deepEqual(icons.iconFile("/icon.svg"), { type: "image/svg+xml", body: svg });
  assert.equal(icons.iconFile("/icon.ico"), null);
});

test("iconEntries prefers the data: URI and honours MMX_ICON_URL / MMX_ICON_DATA_URI", () => {
  const png = readFileSync(new URL("./assets/icon.png", import.meta.url));
  const list = icons.iconEntries({});
  assert.equal(list.length, 2);
  assert.equal(list[0].src, `data:image/png;base64,${png.toString("base64")}`);
  assert.equal(list[0].mimeType, "image/png");
  assert.deepEqual(list[0].sizes, ["256x256"]);
  assert.equal(list[1].src, "https://multica.ddvnguyen.com/mmx/icon.png");
  assert.deepEqual(
    icons.iconEntries({ MMX_ICON_URL: "" }).map((i) => i.src.startsWith("data:")),
    [true],
  );
  assert.deepEqual(
    icons
      .iconEntries({ MMX_ICON_DATA_URI: "0", MMX_ICON_URL: "https://example.test/mmx/icon.png" })
      .map((i) => i.src),
    ["https://example.test/mmx/icon.png"],
  );
});

test("a running server serves the icons without auth and advertises them in initialize", async () => {
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: import.meta.dirname,
    env: {
      PATH: process.env.PATH,
      HOST: "127.0.0.1",
      PORT: "0",
      MULTICA_URL: "http://127.0.0.1:9",
      MULTICA_TOKEN: "mul_owner_pat",
      MULTICA_WORKSPACE_ID: "ws-1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const port = await new Promise((resolve, reject) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => reject(new Error(`server did not start: ${err}`)), 5000);
      child.stdout.on("data", (d) => {
        out += d;
        const m = /http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(out);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.stderr.on("data", (d) => (err += d));
      child.on("exit", (code) => reject(new Error(`server exited ${code}: ${err}`)));
    });
    const base = `http://127.0.0.1:${port}`;
    const png = await fetch(`${base}/icon.png`);
    assert.equal(png.status, 200);
    assert.equal(png.headers.get("content-type"), "image/png");
    assert.equal((await png.arrayBuffer()).byteLength, icons.iconBytes.png);
    const svg = await fetch(`${base}/mmx/icon.svg`);
    assert.equal(svg.status, 200);
    assert.equal(svg.headers.get("content-type"), "image/svg+xml");
    assert.match(await svg.text(), /MMX/);
    assert.equal((await fetch(`${base}/icon.png`, { method: "POST" })).status, 405);

    const init = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "icon-check", version: "0" },
        },
      }),
    });
    assert.equal(init.status, 200);
    const payload = await init.json();
    const info = payload.result?.serverInfo;
    assert.equal(info?.name, "mmx");
    assert.equal(info.icons.length, 2);
    assert.match(info.icons[0].src, /^data:image\/png;base64,/);
    assert.equal(info.icons[1].src, "https://multica.ddvnguyen.com/mmx/icon.png");
  } finally {
    child.kill("SIGTERM");
  }
});
