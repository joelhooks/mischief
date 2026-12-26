import { PeonTemplates as Registry } from "../../src/peon-registry.js";
import type { Env } from "../../src/plan-run-object.js";

export {
  default,
  CallerThinks,
  DeskWaker,
  FleetDirectory,
  Peon,
  PlanRun,
  Postbox,
  Schedule,
  ServiceTokenLedger,
  WatchObject,
} from "../../src/worker.js";

export class PeonTemplates extends Registry {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "DELETE FROM peon_templates WHERE name = 'full' AND version = 2"
    );
  }
}
