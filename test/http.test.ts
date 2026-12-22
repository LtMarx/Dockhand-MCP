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

async function connect(era: "auto" | "legacy", approve?: boolean): Promise<Client> {
  const client = new Client(
    { name: "test", version: "1" },
    { versionNegotiation: { mode: era }, capabilities: approve === undefined ? {} : { elicitation: { form: {} } } }
  );
  if (approve !== undefined) client.setRequestHandler("elicitation/create", async () => ({ action: "accept", content: { approve } }));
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
    it(`reads and asks approval, ${era} protocol`, async () => {
      const args = { name: "dockhand_container_action", arguments: { container: "web", action: "restart" } };
      const count = mock.changes.length;
      const no = await connect(era, false);
      assert.ok(!(await no.callTool({ name: "dockhand_list_containers", arguments: {} })).isError);
      assert.ok((await no.callTool(args)).isError);
      const mute = await connect(era);
      assert.ok((await mute.callTool(args)).isError);
      assert.equal(mock.changes.length, count);
      const yes = await connect(era, true);
      assert.ok(!(await yes.callTool(args)).isError);
      assert.equal(mock.changes.length, count + 1);
      await Promise.all([no, mute, yes].map(c => c.close()));
    });
  }

  it("refuses to start without a strong token", () => {
    const env = { DOCKHAND_URL: "http://x", MCP_TRANSPORT: "http" };
    assert.throws(() => loadConfig(env), /MCP_AUTH_TOKEN/);
    assert.throws(() => loadConfig({ ...env, MCP_AUTH_TOKEN: "short" }), /MCP_AUTH_TOKEN/);
  });
});
