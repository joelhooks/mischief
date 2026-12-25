// @effect-diagnostics asyncFunction:off -- Workerd fetch and Durable Object RPC are Promise boundaries.
import { CallerThinks as Production } from "../../src/caller-think-object.js";
import { digestName } from "../../src/failure-digest.js";

export {
  DeskWaker,
  PlanRun,
  Postbox,
  Schedule,
  ServiceTokenLedger,
  FleetDirectory,
  Peon,
  PeonTemplates,
  WatchObject,
} from "../../src/worker.js";

export class CallerThinks extends Production {
  async pending() {
    return await this.ctx.storage.getAlarm();
  }
}

export default {
  async fetch(
    request: Request,
    env: { readonly CALLER_THINKS: DurableObjectNamespace<CallerThinks> }
  ) {
    const did = "did:web:fixture.desk.pi.ratking-fleet.invalid";
    const permit = env.CALLER_THINKS.getByName(did);
    const digest = env.CALLER_THINKS.getByName(digestName(did));
    const name = `${did}/run`;

    const item = {
      name,
      reason: "failure",
      text: "first",
      explicit: "",
      hold: false,
      selfOnly: false,
    };

    const path = new URL(request.url).pathname;

    if (path === "/bad-collect") {
      return Response.json(
        await permit
          .collect(item)
          .then(() => "accepted")
          .catch(String)
      );
    }

    if (path === "/bad-acquire") {
      return Response.json(
        await digest
          .acquire(did, "lease", name, "think")
          .then(() => "accepted")
          .catch(String)
      );
    }

    await permit.acquire(did, "lease", name, "think");
    const before = await permit.pending();
    await digest.collect(item);
    await digest.collect({ ...item, name: `${did}/second` });
    const after = await permit.pending();
    const wake = await digest.pending();

    return Response.json({ before, after, wake });
  },
};
