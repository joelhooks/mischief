import type { Document } from "@rat-king/mailbox-client/auth";
import { Context, Effect, Layer } from "effect";

import { fleetUnavailable } from "./fleet-peer.js";
import type { FleetPeerRefused } from "./fleet-peer.js";

export class FleetRegistration extends Context.Service<
  FleetRegistration,
  {
    readonly peer: (
      did: string,
      name: string
    ) => Effect.Effect<typeof Document.Type, FleetPeerRefused>;
  }
>()("@mischief/worker/FleetRegistration") {
  static readonly pending = Layer.succeed(this, {
    peer: () =>
      Effect.fail(
        fleetUnavailable(
          "Fleet admission is pending Rat King's no-wake registration lookup; keep MISCHIEF_FLEET_ADMISSION off until that contract ships"
        )
      ),
  });
}
