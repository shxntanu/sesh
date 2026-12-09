#!/usr/bin/env bun
import { runCli } from "../src/index.ts";

await runCli(process.argv.slice(2));
