// The only surface the center may import from this package. Everything else
// under `src/` is the host's own business: a deployment can replace the host
// with a worker that speaks the HTTP contract, and the center must not notice.
export {
  parseConfig,
  type AccountConfig,
  type ChannelConfig,
  type RuleConfig,
  type RuleTarget,
} from "./config.ts";
export { createHost, type ChannelHost, type SpawnAdapter } from "./host.ts";
export { validateTargets } from "./host-helpers.ts";
export {
  EVENT_SCHEMA_VERSION,
  type AccountCapabilities,
  type AdapterCapabilities,
  type AttachmentRef,
  type Endpoint,
  type FeatureDeclaration,
  type IngestEvent,
} from "./protocol.ts";
export { matchRules, targetKey } from "./rules.ts";
export { sanitizeAccountError } from "./stats.ts";
export { inboundRoomText, inboundRoutes, platformLabel } from "./inbound.ts";
export { isTerminalDeliveryState, readChannelStats, type DeliveryRow, type ReceiptRow } from "./state.ts";
export { AdapterProcess } from "./adapter.ts";
