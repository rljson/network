<!--
@license
Copyright (c) 2025 Rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Architecture

## Design Principle: Zero RLJSON Knowledge

The network package knows **nothing** about Io, Bs, Db, trees, hashes, or
sync. It only knows about nodes, peers, and topology. This makes it reusable
for any application that needs self-organizing star topology.

- Use `domain` (network grouping), **never** `treeKey` (RLJSON concept)
- No imports from `@rljson/io`, `@rljson/bs`, `@rljson/db`, `@rljson/server`
- The bridge between network → RLJSON lives in `@rljson/server`, not here

## Module Structure

```
src/
├── types/
│   ├── node-info.ts            // NodeId, NodeInfo — core identity type
│   ├── peer-probe.ts           // PeerProbe — probe result
│   ├── network-topology.ts     // NetworkTopology, NodeRole, FormedBy
│   ├── network-config.ts       // Config interfaces for all discovery layers
│   └── network-events.ts       // Event types emitted by NetworkManager
├── identity/
│   └── node-identity.ts        // Persistent UUID, hostname, IP discovery
├── election/
│   └── hub-election.ts         // Deterministic hub election algorithm
├── probing/
│   ├── peer-prober.ts          // Real TCP connect probe via node:net
│   ├── probe-listener.ts       // Tiny TCP server that answers incoming probes
│   └── probe-scheduler.ts      // Periodic probing + change detection
├── layers/
│   ├── discovery-layer.ts      // DiscoveryLayer interface — contract for all layers
│   ├── broadcast-layer.ts      // BroadcastLayer — UDP broadcast discovery (Try 1)
│   ├── manual-layer.ts         // ManualLayer — always-present override
│   └── static-layer.ts         // StaticLayer — hardcoded hub fallback (Try 3)
├── peer-table.ts               // PeerTable — merged view of peers from all layers
├── network-manager.ts          // NetworkManager — central orchestrator
├── example.ts                  // Runnable example
└── index.ts                    // Public API exports
```

## Fallback Cascade

Discovery layers are tried in order of autonomy:

| Position     | Layer         | Required?          | Description                              |
| ------------ | ------------- | ------------------ | ---------------------------------------- |
| **Try 1**    | UDP Broadcast | **always on**      | Zero-config LAN discovery. Primary path. |
| **Try 2**    | Cloud Service | **optional**       | Cross-network fallback.                  |
| **Try 3**    | Static Config | **optional**       | Hardcoded `hubAddress`. Last resort.     |
| **Override** | Manual / UI   | **always present** | Human escape hatch. No config entry.     |

## Hub Election Rules

1. **Incumbent advantage**: If a hub exists and is reachable, keep it.
2. **Earliest `startedAt`**: If no incumbent, the node started first wins.
3. **Tiebreaker**: Lexicographic `nodeId` comparison.

### Startup-Race Deferral (no second hub)

`electHub()` only considers a candidate reachable once it has been probed
successfully. During a cold start (e.g. two nodes booting at once, neither
hub transport open yet) **every** node's probes fail, so each node would elect
**itself** — a split-brain.

To prevent this, `_computeHub()` adds a deferral guard: when election picks
`self` (non-incumbent) **and** a real peer (broadcast or cloud — never a
synthetic static peer) with an **earlier `startedAt`** exists that has **never**
been successfully probed, the node **defers**. Only the earliest node
self-promotes; every later node stays out of the way until the earliest node's
hub transport comes up, then joins it via normal probing.

A deferring node still falls through to the cloud/static cascade so it can join
a cloud-assigned **other** hub, **but the cascade is forbidden from re-electing
the deferring node itself**. Without that guard the cloud (whose hub-selection
criterion can differ from earliest-`startedAt`) could assign this very node as
hub — forming a **second** hub alongside the earliest node, the classic
two-node split-brain. While deferring, a cloud self-assignment is rejected and
the node remains `unassigned` until the earliest peer is reachable.

Crash recovery is unaffected: a crashed hub was previously reachable
(`hasEverBeenReachable === true`), so it does **not** trigger deferral and the
survivor self-elects normally.

### A Node That Cannot Probe Cannot Elect

Election runs on probes. With `probing.enabled: false` a node probes a peer
once — when it first hears it by broadcast — and never again, and a peer it
learned from the cloud first is never probed at all. Such a node has nothing to
elect with and takes the cloud's suggestion for good.

On a two-machine site that ends in two hubs: a machine that rejoins alone
learns its peer from the cloud's register answer, long before the peer's next
broadcast, so it never probes. The running hub hears the newcomer's broadcast
first, probes it once and reports it reachable, and keeps itself as incumbent
on that one probe. A coordinator that ranks by reported reachability names the
newcomer — the only node anyone has reported — and both machines stay hub.
`test/e2e/two-hub-race.spec.ts` reproduces it.

