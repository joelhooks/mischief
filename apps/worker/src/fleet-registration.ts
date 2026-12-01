import type { Document } from "@rat-king/mailbox-client/auth";
import { Context, Layer } from "effect";
import type { Effect } from "effect";

import { lookupFleetPeer, probeProjectedDirectory } from "./fleet-peer.js";
import type { FleetPeerRefused } from "./fleet-peer.js";
import type { Env } from "./plan-run-object.js";

export class FleetRegistration extends Context.Service<
  FleetRegistration,
  {
    readonly projected: Effect.Effect<boolean>;
    readonly peer: (
      did: string,
      name: string
    ) => Effect.Effect<typeof Document.Type, FleetPeerRefused>;
  }
>()("@mischief/worker/FleetRegistration") {
  static ratKing(env: Env) {
    return Layer.succeed(this, {
      peer: (did, name) => lookupFleetPeer(env, did, name),
      projected: probeProjectedDirectory(env),
    });
  }
}
