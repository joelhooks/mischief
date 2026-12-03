import { FleetDirectory as Directory } from "../../src/worker.js";

export {
  default,
  CallerThinks,
  DeskWaker,
  PlanRun,
  Postbox,
  Schedule,
  ServiceTokenLedger,
} from "../../src/worker.js";

export class FleetDirectory extends Directory {
  private writes = 0;

  protected override waitForEvidence(task: Promise<void>) {
    this.writes += 1;

    if (this.writes === 2) {
      throw new Error("Injected evidence waitUntil failure");
    }

    super.waitForEvidence(task);
  }
}
