#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "./config.js";
import { serveHttp } from "./http.js";
import { serverFactory } from "./server.js";

try {
  const config = loadConfig();
  if (config.http) await serveHttp(serverFactory(config), config.http);
  else serveStdio(serverFactory(config));
  // stdout carries the stdio protocol, so messages go to stderr
  console.error(`dockhand-mcp-server ready for ${config.url} (${config.readOnly ? "read only" : "changes are applied without asking"})`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
