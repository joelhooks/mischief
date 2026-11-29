import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect } from "effect";

import { generateCallersCommand } from "./generate-callers-command.ts";

NodeRuntime.runMain(
  generateCallersCommand(process.argv.slice(2)).pipe(
    Effect.provide(NodeServices.layer)
  )
);
