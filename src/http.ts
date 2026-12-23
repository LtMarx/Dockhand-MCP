import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";

const sha256 = (value: string) => createHash("sha256").update(value).digest();

function reply(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res
    .writeHead(status, { "content-type": "application/json", ...headers })
    .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

/** Streamable HTTP on /mcp behind a mandatory bearer token, plus an open /health without details. */
export async function serveHttp(createMcpServer: () => McpServer, options: { port: number; authToken: string }): Promise<Server> {
  const expected = sha256(`Bearer ${options.authToken}`);
  // Every request stands on its own, so clients keep working after a restart of this server.
  const mcp = toNodeHandler(createMcpHandler(createMcpServer, { legacy: "stateless" }));

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url?.split("?")[0];
    if (path === "/health") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    // Checked before the body is read. Hashing first gives equal lengths for the constant-time comparison.
    if (!timingSafeEqual(sha256(req.headers.authorization ?? ""), expected)) {
      return reply(res, 401, "Missing or wrong access token", { "www-authenticate": "Bearer" });
    }
    if (path !== "/mcp") return reply(res, 404, "Not found; the MCP endpoint is /mcp");
    await mcp(req, res);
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
