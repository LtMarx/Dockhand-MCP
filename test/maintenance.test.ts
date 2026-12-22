import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { type Config, loadConfig } from "../src/config.js";
import { editEnvFile } from "../src/envfile.js";
import { serverFactory } from "../src/server.js";
import { MockDockhand } from "./mock.js";

let mock: MockDockhand;
let clients: Client[];
let shown: string;
beforeEach(async () => {
  mock = new MockDockhand();
  clients = [];
  shown = "";
  await mock.start();
});
afterEach(async () => {
  await Promise.all(clients.map(c => c.close()));
  mock.stop();
});

/** In-process, which is faster than a child process; server.test.ts and http.test.ts cover the real transports. */
async function connect(options: { approve?: boolean; onAsk?: () => void; config?: Partial<Config> } = {}) {
  const config = { ...loadConfig({ DOCKHAND_URL: mock.url, DOCKHAND_TOKEN: "dh_test", DOCKHAND_ENVIRONMENT: "home" }), ...options.config };
  const handler = createMcpHandler(serverFactory(config));
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: "auto" }, capabilities: { elicitation: { form: {} } } });
  client.setRequestHandler("elicitation/create", async request => {
    shown = request.params.message;
    options.onAsk?.();
    return { action: "accept", content: { approve: options.approve ?? true } };
  });
  await client.connect(new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), { fetch: (url, init) => handler.fetch(new Request(url, init)) }));
  clients.push(client);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: `dockhand_${name}`, arguments: args });
    return { error: result.isError === true, text: (result.content as { text: string }[])[0].text };
  };
}

describe("maintenance, reading", () => {
  it("checks the connection and tells what is wrong", async () => {
    const good = await (await connect())("check_connection");
    assert.ok(!good.error, good.text);
    assert.deepEqual(JSON.parse(good.text).environments[0], { name: "home", online: true });
    const badToken = await (await connect({ config: { token: "dh_wrong" } }))("check_connection");
    assert.ok(badToken.error);
    assert.equal(JSON.parse(badToken.text).reachable, true);
    assert.match(badToken.text, /DOCKHAND_TOKEN/);
    const down = await (await connect({ config: { url: "http://127.0.0.1:1" } }))("check_connection");
    assert.equal(JSON.parse(down.text).reachable, false);
  });

  it("summarises disk usage", async () => {
    const report = JSON.parse((await (await connect())("get_disk_usage")).text);
    assert.equal(report.volumes, "5.00 GB");
    assert.equal(report.unused_images.count, 2);
    assert.equal(report.largest_images[0].image, "old:1");
  });

  it("lists vulnerabilities with paging and grouping", async () => {
    const call = await connect();
    const list = JSON.parse((await call("list_vulnerabilities", { severity: ["critical", "high"], limit: 1 })).text);
    assert.equal(list.next_offset, 1);
    assert.equal(list.items[0].fixed_in, "no fix yet");
    assert.equal(mock.calls.at(-1)!.query.severity, "critical,high");
    assert.equal(JSON.parse((await call("list_vulnerabilities", { group_by: "container" })).text).items[0].critical, 1);
  });

  it("shows deploy history and a log", async () => {
    const call = await connect();
    assert.match((await call("get_deploys", { stack: "site" })).text, /port in use/);
    assert.match((await call("get_deploys", { stack: "site", run_id: 7 })).text, /\n\nplain log$/);
    assert.ok((await call("get_deploys", { stack: "site", run_id: 8 })).error);
  });
});

