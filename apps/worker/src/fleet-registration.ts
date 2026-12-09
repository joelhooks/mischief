import type { Document } from "@rat-king/mailbox-client/auth";
import { Context, Layer } from "effect";
import type { Effect } from "effect";

import type { FleetDirectoryObservation } from "./fleet-directory-mode.js";
import type {
  LookupCapture,
  LookupCaptureAtSend,
} from "./fleet-lookup-evidence.js";
import { lookupFleetPeer, probeProjectedDirectory } from "./fleet-peer.js";
import type { FleetPeerRefused } from "./fleet-peer.js";
import type { Env } from "./plan-run-object.js";

export class FleetRegistration extends Context.Service<
  FleetRegistration,
  {
    readonly probe: (
      capture?: LookupCapture
    ) => Effect.Effect<FleetDirectoryObservation>;
    readonly peer: (
      did: string,
      name: string,
      capture?: LookupCaptureAtSend
    ) => Effect.Effect<typeof Document.Type, FleetPeerRefused>;
  }
>()("@mischief/worker/FleetRegistration") {
  static ratKing(env: Env) {
    return Layer.succeed(this, {
      peer: (did, name, capture) => lookupFleetPeer(env, did, name, capture),
      probe: (capture) => probeProjectedDirectory(env, capture),
    });
  }
}
