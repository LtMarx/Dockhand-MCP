import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ApprovalStore } from "../src/approval.js";
import { assertSelfContained } from "../src/compose.js";
import { loadConfig } from "../src/config.js";
import { plain } from "../src/format.js";
import { toUnixTime } from "../src/tools/read.js";
import { containerRisks } from "../src/tools/write.js";
import { MockDockhand } from "./mock.js";

type Answer = { action: "accept"; content: { approve: boolean } } | { action: "decline" | "cancel" };
const YES: Answer = { action: "accept", content: { approve: true } };
const COMPOSE = "services:\n  app:\n    image: redis:8\n";

let mock: MockDockhand;
let clients: Client[];
beforeEach(async () => {
  mock = new MockDockhand();
  clients = [];
  await mock.start();
});
afterEach(async () => {
  await Promise.all(clients.map(c => c.close()));
  mock.stop();
});

/** Starts the built server as a real stdio process. */
async function connect(options: { mode?: string; era?: "auto" | "legacy"; token?: string; answer?: (message: string) => Answer } = {}) {
  const client = new Client(
    { name: "test", version: "1" },
    { versionNegotiation: { mode: options.era ?? "auto" }, capabilities: options.answer ? { elicitation: { form: {} } } : {} }
  );
  const { answer } = options;
  if (answer) client.setRequestHandler("elicitation/create", async request => answer(request.params.message));
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: ["dist/index.js"],
      stderr: "ignore",
      env: {
        ...getDefaultEnvironment(),
        DOCKHAND_URL: mock.url,
        DOCKHAND_TOKEN: options.token ?? "dh_test",
        DOCKHAND_ENVIRONMENT: "home",
        ...(options.mode ? { DOCKHAND_WRITE_MODE: options.mode } : {})
      }
    })
  );
  clients.push(client);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: `dockhand_${name}`, arguments: args });
    const block = (result.content as { type: string; text: string }[])[0];
    return { error: result.isError === true, text: block.text };
  };
}

describe("reading", () => {
  it("filters containers and works in another environment", async () => {
    const call = await connect();
    const { text } = await call("list_containers", { state: "exited" });
    assert.deepEqual(JSON.parse(text).items.map((c: { name: string }) => c.name), ["db"]);
    await call("list_containers", { environment: "nas" });
    assert.equal(mock.calls.at(-1)?.query.env, "2");
    assert.match((await call("list_containers", { environment: "moon" })).text, /Available: home/);
  });

  it("hides secrets in container details", async () => {
    const { text } = await (await connect())("get_container", { container: "db" });
    assert.doesNotMatch(text, /hunter2/);
    assert.match(text, /Europe\/Amsterdam/);
  });

  it("cleans and filters logs and converts times", async () => {
    const { text } = await (await connect())("get_logs", { container: "db", contains: "error", since: "1h" });
    assert.match(text, /\n2026-01-01 ERROR boom$/);
    assert.match(mock.calls.at(-1)!.query.since, /^\d{10}$/);
  });

  it("reports an unreachable host instead of an empty list", async () => {
    mock.unreachable = true;
    const result = await (await connect())("list_containers");
    assert.ok(result.error);
    assert.match(result.text, /cannot reach the Docker daemon/);
  });

  it("explains a wrong token without repeating it", async () => {
    const result = await (await connect({ token: "dh_wrong" }))("list_stacks");
    assert.match(result.text, /DOCKHAND_TOKEN/);
    assert.doesNotMatch(result.text, /dh_wrong/);
  });
});

for (const era of ["auto", "legacy"] as const) {
  describe(`approval, ${era} protocol`, () => {
    it("shows the full plan and applies it after a yes", async () => {
      let shown = "";
      const call = await connect({ era, answer: m => ((shown = m), YES) });
      const result = await call("create_stack", { name: "cache", compose: COMPOSE, variables: [{ key: "PW", value: "s3cret", secret: true }] });
      assert.ok(!result.error, result.text);
      assert.match(shown, /CREATE STACK "cache" on home/);
      assert.match(shown, /ERROR: Mounts docker\.sock/);
      assert.ok(shown.includes(COMPOSE.trim()));
      assert.doesNotMatch(shown, /s3cret/);
      assert.equal(mock.changes.length, 1);
      assert.equal(mock.changes[0].body.envVars[0].value, "s3cret");
    });

    for (const answer of [{ action: "decline" }, { action: "cancel" }, { action: "accept", content: { approve: false } }] as Answer[]) {
      it(`changes nothing after ${JSON.stringify(answer)}`, async () => {
        const result = await (await connect({ era, answer: () => answer }))("container_action", { container: "web", action: "stop" });
        assert.ok(result.error);
        assert.match(result.text, /did not approve/);
        assert.equal(mock.changes.length, 0);
      });
    }

    it("changes nothing when the client cannot ask", async () => {
      const result = await (await connect({ era }))("stack_action", { stack: "site", action: "down" });
      assert.ok(result.error);
      assert.match(result.text, /cannot show approval questions/);
      assert.equal(mock.changes.length, 0);
    });

    it("rejects an approval when the situation changed meanwhile", async () => {
      const call = await connect({ era, answer: () => ((mock.composeHash = "hash-2"), YES) });
      const result = await call("update_stack", { stack: "site", compose: COMPOSE });
      assert.match(result.text, /situation changed/);
      assert.equal(mock.changes.length, 0);
    });
  });
}