A host that holds `port` with its own server on every node, whatever the
node's role, cannot let the probe listener bind it. It sets
`probing.listen: false` rather than switching probing off: every node probes
every peer each cycle, the host's server answers, and election runs as above.

### Election Implementation

`electHub()` in `src/election/hub-election.ts` is a **pure function** — no
I/O, no side effects, fully deterministic:

- **Input**: candidates (`NodeInfo[]`), probes (`PeerProbe[]`), current hub, self
- **Output**: `ElectionResult` with `hubId` and `reason`
- Self is **always** considered reachable (no need for self-probe)
- Returns `{ hubId: null, reason: 'no-candidates' }` when no reachable nodes
- Reasons: `'incumbent'`, `'earliest-start'`, `'tiebreaker'`, `'no-candidates'`

## Probing Design

### PeerProber

`probePeer()` in `src/probing/peer-prober.ts` uses real TCP connect via
`node:net`:

- `connect({ host, port, timeout })` — non-blocking socket connect
- Never rejects — always resolves with a `PeerProbe` result
- `reachable: true` on `'connect'`, `false` on `'timeout'` or `'error'`
- Latency measured with `performance.now()` (sub-millisecond precision)
- Socket is destroyed immediately after result (no keep-alive)

### ProbeScheduler

`ProbeScheduler` in `src/probing/probe-scheduler.ts` manages periodic
probing of all known peers:

- **Injectable probe function** (`ProbeFn`) for Tier-1 mock tests
- **Real TCP** by default (uses `probePeer`)
- **Self-exclusion at probe time** — filters self in `_runCycle()`, not
  `setPeers()`, because `setPeers()` may be called before `start()` sets
  the self ID
- **Change detection**: tracks `_wasReachable` state per peer, emits
  `'peer-unreachable'` and `'peer-reachable'` only on state transitions
- **Flap dampening**: a peer must fail `failThreshold` consecutive probes
  (default: 3) before being declared unreachable. A single success resets
  the counter immediately. This prevents flapping on transient network glitches.
- **No false alerts**: first probe sets baseline, subsequent probes detect
  changes
- `runOnce()` — manual single cycle for deterministic test control, and the
  one-shot probe of a peer heard by broadcast with probing off
- `setSelfId()` — who probes, for a scheduler that is never started: the
  NetworkManager sets it on start, so a one-shot probe reported to the cloud
  carries this node's id instead of an empty `fromNodeId`
- Events: `'probes-updated'`, `'peer-unreachable'`, `'peer-reachable'`

### ProbeListener

`ProbeListener` in `src/probing/probe-listener.ts` is the inbound side of
probing: a lightweight TCP server that accepts and immediately closes
every connection so that remote `PeerProber` calls can complete the TCP
handshake (the latency measurement) and tear down cleanly.

- Bound by `NetworkManager` **before** `NodeIdentity.create()` so the
  actual bound port can be propagated into `NodeInfo.port` (callers may
  pass `port: 0` to request an OS-assigned ephemeral port).
- Never started with `probing.listen: false`: the host's own server holds
  `port` and answers the probes, and `port` is advertised as configured.
- No application-level protocol — pure handshake-and-close.
- Listens on `0.0.0.0` (all interfaces) so peers on any local network
  can reach it.
- Injectable `createServer` dep for unit tests; default uses
  `node:net.createServer`.
- `start(port)` resolves to the actual bound port; `stop()` is a no-op
  when not started.

#### Role-aware port handoff

The probe listener and the application's hub server share the same
configured port. `NetworkManager._ensureProbeListenerState()` (called at
the end of **every** `_recomputeTopology()`) keeps them mutually
exclusive by role:

- **While this node is the hub**, its hub server occupies the port and
  already answers TCP probes, so the probe listener is **stopped**.
  Without this, the hub server would hit `EADDRINUSE`, silently degrade,
  and peers would probe the empty-reply stub instead of the real hub.
- **While this node is NOT the hub**, the probe listener is (re)started on
  the same port so peers still have a TCP target.
- **With `probing.listen: false`** there is nothing to hand off: the host's
  own server holds the port in every role, and the check returns at once.

The check is idempotent and self-healing: it only acts on a mismatch
between the desired state (`role !== 'hub'`) and `probeListener.isRunning()`,
and a transient `EADDRINUSE` while a former hub server is still releasing
the port simply resolves on the next recompute. A `_probeListenerBusy`
guard serialises overlapping start/stop operations during rapid role
flapping.



