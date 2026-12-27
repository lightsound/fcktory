#!/usr/bin/env node
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { runCli } from "../src/cli/cli.ts";
import { runMain } from "../src/cli/main.ts";

runCli(process.argv.slice(2)).pipe(Effect.provide(NodeServices.layer), runMain);
