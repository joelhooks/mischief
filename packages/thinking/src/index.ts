export { FAUX_MODEL_NAMES, fauxThinkerOptions } from "./faux.js";

export type { FauxReply } from "./faux.js";

export {
  GATEWAY_MODELS,
  THINK_DEFAULT,
  THINK_DEFAULT_REVIEW,
  THINK_STREAM_TIMEOUT_MS,
  deepseekGoFrom,
  gatewayStreamOptions,
  gatewayThinkerOptions,
  promptCacheKeyOf,
  opusBridgeFrom,
} from "./gateway.js";

export { JEV_MODEL, JEV_URL, jevJudge } from "./jev.js";

export type { JevConfig } from "./jev.js";

export type { GatewayConfig, GatewayEndpoint } from "./gateway.js";

export { piThinker } from "./pi-thinker.js";

export { statusOf, verdictOf } from "./provider-status.js";

export type { ProviderVerdict } from "./provider-status.js";

export type { PiThinkerOptions } from "./pi-thinker.js";

export type { ThinkDefaults } from "./receipt.js";

export { DEFAULT_WEB_SEARCH_COUNT } from "./research-tools.js";

export type { ResearchHandlers, ResearchResponse } from "./research-tools.js";