| Tier   | Scope                  | What's real        | Used for                             |
| ------ | ---------------------- | ------------------ | ------------------------------------ |
| Tier 1 | Unit (mock probes)     | Logic + state only | Election, scheduling, event emission |
| Tier 2 | Real TCP (localhost)   | Actual socket I/O  | Probing, latency, connection refused |
| Tier 3 | Multi-process (future) | Full network stack | True distributed scenarios           |

- Tier 1 uses `ProbeFn` injection for deterministic, fast tests
- Tier 2 uses `node:net.createServer()` on localhost with random ports
- All tiers run in the same `pnpm test` suite

## NodeIdentity Design

`NodeIdentity` uses dependency injection for full testability:

- `NodeIdentityDeps` interface — all OS/fs functions injectable
- `defaultNodeIdentityDeps()` — real Node.js implementations
- `NodeIdentity.create(options)` — async factory, loads or generates UUID
- UUID persisted at `<identityDir>/<domain>/node-id`
- Same machine + same domain = same identity across restarts

## DiscoveryLayer Contract

All discovery mechanisms implement the `DiscoveryLayer` interface:

```
start(identity) → Promise<boolean>   // Returns false if layer can't operate
stop()          → Promise<void>      // Clean up resources
isActive()      → boolean            // Whether currently running
getPeers()      → NodeInfo[]         // Currently known peers
getAssignedHub() → string | null     // Hub dictated by this layer
on/off          → event subscription // peer-discovered, peer-lost, hub-assigned
```

`peer-discovered` announces a new peer **and** a known peer whose report
changed — a restart (`startedAt`), a new port, address or host name
(`nodeInfoChanged()` in `src/types/node-info.ts`). A repeat of the same report
is not announced again. A restart keeps the node id, so a layer that announced
only new ids left the PeerTable — and every election — on the start of a
process that was gone: the survivor handed the hub to the restarted node as
"started earlier", the restarted node knew better and deferred back, and
neither was hub.

### ManualLayer

- **Always present**, cannot be disabled
- Does **not** discover peers — only overrides hub assignment
- `assignHub(nodeId)` / `clearOverride()` API
- Clearing returns control to the automatic cascade

### BroadcastLayer (Try 1 — Primary Discovery)

UDP broadcast discovery for zero-config LAN peer detection:

- **Self-test on startup**: sends a broadcast and waits for loopback reception;
  if the self-test times out, broadcast is unavailable and the cascade falls
  through to the next layer (cloud or static)
- **Periodic broadcasting** at `intervalMs` (default: 5000 ms)
- **Domain filtering**: ignores packets from nodes in a different `domain`
- **Self-packet detection**: loopback packets are silently dropped (never
  added to the peer table)
- **Peer timeout**: peers that haven't been heard from within `timeoutMs`
  (default: 15000 ms) are removed and `peer-lost` is emitted
- **Does NOT assign hub** — `getAssignedHub()` always returns `null`.
  Hub is elected by the NetworkManager via `electHub()` when broadcast
  peers are available (`formedBy: 'broadcast'`)
- **Testable via `UdpSocket` interface** — injectable socket factory
  (`CreateUdpSocket`) for deterministic mock-based testing with
  `MockUdpHub` / `MockUdpSocket`

Configuration (`BroadcastConfig`):

```typescript
{
  enabled: boolean;      // default: true
  port: number;          // default: 41234
  intervalMs?: number;   // default: 5000
  timeoutMs?: number;    // default: 15000
}
```

### StaticLayer

- Last resort fallback (Try 3)
- Reads `hubAddress` from config (`"ip:port"`)
- Creates a **synthetic peer** with deterministic nodeId `static-hub-<address>`
- Returns `false` from `start()` if no `hubAddress` configured
- Emits `peer-discovered` + `hub-assigned` on start, `peer-lost` on stop
- The synthetic peer always carries the **self domain**, so it is never
  dropped by domain isolation

### CloudLayer (Try 2 — Cross-network Fallback)

- Registers with a cloud coordinator, polls for the peer list, and reports
  probe results
- **Site key**: `CloudConfig.siteId` (deprecated alias `tenantId`, read
  until a breaking release removes it; resolved once in the constructor,
  which throws if both differ) is passed to every
  `CloudHttpClient` call. The default client sends it under the wire name
  `tenantId`, which existing coordinators read
- **Domain filtering**: although the coordinator scopes `/peers` by `domain`
  server-side, the layer also drops any returned peer whose `domain` differs
  from its own. This guards the deferral logic in `_computeHub()`, which reads
  `CloudLayer.getPeers()` directly (bypassing the PeerTable gate)

## PeerTable Design

Merged view of all peers from all discovery layers:

- **Deduplication by nodeId** — same peer from multiple layers appears once
- **Per-layer tracking** via `_layerPeers` map for correct removal semantics
- `peer-joined` fires only when a genuinely **new** peer is first seen;
  every report a layer announces replaces the stored one, so a restarted
  peer is elected with its new `startedAt`
