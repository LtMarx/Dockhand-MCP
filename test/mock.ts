import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: any;
}

/** Imitates the parts of Dockhand's API this server uses, after its source code (v1.0.62). */
export class MockDockhand {
  calls: Call[] = [];
  /** Folders on disk that Dockhand does not know as a stack. */
  orphans: Record<string, string> = {};
  composeHash = "hash-1";
  unreachable = false;
  failDeploy = false;
  url = "";
  private server?: Server;

  containers = [
    { id: "a".repeat(64), name: "web", image: "nginx:1.27", state: "running", status: "Up 2 hours", ports: [{ IP: "0.0.0.0", PrivatePort: 80, PublicPort: 8080, Type: "tcp" }], labels: { "com.docker.compose.project": "site" } },
    { id: "b".repeat(64), name: "db", image: "postgres:17", state: "exited", status: "Exited (1) 3 minutes ago", ports: [], labels: {} },
    { id: "c".repeat(64), name: "dockhand", image: "fnsys/dockhand", state: "running", status: "Up", ports: [], labels: {}, ownContainer: true }
  ];
  stacks: any[] = [
    { name: "site", status: "running", sourceType: "internal", containerDetails: [{ name: "web", service: "web", state: "running", status: "Up", image: "nginx:1.27" }] },
    { name: "fromgit", status: "running", sourceType: "git", containerDetails: [] }
  ];

  get changes(): Call[] {
    return this.calls.filter(c => c.method !== "GET" && !c.path.endsWith("/validate"));
  }

  async start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const url = new URL(req.url!, "http://x");
      const call = { method: req.method!, path: url.pathname.replace(/^\/api/, ""), query: Object.fromEntries(url.searchParams), body: raw ? JSON.parse(raw) : undefined };
      this.calls.push(call);
      const [status, body, headers] =
        req.headers.authorization === "Bearer dh_test" ? this.route(call) : [401, { error: "Unauthorized" }];
      res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    });
    await new Promise<void>(resolve => this.server!.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): void {
    this.server?.closeAllConnections();
    this.server?.close();
  }

  private route({ method, path, body }: Call): [number, unknown, Record<string, string>?] {
    const job = "11111111-1111-4111-8111-111111111111";
    const down = this.unreachable ? { "X-Dockhand-Env-Error": "unreachable" } : undefined;
    const [, kind, name, action] = path.split("/");
    switch (`${method} /${kind}`) {
      case "GET /environments":
        return [200, [{ id: 1, name: "home", connectionType: "socket" }, { id: 2, name: "nas", connectionType: "direct" }]];
      case "GET /dashboard":
        return [200, [{ id: 1, online: true, containers: { total: 3 } }]];
      case "GET /jobs":
        return [200, {
          id: job,
          status: this.failDeploy ? "error" : "done",
          lines: [{ event: "progress", data: { type: "line", line: "Container up" } }],
          result: this.failDeploy ? { success: false, error: "port is already allocated" } : { success: true }
        }];
      case "GET /containers":
        if (!name) return [200, down ? [] : this.containers, down];
        if (action === "logs") return [200, { logs: "2026-01-01 start\n\u001b[31m2026-01-01 ERROR boom\u001b[0m\n" }];
        if (action === "inspect") {
          return [200, {
            Id: name, Name: "/db", State: { Status: "exited", ExitCode: 1 },
            Config: { Image: "postgres:17", Env: ["POSTGRES_PASSWORD=hunter2", "TZ=Europe/Amsterdam", "URL=postgres://me:hunter2@db/x"], Cmd: ["run", "--password", "hunter2", "--api-token=hunter2"] },
            HostConfig: {}, NetworkSettings: {}
          }];
        }
        break;
      case "GET /stacks":
        if (!name) return [200, down ? [] : this.stacks, down];
        if (action === "compose") return [200, { content: "services:\n  web:\n    image: nginx:1.27\n", hash: this.composeHash }];
        if (action === "env") return [200, { variables: [{ key: "TZ", value: "UTC", isSecret: false }, { key: "X", value: "***", isSecret: true }] }];
        if (action === "delete-preview") {
          const known = this.stacks.find(s => s.name === name);
          return [200, { sourceType: known?.sourceType ?? null, stackDir: known ? `/data/stacks/${name}` : (this.orphans[name] ?? null), gitDir: null, namedVolumes: [] }];
        }
        break;
      case "POST /stacks":
        if (action === "validate") return [200, { findings: [{ severity: "info", message: "No health check" }, { severity: "error", message: "Mounts docker.sock" }] }];
        return [200, !name && body.start === false ? { success: true, started: false } : { jobId: job }];
      case "PUT /stacks":
        if (body.expectedHash !== this.composeHash) return [409, { error: "The compose file changed on disk since it was opened" }];
        return [200, { jobId: job }];
      case "POST /containers":
      case "DELETE /containers":
        return [200, { success: true, id: "d".repeat(64) }];
    }
    return [404, { error: "Not found" }];
  }
}
