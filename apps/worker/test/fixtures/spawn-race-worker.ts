import { PeonTemplates as Registry } from "../../src/peon-registry.js";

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
  private readonly both = Promise.withResolvers<boolean>();
  private arrived = false;

  // @effect-diagnostics-next-line asyncFunction:off -- Interleave real registry RPCs at the claim boundary in workerd.
  override async claim(entry: Parameters<Registry["claim"]>[0]) {
    if (entry.peonId === "paired") {
      if (this.arrived) {
        this.both.resolve(true);
      }

      this.arrived = true;
      await this.both.promise;
    } else {
      const saved = await this.save({
        name: "full",
        extends: entry.template,
        overrides: { limits: { pids: 777 }, model: "sol" },
      });

      await super.claim({
        ...entry,
        template: { name: saved.name, version: saved.version },
      });
    }

    return await super.claim(entry);
  }
}
