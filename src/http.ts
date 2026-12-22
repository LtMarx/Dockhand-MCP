import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { createMcpHandler, isInitializeRequest, isLegacyRequest, type McpServer } from "@modelcontextprotocol/server";

const IDLE_MS = 30 * 60_000;
const MAX_SESSIONS = 100;

interface Session {
  transport: NodeStreamableHTTPServerTransport;
  open: number;
  lastActive: number;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();

function reply(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res
    .writeHead(status, { "content-type": "application/json", ...headers })
    .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

/** Streamable HTTP on /mcp behind a mandatory bearer token, plus an open /health without details. */
export async function serveHttp(createMcpServer: () => McpServer, options: { port: number; authToken: string }): Promise<Server> {
  const expected = sha256(`Bearer ${options.authToken}`);
  const modern = toNodeHandler(createMcpHandler(createMcpServer, { legacy: "reject" }));

  // Clients on the 2025 protocol need a session: that is the channel approval questions travel over.
  const sessions = new Map<string, Session>();
  async function legacy(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const id = req.headers["mcp-session-id"];
    const session = typeof id === "string" ? sessions.get(id) : undefined;
    if (session) {
      session.open++;
      session.lastActive = Date.now();
      res.on("close", () => {
        session.open--;
        session.lastActive = Date.now();
      });
      return session.transport.handleRequest(req, res, body);
    }
    if (id) return reply(res, 404, "Session not found");
    if (!isInitializeRequest(body)) return reply(res, 400, "Bad Request: session id required");
    if (sessions.size >= MAX_SESSIONS) return reply(res, 503, "Too many open sessions");
    const transport: NodeStreamableHTTPServerTransport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: newId => void sessions.set(newId, { transport, open: 0, lastActive: Date.now() })
    });
    transport.onclose = () => void (transport.sessionId && sessions.delete(transport.sessionId));
    await createMcpServer().connect(transport);
    await transport.handleRequest(req, res, body);
  }

  const cleanup = setInterval(() => {
    for (const session of sessions.values()) {
      if (session.open === 0 && session.lastActive < Date.now() - IDLE_MS) session.transport.close().catch(console.error);
    }
  }, 60_000);
  cleanup.unref();

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url?.split("?")[0];
    if (path === "/health") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    // Checked before the body is read. Hashing first gives equal lengths for the constant-time comparison.
    if (!timingSafeEqual(sha256(req.headers.authorization ?? ""), expected)) {
      return reply(res, 401, "Missing or wrong access token", { "www-authenticate": "Bearer" });
    }
    if (path !== "/mcp") return reply(res, 404, "Not found; the MCP endpoint is /mcp");
    const request = await toWebRequest(req);
    const isLegacy = await isLegacyRequest(request);
    const body: unknown = req.method === "POST" ? await request.json().catch(() => undefined) : undefined;
    await (isLegacy ? legacy(req, res, body) : modern(req, res, body));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(error => {
      console.error("Request failed:", error instanceof Error ? error.message : error);
      if (!res.headersSent) reply(res, 500, "Internal error");
      else res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, () => {
      server.off("error", reject);
      resolve();
    });
  });

  // As PID 1 in a container, Node ignores SIGTERM unless it is handled.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => process.exit(0));
  return server;
}