- `peer-updated` fires when a known peer's report changed (a restart, a new
  address); the NetworkManager then hands the probe scheduler the new report
  — it probed the first address until some other peer joined or left
- `peer-left` fires only when **all** layers have lost the peer
- `setSelfId()` excludes own node from the peer table
- `setSelfDomain()` enforces **domain isolation** — peers whose `domain`
  differs from the configured one are dropped here, the single chokepoint
  where every layer's peers merge. Cross-domain peers therefore never reach
  probing, hub election, or the topology snapshot, so nodes in different
  domains never see or discover each other. When unset, no filtering applies.
- `attachLayer()` imports existing peers + subscribes to future events

## NetworkManager Design

Central orchestrator — the main public API:

- Creates `NodeIdentity` on start (respects `identityDir` from config)
- Starts ManualLayer, BroadcastLayer, CloudLayer, and StaticLayer in cascade order
- Creates and manages `ProbeScheduler` for reachability checking
- Uses `PeerTable` for merged peer tracking
- Applies **cascade logic** via `_computeHub()`:
  1. Manual override wins
  2. Election via probes (if probes available → `electHub()`)
     - `formedBy: 'broadcast'` when broadcast layer is active with peers
     - `formedBy: 'election'` otherwise
     - **Startup-race deferral**: if election picks self while an earlier,
       never-probed real peer exists, defer — and forbid the cloud/static
       cascade from re-electing self (see _Startup-Race Deferral_ above)
  3. Cloud assignment (cloud dictates hub — has the full picture)
  4. Static config fallback
  5. No result → `unassigned`
- Accepts `NetworkManagerOptions` with injectable `probeFn`,
  `broadcastDeps`, and `cloudDeps` for testing
- Emits events: `topology-changed`, `role-changed`, `hub-changed`,
  `peer-joined`, `peer-left`
- Continuous re-evaluation: any peer/hub change — including a known peer's
  changed report (`peer-updated`) — or probe update triggers
  `_recomputeTopology()`
- `getProbeScheduler()` provides public access for advanced usage
- `resolvePeerAddress(nodeId)` resolves any known peer to `"ip:port"`, built
  like the hub address (first IP, the peer's port), so a node can connect to
  a peer directly. Null for self, an unknown node, a node without an IP, and
  a node the probes found unreachable; an unprobed peer counts as reachable

## Known Limitations (Future Work)

The current election system is designed for **LAN office sync** (2–10 nodes)
and works well in that scope. The following distributed-systems gaps are
documented for future epics:

### Split-Brain — No Consensus Protocol

Each node runs its own `electHub()` independently. In a network partition,
two isolated groups may each elect a different hub. There is no Raft, Paxos,
or gossip protocol to reach agreement.

**Mitigation**: On LAN, partitions are rare. When the partition heals, probes
converge and nodes re-elect the same hub (incumbent advantage + earliest
`startedAt`).

**Future**: A gossip protocol (Epic 5+) or Raft-based consensus could
guarantee a single hub across partitions.

### No Quorum

Election doesn't require a majority of nodes to agree. A single node
in isolation will elect itself as hub. This is by design for small LANs
but may be undesirable in larger deployments.

**Future**: Add optional `quorum: true` config that requires `>50%` of
known peers to be reachable before accepting an election result.

### Probe Staleness Window

The default probe interval is 10 seconds. During this window, a hub can
go down without being detected. This is acceptable for file sync but not
for real-time systems.

**Mitigation**: `intervalMs` is configurable. For faster detection, reduce
the interval (at the cost of higher network traffic).

**Future**: Hub heartbeat / lease mechanism — the hub actively sends
keepalives; clients consider the hub down if heartbeat stops.

### No Handover Protocol

When a hub is replaced, there is no graceful handover of state (e.g.,
pending syncs, in-flight messages). Clients simply reconnect to the new hub.

**Future**: Handover protocol lives in `@rljson/server`, not in the
network layer. The network layer only signals topology changes; the
application layer (`@rljson/server`) must handle state transfer.

### No Hub Lease / Heartbeat

There is no mechanism for the hub to "renew" its leadership. If the hub
stops responding but probe timing creates a race, two nodes might briefly
disagree about who is hub.

**Mitigation**: Flap dampening (3 consecutive failures required) prevents
transient disagreements. Incumbent advantage prevents unnecessary re-elections.

**Future**: A time-limited hub lease (e.g., 30 seconds) with active renewal
would provide stronger guarantees.

## Layer 0 — No Dependencies

This package has **zero** `@rljson/*` dependencies. It sits at Layer 0
alongside `@rljson/rljson`, meaning it can be published independently.
