// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................

/** Configuration for the UDP broadcast discovery layer (Try 1) */
export interface BroadcastConfig {
  /** Whether broadcast discovery is enabled (default: true) */
  enabled: boolean;
  /** UDP port for announcements (default: 41234) */
  port: number;
  /** How often to announce in ms (default: 5000) */
  intervalMs?: number;
  /** Remove peer after N ms silence (default: 15000) */
  timeoutMs?: number;
}

/** Configuration for the cloud discovery layer (Try 2) */
export interface CloudConfig {
  /** Whether cloud discovery is enabled (default: false) */
  enabled: boolean;
  /** Cloud service URL */
  endpoint: string;
  /** Authentication key */
  apiKey?: string;
  /**
   * The key that identifies this site towards the cloud coordinator.
   * Required by coordinators that serve several sites; a coordinator that
   * serves a single site may ignore it.
   */
  siteId?: string;
  /**
   * The key that identifies this site towards the cloud coordinator.
   * @deprecated Use `siteId`. Still read when `siteId` is absent, so
   *   existing configurations keep their key; it is removed only in a
   *   breaking release. Given together with `siteId`, both must be equal, or
   *   the cloud layer refuses the configuration.
   */
  tenantId?: string;
  /** How often to poll in ms (default: 30000) */
  pollIntervalMs?: number;
  /** Maximum backoff interval when cloud is unreachable in ms (default: 300000 = 5 min) */
  maxBackoffMs?: number;
  /** Attempt re-registration after this many consecutive poll failures (default: 10) */
  reRegisterAfterFailures?: number;
}

/** Configuration for the static discovery layer (Try 3) */
export interface StaticConfig {
  /** Hardcoded hub address — "ip:port" */
  hubAddress?: string;
}

/** Configuration for peer probing */
export interface ProbingConfig {
  /** Whether probing is enabled (default: true) */
  enabled: boolean;
  /** How often to probe all peers in ms (default: 10000) */
  intervalMs?: number;
  /** Probe timeout in ms (default: 2000) */
  timeoutMs?: number;
  /**
   * Whether this node binds a probe listener on `port` while it is not hub
   * (default: true). Set `false` when the host keeps its own server on `port`
   * on every node, whatever the node's role: that server answers the probes,
   * and a listener on the same port could not start. Probing itself runs
   * either way.
   */
  listen?: boolean;
}

/** Full network configuration */
export interface NetworkConfig {
  /** Network domain — which group of nodes discover each other */
  domain: string;
  /** Port this node listens on when hub */
  port: number;
  /** Where to persist nodeId (default: ~/.rljson-network/) */
  identityDir?: string;

  /** Try 1: Broadcast — primary automatic discovery */
  broadcast?: BroadcastConfig;
  /** Try 2: Cloud — first fallback (optional, must be explicitly configured) */
  cloud?: CloudConfig;
  /** Try 3: Static — last resort fallback (optional) */
  static?: StaticConfig;
  /** Peer probing configuration */
  probing?: ProbingConfig;

  // NOTE: Manual / UI override has NO config entry here.
  // It is always present, always available, and cannot be disabled.
}

/**
 * Create a default NetworkConfig with broadcast enabled.
 * @param domain - Network domain name
 * @param port - Port this node listens on
 */
export function defaultNetworkConfig(
  domain: string,
  port: number,
): NetworkConfig {
  return {
    domain,
    port,
    broadcast: { enabled: true, port: 41234 },
    probing: { enabled: true },
  };
}
