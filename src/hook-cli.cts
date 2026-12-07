#!/usr/bin/env node
/** Installed Stop entry point. Its dependencies use Node built-ins only. */
import { dispatchStop } from "./stop.js";

void dispatchStop().then((code) => {
  process.exitCode = code;
});
