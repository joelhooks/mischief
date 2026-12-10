// @effect-diagnostics asyncFunction:off -- The fixture wraps the Worker fetch Promise boundary.
import worker from "../../src/worker.js";

export {
  CallerThinks,
  DeskWaker,
  FleetDirectory,
  PlanRun,
  Postbox,
  Schedule,
  ServiceTokenLedger,
} from "../../src/worker.js";

export default {
  async fetch(request: Request, env: Parameters<typeof worker.fetch>[1]) {
    let calls = 0;

    const planRun = new Proxy(env.PLAN_RUN, {
      get(target, property: keyof typeof env.PLAN_RUN) {
        if (property === "idFromName") {
          return (name: string) => {
            calls += 1;

            return target.idFromName(name);
          };
        }

        if (property === "get") {
          return (id: DurableObjectId) => {
            calls += 1;

            return target.get(id);
          };
        }

        if (property === "getByName") {
          return (name: string) => {
            calls += 1;

            return target.getByName(name);
          };
        }

        return target[property];
      },
    });

    const response = await worker.fetch(request, { ...env, PLAN_RUN: planRun });
    const counted = new Response(response.body, response);
    counted.headers.set("x-test-plan-run-calls", String(calls));

    return counted;
  },
};
