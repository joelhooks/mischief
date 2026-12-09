import {
  FleetDirectory as Directory,
  FLEET_DIRECTORY,
} from "../../src/fleet-directory-object.js";
import worker from "../../src/worker.js";

export {
  CallerThinks,
  DeskWaker,
  PlanRun,
  Postbox,
  Schedule,
  ServiceTokenLedger,
} from "../../src/worker.js";

export class FleetDirectory extends Directory {
  switchAdmissionOff() {
    Object.assign(this.env, { MISCHIEF_FLEET_ADMISSION: "off" });
  }

  // @effect-diagnostics-next-line asyncFunction:off -- Delay the DO RPC to distinguish awaiting it from dropping its promise.
  override async confirmLookupEvidence(correlationId: string, attempt: string) {
    await scheduler.wait(100);
    await super.confirmLookupEvidence(correlationId, attempt);
  }
}

type FixtureEnv = Omit<
  Parameters<typeof worker.fetch>[1],
  "FLEET_DIRECTORY"
> & {
  readonly FLEET_DIRECTORY?: DurableObjectNamespace<FleetDirectory>;
};

export default {
  // @effect-diagnostics-next-line asyncFunction:off -- Workerd HTTP and Durable Object RPC are Promise APIs.
  async fetch(request: Request, env: FixtureEnv, ctx: ExecutionContext) {
    const url = new URL(request.url);
    const directory = env.FLEET_DIRECTORY;

    if (directory !== undefined && url.pathname === "/test/admission-off") {
      await directory.getByName(FLEET_DIRECTORY).switchAdmissionOff();

      return Response.json({ off: true });
    }

    if (url.searchParams.has("noContext")) {
      return await worker.fetch(request, env);
    }

    if (url.pathname !== "/test/peer" || directory === undefined) {
      return await worker.fetch(request, env, ctx);
    }

    const did = url.searchParams.get("did") ?? "";
    const name = url.searchParams.get("name") ?? "";

    return Response.json(
      await directory.getByName(FLEET_DIRECTORY).peer(did, name)
    );
  },
};
