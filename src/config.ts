/**
 * off:     write tools are not registered at all.
 * approve: every change is shown to the user through MCP elicitation; without an explicit yes nothing happens.
 * client:  for MCP clients without elicitation. Two calls (preview, then confirm), where the
 *          client's own tool-permission prompt is what involves the human.
 */
export type WriteMode = "off" | "approve" | "client";

export interface Config {
  url: string;
  token?: string;
  defaultEnvironment?: string;
  writeMode: WriteMode;
  /** Set when the server listens on the network instead of stdio. */
  http?: { port: number; authToken: string };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const rawUrl = env.DOCKHAND_URL?.trim();
  if (!rawUrl) throw new Error("DOCKHAND_URL is required, e.g. http://192.168.1.10:3000");
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`DOCKHAND_URL is not a valid URL: ${rawUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("DOCKHAND_URL must start with http:// or https://");
  }

  const writeMode = env.DOCKHAND_WRITE_MODE?.trim() || "approve";
  if (writeMode !== "off" && writeMode !== "approve" && writeMode !== "client") {
    throw new Error(`DOCKHAND_WRITE_MODE must be off, approve or client (got "${writeMode}")`);
  }

  const transport = env.MCP_TRANSPORT?.trim() || "stdio";
  if (transport !== "stdio" && transport !== "http") throw new Error(`MCP_TRANSPORT must be stdio or http (got "${transport}")`);
  let http: Config["http"];
  if (transport === "http") {
    // No open mode: whoever reaches this port can manage every Docker host.
    const authToken = env.MCP_AUTH_TOKEN?.trim() ?? "";
    if (authToken.length < 32) throw new Error("MCP_AUTH_TOKEN of at least 32 characters is required with MCP_TRANSPORT=http; create one with: openssl rand -hex 32");
    const port = Number(env.MCP_PORT?.trim() || 8765);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("MCP_PORT must be a port number");
    http = { port, authToken };
  }

  return {
    http,
    url: url.origin + url.pathname.replace(/\/+$/, ""),
    token: env.DOCKHAND_TOKEN?.trim() || undefined,
    defaultEnvironment: env.DOCKHAND_ENVIRONMENT?.trim() || undefined,
    writeMode
  };
}
