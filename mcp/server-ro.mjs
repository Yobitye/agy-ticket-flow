#!/usr/bin/env node
// Read-only MCP Stdio Server entrypoint for agy-ticket-flow (11 read-only tools).
// Enforces mode="ro" inside both tools/list and tools/call.

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { startStdioLoop } from "./server.mjs";

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  startStdioLoop({ mode: "ro", serverName: "ticket-flow-ro" });
}
