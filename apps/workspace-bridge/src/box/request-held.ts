import { BridgeFailure } from "@mischief/model-bridge/bridge-failure";

export class BoxRequestHeld extends BridgeFailure {
  readonly boxRequestHeld = true;
}
