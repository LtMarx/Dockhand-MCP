import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config.js";
import { MockDockhand } from "./mock.js";

const TOKEN = "t".repeat(40);
const mock = new MockDockhand();
let child: ChildProcess;
let base: string;

before(async () => {
  await mock.start();
  const probe = createServer().listen(0);
  await new Promise(resolve => probe.once("listening", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise(resolve => probe.close(resolve));
  base = `http://127.0.0.1:${port}`;
  child = spawn("node", ["dist/index.js"], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { PATH: process.env.PATH, MCP_TRANSPORT: "http", MCP_PORT: String(port), MCP_AUTH_TOKEN: TOKEN, DOCKHAND_URL: mock.url, DOCKHAND_TOKEN: "dh_test", DOCKHAND_ENVIRONMENT: "home" }
  });
  await new Promise<void>((resolve, reject) => {
    child.stderr!.on("data", chunk => String(chunk).includes("ready") && resolve());
    child.once("exit", code => reject(new Error(`server exited with ${code}`)));
  });
});
after(() => {
  child.kill();
  mock.stop();
});

async function connect(era: "auto" | "legacy"): Promise<Client> {
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: era } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  return client;
}

describe("http", () => {
  it("is healthy without a token but serves nothing else", async () => {
    assert.equal(await (await fetch(`${base}/health`)).text(), "ok");
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };
    assert.equal((await fetch(`${base}/mcp`, init)).status, 401);
    const wrong = { ...init, headers: { ...init.headers, authorization: `Bearer ${TOKEN}x` } };
    assert.equal((await fetch(`${base}/mcp`, wrong)).status, 401);
    assert.equal(mock.calls.length, 0);
  });

  for (const era of ["auto", "legacy"] as const) {
    it(`reads and changes, ${era} protocol`, async () => {
      const count = mock.changes.length;
      const client = await connect(era);
      assert.ok(!(await client.callTool({ name: "dockhand_list_containers", arguments: {} })).isError);
      assert.ok(!(await client.callTool({ name: "dockhand_container_action", arguments: { container: "web", action: "restart" } })).isError);
      assert.equal(mock.changes.length, count + 1);
      await client.close();
    });
  }

  it("still serves a client that kept its session from before a restart", async () => {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${TOKEN}`,
        "mcp-session-id": "old", "mcp-protocol-version": "2025-06-18"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /dockhand_list_containers/);
  });

  it("refuses to start without a strong token", () => {
    const env = { DOCKHAND_URL: "http://x", MCP_TRANSPORT: "http" };
    assert.throws(() => loadConfig(env), /MCP_AUTH_TOKEN/);
    assert.throws(() => loadConfig({ ...env, MCP_AUTH_TOKEN: "short" }), /MCP_AUTH_TOKEN/);
  });
});