describe("write tools", () => {
  it("refuses to create over an existing stack or folder", async () => {
    mock.orphans.old = "/data/stacks/home/old";
    const call = await connect({ answer: () => assert.fail("must not ask") });
    assert.match((await call("create_stack", { name: "site", compose: COMPOSE })).text, /already exists/);
    assert.match((await call("create_stack", { name: "old", compose: COMPOSE })).text, /would erase it/);
    mock.unreachable = true;
    assert.ok((await call("create_stack", { name: "new", compose: COMPOSE })).error);
    assert.equal(mock.changes.length, 0);
  });

  it("shows a diff and guards the update with the file hash", async () => {
    let shown = "";
    const call = await connect({ answer: m => ((shown = m), YES) });
    const result = await call("update_stack", { stack: "site", compose: "services:\n  web:\n    image: nginx:1.28\n" });
    assert.ok(!result.error, result.text);
    assert.match(shown, /-    image: nginx:1\.27\n\+    image: nginx:1\.28/);
    assert.equal(mock.changes[0].body.expectedHash, "hash-1");
  });

  it("protects Dockhand itself, git stacks and running containers", async () => {
    const call = await connect({ answer: () => assert.fail("must not ask") });
    assert.match((await call("container_action", { container: "dockhand", action: "restart" })).text, /Dockhand itself/);
    assert.match((await call("update_stack", { stack: "fromgit", compose: COMPOSE })).text, /Git/);
    assert.match((await call("container_action", { container: "web", action: "remove" })).text, /Stop it first/);
  });

  it("acts on the full container id and never forces removal", async () => {
    const result = await (await connect({ answer: () => YES }))("container_action", { container: "db", action: "remove" });
    assert.ok(!result.error, result.text);
    assert.deepEqual([mock.changes[0].method, mock.changes[0].path, mock.changes[0].query], ["DELETE", `/containers/${"b".repeat(64)}`, { env: "1" }]);
  });

  it("creates a container and names its risks", async () => {
    let shown = "";
    const call = await connect({ answer: m => ((shown = m), YES) });
    const result = await call("create_container", { name: "mon", image: "x/mon", ports: [{ host_port: 81, container_port: 80 }], volumes: ["/var/run/docker.sock:/s:ro"] });
    assert.ok(!result.error, result.text);
    assert.match(shown, /HIGH: \/var\/run\/docker\.sock/);
    assert.deepEqual(mock.changes[0].body.ports, { "80/tcp": { HostPort: "81" } });
  });

  it("reports a failed deployment as an error", async () => {
    mock.failDeploy = true;
    const result = await (await connect({ answer: () => YES }))("stack_action", { stack: "site", action: "deploy", pull_images: true });
    assert.ok(result.error);
    assert.match(result.text, /port is already allocated[\s\S]*Container up/);
  });
});

describe("other write modes", () => {
  it("off registers no write tools", async () => {
    await connect({ mode: "off" });
    const { tools } = await clients[0].listTools();
    assert.ok(tools.length > 5);
    assert.ok(tools.every(t => t.annotations?.readOnlyHint === true));
  });

  it("client mode needs a preview, the same arguments, and allows one use", async () => {
    const call = await connect({ mode: "client" });
    const args = { container: "web", action: "stop" };
    const preview = await call("container_action", args);
    assert.match(preview.text, /^PREVIEW/);
    const code = /confirmation_code="(\w+)"/.exec(preview.text)![1];
    assert.ok((await call("container_action", { ...args, container: "db", confirmation_code: code })).error);
    assert.ok((await call("container_action", { ...args, confirmation_code: code })).error, "a misused code is spent");
    assert.equal(mock.changes.length, 0);

    const second = /confirmation_code="(\w+)"/.exec((await call("container_action", args)).text)![1];
    assert.ok(!(await call("container_action", { ...args, confirmation_code: second })).error);
    assert.ok((await call("container_action", { ...args, confirmation_code: second })).error);
    assert.equal(mock.changes.length, 1);
  });
});

describe("units", () => {
  it("expires approvals", () => {
    let now = 0;
    const store = new ApprovalStore(() => now);
    const plan = { summary: "s", payload: 1, execute: async () => assert.fail() };
    const id = store.issue(plan);
    now = 11 * 60_000;
    assert.equal(store.redeem(id, plan), false);
  });

  it("refuses compose files that pull in other files", () => {
    assertSelfContained(COMPOSE);
    assert.throws(() => assertSelfContained(`{"include": ["https://example.com/x"], "services": {}}`), /include/);
    assert.throws(() => assertSelfContained("services:\n  a:\n    extends: {file: b.yml, service: x}\n"), /extends/);
    assert.throws(() => assertSelfContained("a: [\n"), /YAML/);
  });

  it("strips characters that could disguise an approval text", () => {
    assert.equal(plain("a\u001b[2Kb\u202ec\rd\ne"), "abcd\ne");
  });

  it("parses times", () => {
    assert.equal(toUnixTime("2h", 7_200_000), 0);
    assert.throws(() => toUnixTime("yesterday"));
  });

  it("flags risky mounts", () => {
    const risks = (volume: string) => containerRisks({ image: "a:1", volumes: [volume], ports: [] });
    for (const v of ["/:/host", "/etc:/e", "/srv/../:/x", "/var/run:/r"]) assert.match(risks(v)[0], /^HIGH/, v);
    assert.deepEqual(risks("data:/data"), []);
  });

  it("validates configuration", () => {
    assert.throws(() => loadConfig({}), /DOCKHAND_URL/);
    assert.throws(() => loadConfig({ DOCKHAND_URL: "http://x", DOCKHAND_WRITE_MODE: "yes" }), /WRITE_MODE/);
    assert.equal(loadConfig({ DOCKHAND_URL: "http://x:3000/" }).writeMode, "approve");
  });
});
