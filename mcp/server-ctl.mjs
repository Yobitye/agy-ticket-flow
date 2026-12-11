#!/usr/bin/env node
// Control-plane MCP Stdio Server entrypoint for agy-ticket-flow (2 control tools).
// Enforces mode="ctl" inside both tools/list and tools/call.

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { startStdioLoop } from "./server.mjs";

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  startStdioLoop({ mode: "ctl", serverName: "ticket-flow-ctl" });
}
