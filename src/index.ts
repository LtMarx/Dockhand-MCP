#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "./config.js";
import { serverFactory } from "./server.js";

try {
  const config = loadConfig();
  serveStdio(serverFactory(config));
  // stdout carries the protocol, so messages go to stderr
  console.error(`dockhand-mcp-server ready for ${config.url} (write mode: ${config.writeMode})`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
