import { workerHandler } from "../../src/worker-handler.js";

export {
  CallerThinks,
  DeskWaker,
  FleetDirectory,
  PlanRun,
  Postbox,
  Schedule,
  ServiceTokenLedger,
} from "../../src/worker.js";

export default workerHandler((body) => {
  throw new Error(`the scanner broke on ${body}`);
});