describe("maintenance, changing", () => {
  it("changes one variable and keeps all others, hidden secrets included", async () => {
    const result = await (await connect())("update_stack_variables", { stack: "site", set: [{ key: "LEVEL", value: "debug" }, { key: "NEW", value: "s3cret", secret: true }] });
    assert.ok(!result.error, result.text);
    assert.equal(mock.envFile, "# keep me\nTZ=UTC\nLEVEL=debug\n");
    assert.deepEqual(mock.changes[1].body.variables, [{ key: "X", value: "***", isSecret: true }, { key: "NEW", value: "s3cret", isSecret: true }]);
    assert.match(shown, /LEVEL: info -> debug/);
    assert.doesNotMatch(shown, /s3cret/);
  });

  it("keeps a secret variable secret", async () => {
    await (await connect())("update_stack_variables", { stack: "site", set: [{ key: "X", value: "newvalue" }] });
    assert.doesNotMatch(shown, /newvalue/);
    assert.equal(mock.changes.length, 1);
    assert.deepEqual(mock.changes[0].body.variables, [{ key: "X", value: "newvalue", isSecret: true }]);
  });

  it("sends all variables of a Git stack to Dockhand's own store", async () => {
    const result = await (await connect())("update_stack_variables", { stack: "fromgit", remove: ["LEVEL"] });
    assert.ok(!result.error, result.text);
    assert.deepEqual(mock.changes.map(c => c.path), ["/stacks/fromgit/env"]);
    assert.deepEqual(mock.changes[0].body.variables.map((v: { key: string }) => v.key), ["TZ", "X"]);
  });

  it("says so when only part was saved", async () => {
    mock.failStoredVariables = true;
    const result = await (await connect())("update_stack_variables", { stack: "site", set: [{ key: "LEVEL", value: "debug" }, { key: "X", value: "n" }], redeploy: true });
    assert.ok(result.error);
    assert.match(result.text, /Only partly done\. Already saved: the \.env file/);
    assert.ok(!mock.changes.some(c => c.path.endsWith("/deploy")));
  });

  it("shows Git changes before deploying, compose file first, and says what is not shown", async () => {
    const result = await (await connect())("deploy_git_stack", { stack: "fromgit" });
    assert.ok(!result.error, result.text);
    assert.match(shown, /-image: a:1\n\+image: a:2/);
    assert.match(shown, /NOT SHOWN here[^\n]*\n- big\.lock/);
    assert.deepEqual(mock.changes.map(c => c.path), ["/git/stacks/5/deploy"]);
  });

  it("does not deploy when a newer commit arrived after the question", async () => {
    const result = await (await connect({ onAsk: () => (mock.composeHash = "newer") }))("deploy_git_stack", { stack: "fromgit" });
    assert.match(result.text, /situation changed/);
    assert.equal(mock.changes.length, 0);
  });

  it("cleans up untagged images by default and everything unused only on request", async () => {
    const call = await connect();
    await call("prune_images");
    assert.doesNotMatch(shown, /old:1/);
    assert.equal(mock.changes[0].query.dangling, "true");
    await call("prune_images", { all_unused: true });
    assert.match(shown, /old:1/);
    assert.doesNotMatch(shown, /nginx/);
    assert.equal(mock.changes[1].query.dangling, "false");
  });

  it("scans known images only", async () => {
    const call = await connect();
    assert.ok((await call("scan_images", { image: "nope:1" })).error);
    assert.ok(!(await call("scan_images", { image: "nginx:1.27" })).error);
    assert.ok(!(await call("scan_images")).error);
    assert.deepEqual(mock.changes.map(c => c.path), ["/images/scan", "/vulnerabilities/scan-all"]);
  });

  it("changes nothing without approval", async () => {
    const call = await connect({ approve: false });
    for (const [name, args] of [["prune_images", {}], ["scan_images", {}], ["deploy_git_stack", { stack: "fromgit" }], ["update_stack_variables", { stack: "site", remove: ["TZ"] }]] as const) {
      assert.ok((await call(name, args)).error, name);
    }
    assert.equal(mock.changes.length, 0);
  });

  it("checks for updates without a question", async () => {
    assert.ok(!(await (await connect({ approve: false }))("check_updates")).error);
    assert.equal(shown, "");
  });
});

describe(".env editing", () => {
  it("quotes values literally and refuses what it cannot edit safely", () => {
    assert.equal(editEnvFile("", [{ key: "A", value: "a $B #c" }], []), "A='a $B #c'\n");
    assert.equal(editEnvFile("export A=1\nA=2\n#A=3\n", [{ key: "A", value: "9" }], []), "A=9\n#A=3\n");
    assert.equal(editEnvFile("A=1\n", [], ["A"]), "");
    assert.throws(() => editEnvFile('KEY="line1\nA=x"\n', [{ key: "A", value: "1" }], []), /several lines/);
    assert.throws(() => editEnvFile("", [{ key: "A", value: "it's" }], []), /single quote/);
  });
});
