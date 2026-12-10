// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

import {
  CloudLayer,
  defaultCreateCloudHttpClient,
  type CloudHttpClient,
  type CloudPeerListResponse,
} from '../../src/layers/cloud-layer.ts';
import { NodeIdentity } from '../../src/identity/node-identity.ts';
import type { NodeInfo } from '../../src/types/node-info.ts';
import type { PeerProbe } from '../../src/types/peer-probe.ts';
import type { CloudConfig } from '../../src/types/network-config.ts';

// .............................................................................

/** Create a minimal NodeIdentity for testing */
function testIdentity(overrides?: Partial<NodeInfo>): NodeIdentity {
  return new NodeIdentity({
    nodeId: 'test-node-1',
    hostname: 'test-host',
    localIps: ['10.0.0.1'],
    domain: 'test-domain',
    port: 3000,
    startedAt: 1700000000000,
    ...overrides,
  });
}

/** Create a fake peer NodeInfo */
function fakePeer(id: string, domain = 'test-domain'): NodeInfo {
  return {
    nodeId: id,
    hostname: `host-${id}`,
    localIps: ['10.0.0.2'],
    domain,
    port: 3001,
    startedAt: 1700000001000,
  };
}

// .............................................................................

/**
 * In-memory mock cloud service for testing.
 *
 * Tracks register/poll/report calls and returns configurable responses.
 */
class MockCloudService implements CloudHttpClient {
  registerCalls: Array<{
    endpoint: string;
    info: NodeInfo;
    apiKey?: string;
    siteId?: string;
  }> = [];
  pollCalls: Array<{
    endpoint: string;
    nodeId: string;
    domain: string;
    apiKey?: string;
    siteId?: string;
  }> = [];
  reportCalls: Array<{
    endpoint: string;
    nodeId: string;
    probes: PeerProbe[];
    apiKey?: string;
    siteId?: string;
  }> = [];

  /** Response to return from register/poll */
  nextResponse: CloudPeerListResponse = { peers: [], assignedHub: null };

  /** If set, register() throws this error */
  registerError: Error | null = null;

  /** If set, poll() throws this error */
  pollError: Error | null = null;

  /** If set, reportProbes() throws this error */
  reportError: Error | null = null;

  async register(
    endpoint: string,
    info: NodeInfo,
    apiKey?: string,
    siteId?: string,
  ): Promise<CloudPeerListResponse> {
    this.registerCalls.push({ endpoint, info, apiKey, siteId });
    if (this.registerError) throw this.registerError;
    return this.nextResponse;
  }

  async poll(
    endpoint: string,
    nodeId: string,
    domain: string,
    apiKey?: string,
    siteId?: string,
  ): Promise<CloudPeerListResponse> {
    this.pollCalls.push({ endpoint, nodeId, domain, apiKey, siteId });
    if (this.pollError) throw this.pollError;
    return this.nextResponse;
  }

  async reportProbes(
    endpoint: string,
    nodeId: string,
    probes: PeerProbe[],
    apiKey?: string,
    siteId?: string,
  ): Promise<void> {
    this.reportCalls.push({ endpoint, nodeId, probes, apiKey, siteId });
    if (this.reportError) throw this.reportError;
  }
}

// .............................................................................

describe('CloudLayer', () => {
  let cloud: MockCloudService;
  let layer: CloudLayer;

  beforeEach(() => {
    cloud = new MockCloudService();
    layer = new CloudLayer(
      {
        enabled: true,
        endpoint: 'https://cloud.example.com',
        apiKey: 'test-key',
        pollIntervalMs: 60000, // Long interval — manual polling in tests
      },
      { createHttpClient: () => cloud },
    );
  });

  afterEach(async () => {
    if (layer.isActive()) {
      await layer.stop();
    }
  });

  // .........................................................................
  // Basic properties
  // .........................................................................

  it('has name "cloud"', () => {
    expect(layer.name).toBe('cloud');
  });

  it('is not active before start', () => {
    expect(layer.isActive()).toBe(false);
  });

  it('has no peers before start', () => {
    expect(layer.getPeers()).toEqual([]);
  });

  it('has no assigned hub before start', () => {
    expect(layer.getAssignedHub()).toBeNull();
  });

  it('uses default HTTP client when no deps provided', () => {
    const defaultLayer = new CloudLayer({
      enabled: true,
      endpoint: 'https://cloud.example.com',
    });
    // Should construct without error — uses defaultCreateCloudHttpClient
    expect(defaultLayer.name).toBe('cloud');
  });

  // .........................................................................
  // start — disabled / no config
  // .........................................................................

  describe('start — disabled', () => {
    it('returns false when enabled is false', async () => {
      const disabled = new CloudLayer(
        { enabled: false, endpoint: 'https://cloud.example.com' },
        { createHttpClient: () => cloud },
      );
      const result = await disabled.start(testIdentity());
      expect(result).toBe(false);
      expect(disabled.isActive()).toBe(false);
    });

    it('returns false when config is undefined', async () => {
      const noConfig = new CloudLayer(undefined, {
        createHttpClient: () => cloud,
      });
      const result = await noConfig.start(testIdentity());
      expect(result).toBe(false);
    });

    it('returns false when endpoint is empty', async () => {
      const emptyEndpoint = new CloudLayer(
        { enabled: true, endpoint: '' },
        { createHttpClient: () => cloud },
      );
      const result = await emptyEndpoint.start(testIdentity());
      expect(result).toBe(false);
    });
  });

  // .........................................................................
  // start — registration
  // .........................................................................

  describe('start — registration', () => {
    it('registers with cloud on start', async () => {
      await layer.start(testIdentity());

      expect(cloud.registerCalls).toHaveLength(1);
      expect(cloud.registerCalls[0]!.endpoint).toBe(
        'https://cloud.example.com',
      );
      expect(cloud.registerCalls[0]!.info.nodeId).toBe('test-node-1');
      expect(cloud.registerCalls[0]!.apiKey).toBe('test-key');
    });

    it('returns true on successful registration', async () => {
      const result = await layer.start(testIdentity());
      expect(result).toBe(true);
      expect(layer.isActive()).toBe(true);
    });

    it('returns false when cloud is unreachable', async () => {
      cloud.registerError = new Error('ECONNREFUSED');
      const result = await layer.start(testIdentity());
      expect(result).toBe(false);
      expect(layer.isActive()).toBe(false);
    });

    it('processes initial peer list from registration', async () => {
      cloud.nextResponse = {
        peers: [fakePeer('peer-a'), fakePeer('peer-b')],
        assignedHub: 'peer-a',
      };

      await layer.start(testIdentity());

      expect(layer.getPeers()).toHaveLength(2);
      expect(layer.getAssignedHub()).toBe('peer-a');
    });

    it('emits peer-discovered for initial peers', async () => {
      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: null,
      };

      const discovered: NodeInfo[] = [];
      layer.on('peer-discovered', (peer) => discovered.push(peer));

      await layer.start(testIdentity());

      expect(discovered).toHaveLength(1);
      expect(discovered[0]!.nodeId).toBe('peer-a');
    });

    it('emits hub-assigned when cloud assigns a hub', async () => {
      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: 'peer-a',
      };

      const hubs: Array<string | null> = [];
      layer.on('hub-assigned', (hubId) => hubs.push(hubId));

      await layer.start(testIdentity());

      expect(hubs).toEqual(['peer-a']);
    });

    it('does not emit hub-assigned when hub is null initially', async () => {
      cloud.nextResponse = { peers: [], assignedHub: null };

      const hubs: Array<string | null> = [];
      layer.on('hub-assigned', (hubId) => hubs.push(hubId));

      await layer.start(testIdentity());

      // null → null = no change
      expect(hubs).toHaveLength(0);
    });

    it('excludes self from peer list', async () => {
      cloud.nextResponse = {
        peers: [
          fakePeer('test-node-1'), // same nodeId as identity
          fakePeer('peer-a'),
        ],
        assignedHub: null,
      };

      await layer.start(testIdentity());

      expect(layer.getPeers()).toHaveLength(1);
      expect(layer.getPeers()[0]!.nodeId).toBe('peer-a');
    });
  });

  // .........................................................................
  // Polling
  // .........................................................................

  describe('polling', () => {
    it('polls the cloud at the configured interval', async () => {
      vi.useFakeTimers();
      const fastLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 1000,
        },
        { createHttpClient: () => cloud },
      );

      await fastLayer.start(testIdentity());
      expect(cloud.pollCalls).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1000);
      expect(cloud.pollCalls).toHaveLength(1);
      expect(cloud.pollCalls[0]!.nodeId).toBe('test-node-1');
      expect(cloud.pollCalls[0]!.domain).toBe('test-domain');

      await vi.advanceTimersByTimeAsync(1000);
      expect(cloud.pollCalls).toHaveLength(2);

      await fastLayer.stop();
      vi.useRealTimers();
    });

    it('discovers new peers from poll response', async () => {
      vi.useFakeTimers();
      const pollLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
        },
        { createHttpClient: () => cloud },
      );

      // Start with no peers
      cloud.nextResponse = { peers: [], assignedHub: null };
      await pollLayer.start(testIdentity());
      expect(pollLayer.getPeers()).toHaveLength(0);

      const discovered: NodeInfo[] = [];
      pollLayer.on('peer-discovered', (peer) => discovered.push(peer));

      // Next poll returns a new peer
      cloud.nextResponse = {
        peers: [fakePeer('new-peer')],
        assignedHub: null,
      };
      await vi.advanceTimersByTimeAsync(100);

      expect(discovered).toHaveLength(1);
      expect(discovered[0]!.nodeId).toBe('new-peer');

      await pollLayer.stop();
      vi.useRealTimers();
    });

    it('reports a known peer again when it restarted', async () => {
      vi.useFakeTimers();
      const pollLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
        },
        { createHttpClient: () => cloud },
      );

      const peer = fakePeer('restarting-peer');
      cloud.nextResponse = { peers: [peer], assignedHub: null };
      await pollLayer.start(testIdentity());

      const discovered: NodeInfo[] = [];
      pollLayer.on('peer-discovered', (p) => discovered.push(p));

      // The same peer again: nothing to report
      await vi.advanceTimersByTimeAsync(100);
      expect(discovered).toHaveLength(0);

      // Registered anew after a restart: reported with its new start
      const restarted = { ...peer, startedAt: peer.startedAt + 60_000 };
      cloud.nextResponse = { peers: [restarted], assignedHub: null };
      await vi.advanceTimersByTimeAsync(100);
      expect(discovered.map((p) => p.startedAt)).toEqual([restarted.startedAt]);
      expect(pollLayer.getPeers()[0]!.startedAt).toBe(restarted.startedAt);

      await pollLayer.stop();
      vi.useRealTimers();
    });

    it('drops peers from a different domain', async () => {
      vi.useFakeTimers();
      const pollLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
        },
        { createHttpClient: () => cloud },
      );

      cloud.nextResponse = { peers: [], assignedHub: null };
      await pollLayer.start(testIdentity());

      const discovered: NodeInfo[] = [];
      pollLayer.on('peer-discovered', (peer) => discovered.push(peer));

      // Response mixes a same-domain peer with a cross-domain one
      cloud.nextResponse = {
        peers: [
          fakePeer('same-domain-peer'),
          fakePeer('cross-domain-peer', 'other-domain'),
        ],
        assignedHub: null,
      };
      await vi.advanceTimersByTimeAsync(100);

      expect(discovered.map((p) => p.nodeId)).toEqual(['same-domain-peer']);
      expect(pollLayer.getPeers().map((p) => p.nodeId)).toEqual([
        'same-domain-peer',
      ]);

      await pollLayer.stop();
      vi.useRealTimers();
    });

    it('removes peers no longer in cloud response', async () => {
      cloud.nextResponse = {
        peers: [fakePeer('peer-a'), fakePeer('peer-b')],
        assignedHub: null,
      };
      await layer.start(testIdentity());
      expect(layer.getPeers()).toHaveLength(2);

      const lost: string[] = [];
      layer.on('peer-lost', (nodeId) => lost.push(nodeId));

      vi.useFakeTimers();
      const pollLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
        },
        { createHttpClient: () => cloud },
      );
      cloud.nextResponse = {
        peers: [fakePeer('peer-a'), fakePeer('peer-b')],
        assignedHub: null,
      };
      await pollLayer.start(testIdentity());
      expect(pollLayer.getPeers()).toHaveLength(2);

      pollLayer.on('peer-lost', (nodeId) => lost.push(nodeId));

      // Next poll: peer-b disappears
      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: null,
      };
      await vi.advanceTimersByTimeAsync(100);

      expect(lost).toContain('peer-b');
      expect(pollLayer.getPeers()).toHaveLength(1);

      await pollLayer.stop();
      vi.useRealTimers();
    });

    it('updates hub assignment from poll', async () => {
      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: null,
      };
      vi.useFakeTimers();
      const pollLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
        },
        { createHttpClient: () => cloud },
      );
      await pollLayer.start(testIdentity());

      const hubs: Array<string | null> = [];
      pollLayer.on('hub-assigned', (hubId) => hubs.push(hubId));

      // Cloud assigns hub on next poll
      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: 'peer-a',
      };
      await vi.advanceTimersByTimeAsync(100);

      expect(hubs).toEqual(['peer-a']);
      expect(pollLayer.getAssignedHub()).toBe('peer-a');

      await pollLayer.stop();
      vi.useRealTimers();
    });

    it('survives poll failure gracefully', async () => {
      vi.useFakeTimers();
      const pollLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
        },
        { createHttpClient: () => cloud },
      );
      await pollLayer.start(testIdentity());

      cloud.pollError = new Error('Network timeout');

      // Should not throw
      await vi.advanceTimersByTimeAsync(100);

      expect(pollLayer.isActive()).toBe(true);

      await pollLayer.stop();
      vi.useRealTimers();
    });

    it('uses default pollIntervalMs when not configured', async () => {
      vi.useFakeTimers();
      const defaultLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          // No pollIntervalMs → defaults to 30000
        },
        { createHttpClient: () => cloud },
      );
      await defaultLayer.start(testIdentity());

      await vi.advanceTimersByTimeAsync(29999);
      expect(cloud.pollCalls).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(cloud.pollCalls).toHaveLength(1);

      await defaultLayer.stop();
      vi.useRealTimers();
    });
  });

  // .........................................................................
  // Probe reporting
  // .........................................................................

  describe('reportProbes', () => {
    it('reports probe results to the cloud', async () => {
      await layer.start(testIdentity());

      const probes: PeerProbe[] = [
        {
          nodeId: 'peer-a',
          address: '10.0.0.2:3001',
          reachable: true,
          latencyMs: 1.5,
          timestamp: Date.now(),
          probedBy: 'test-node-1',
        },
      ];

      await layer.reportProbes(probes);

      expect(cloud.reportCalls).toHaveLength(1);
      expect(cloud.reportCalls[0]!.nodeId).toBe('test-node-1');
      expect(cloud.reportCalls[0]!.probes).toEqual(probes);
      expect(cloud.reportCalls[0]!.apiKey).toBe('test-key');
    });

    it('survives report failure gracefully', async () => {
      await layer.start(testIdentity());
      cloud.reportError = new Error('Server error');

      // Should not throw
      await expect(layer.reportProbes([])).resolves.toBeUndefined();
    });
  });

  // .........................................................................
  // stop
  // .........................................................................

  describe('stop', () => {
    it('emits peer-lost for all peers on stop', async () => {
      cloud.nextResponse = {
        peers: [fakePeer('peer-a'), fakePeer('peer-b')],
        assignedHub: 'peer-a',
      };
      await layer.start(testIdentity());

      const lost: string[] = [];
      layer.on('peer-lost', (nodeId) => lost.push(nodeId));

      await layer.stop();

      expect(lost).toContain('peer-a');
      expect(lost).toContain('peer-b');
    });

    it('clears all state on stop', async () => {
      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: 'peer-a',
      };
      await layer.start(testIdentity());

      await layer.stop();

      expect(layer.isActive()).toBe(false);
      expect(layer.getPeers()).toEqual([]);
      expect(layer.getAssignedHub()).toBeNull();
    });

    it('stops polling on stop', async () => {
      vi.useFakeTimers();
      const pollLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
        },
        { createHttpClient: () => cloud },
      );
      await pollLayer.start(testIdentity());
      await pollLayer.stop();

      cloud.pollCalls = [];
      await vi.advanceTimersByTimeAsync(500);

      // No polls after stop
      expect(cloud.pollCalls).toHaveLength(0);

      vi.useRealTimers();
    });

    it('stop is safe when not started', async () => {
      const notStarted = new CloudLayer(
        { enabled: true, endpoint: 'https://cloud.example.com' },
        { createHttpClient: () => cloud },
      );
      await expect(notStarted.stop()).resolves.toBeUndefined();
    });
  });

  // .........................................................................
  // Events
  // .........................................................................

  describe('events', () => {
    it('on/off subscribe/unsubscribe', async () => {
      const discovered: NodeInfo[] = [];
      const cb = (peer: NodeInfo): void => {
        discovered.push(peer);
      };

      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: null,
      };

      layer.on('peer-discovered', cb);
      await layer.start(testIdentity());

      expect(discovered).toHaveLength(1);

      layer.off('peer-discovered', cb);

      // Trigger another response via new start
      await layer.stop();
      cloud.nextResponse = {
        peers: [fakePeer('peer-b')],
        assignedHub: null,
      };
      await layer.start(testIdentity());

      // Should still be 1 — callback was unsubscribed
      expect(discovered).toHaveLength(1);
    });

    it('delivers to multiple listeners for the same event', async () => {
      const results: string[] = [];
      layer.on('peer-discovered', (p) => results.push(`A:${p.nodeId}`));
      layer.on('peer-discovered', (p) => results.push(`B:${p.nodeId}`));

      cloud.nextResponse = {
        peers: [fakePeer('peer-x')],
        assignedHub: null,
      };
      await layer.start(testIdentity());

      expect(results).toEqual(['A:peer-x', 'B:peer-x']);
    });
  });

  // .........................................................................
  // defaultCreateCloudHttpClient
  // .........................................................................

  describe('defaultCreateCloudHttpClient', () => {
    it('creates an HTTP client', () => {
      const client = defaultCreateCloudHttpClient();
      expect(client).toBeDefined();
      expect(typeof client.register).toBe('function');
      expect(typeof client.poll).toBe('function');
      expect(typeof client.reportProbes).toBe('function');
    });

    it('register calls fetch with correct args', async () => {
      const client = defaultCreateCloudHttpClient();
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ peers: [], assignedHub: null }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const info = testIdentity().toNodeInfo();
      await client.register('https://cloud.test', info, 'my-key');

      expect(mockFetch).toHaveBeenCalledOnce();
      const [url, opts] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cloud.test/register');
      expect(opts.method).toBe('POST');
      expect(opts.headers['Content-Type']).toBe('application/json');
      expect(opts.headers['x-api-key']).toBe('my-key');
      const body = JSON.parse(opts.body as string);
      expect(body).toMatchObject(info);
      expect(body.tenantId).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('register throws on non-ok response', async () => {
      const client = defaultCreateCloudHttpClient();
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: false, status: 500 }),
      );

      await expect(
        client.register('https://cloud.test', testIdentity().toNodeInfo()),
      ).rejects.toThrow('Cloud register failed: 500');

      vi.unstubAllGlobals();
    });

    it('register works without apiKey', async () => {
      const client = defaultCreateCloudHttpClient();
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ peers: [], assignedHub: null }),
      });
      vi.stubGlobal('fetch', mockFetch);

      await client.register('https://cloud.test', testIdentity().toNodeInfo());

      const headers = mockFetch.mock.calls[0]![1].headers;
      expect(headers['x-api-key']).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('register sends the siteId as tenantId in the body (wire name kept)', async () => {
      const client = defaultCreateCloudHttpClient();
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ peers: [], assignedHub: null }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const info = testIdentity().toNodeInfo();
      await client.register('https://cloud.test', info, 'key', 'site-42');

      const body = JSON.parse(mockFetch.mock.calls[0]![1].body as string);
      expect(body.tenantId).toBe('site-42');
      expect(body.siteId).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('poll calls fetch with correct args', async () => {
      const client = defaultCreateCloudHttpClient();
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ peers: [], assignedHub: null }),
      });
      vi.stubGlobal('fetch', mockFetch);

      await client.poll('https://cloud.test', 'node-1', 'my-domain', 'key-1');

      expect(mockFetch).toHaveBeenCalledOnce();
      const [url, opts] = mockFetch.mock.calls[0]!;
      expect(url).toContain('https://cloud.test/peers?');
      expect(url).toContain('nodeId=node-1');
      expect(url).toContain('domain=my-domain');
      expect(opts.method).toBe('GET');
      expect(opts.headers['x-api-key']).toBe('key-1');

      vi.unstubAllGlobals();
    });

    it('poll sends the siteId as tenantId query param (wire name kept)', async () => {
      const client = defaultCreateCloudHttpClient();
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ peers: [], assignedHub: null }),
      });
      vi.stubGlobal('fetch', mockFetch);

      await client.poll(
        'https://cloud.test',
        'node-1',
        'dom',
        'key',
        'site-42',
      );

      const [url] = mockFetch.mock.calls[0]!;
      expect(url).toContain('tenantId=site-42');
      expect(url).not.toContain('siteId');

      vi.unstubAllGlobals();
    });

    it('poll throws on non-ok response', async () => {
      const client = defaultCreateCloudHttpClient();
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: false, status: 403 }),
      );

      await expect(
        client.poll('https://cloud.test', 'node-1', 'dom'),
      ).rejects.toThrow('Cloud poll failed: 403');

      vi.unstubAllGlobals();
    });

    it('poll works without apiKey', async () => {
      const client = defaultCreateCloudHttpClient();
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ peers: [], assignedHub: null }),
      });
      vi.stubGlobal('fetch', mockFetch);

      await client.poll('https://cloud.test', 'node-1', 'dom');

      const headers = mockFetch.mock.calls[0]![1].headers;
      expect(headers['x-api-key']).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('reportProbes calls fetch with correct args', async () => {
      const client = defaultCreateCloudHttpClient();
      const mockFetch = vi.fn().mockResolvedValue({ ok: true });
      vi.stubGlobal('fetch', mockFetch);

      const probes: PeerProbe[] = [
        {
          nodeId: 'peer-1',
          address: '10.0.0.2:3001',
          reachable: true,
          latencyMs: 2.0,
          timestamp: 1700000000000,
          probedBy: 'node-1',
        },
      ];

      await client.reportProbes(
        'https://cloud.test',
        'node-1',
        probes,
        'key-1',
      );

      expect(mockFetch).toHaveBeenCalledOnce();
      const [url, opts] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cloud.test/probes');
      expect(opts.method).toBe('POST');
      expect(opts.headers['x-api-key']).toBe('key-1');
      const body = JSON.parse(opts.body as string);
      expect(body.nodeId).toBe('node-1');
      expect(body.probes).toEqual(probes);
      expect(body.tenantId).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('reportProbes sends the siteId as tenantId in the body (wire name kept)', async () => {
      const client = defaultCreateCloudHttpClient();
      const mockFetch = vi.fn().mockResolvedValue({ ok: true });
      vi.stubGlobal('fetch', mockFetch);

      await client.reportProbes(
        'https://cloud.test',
        'node-1',
        [],
        'key',
        'site-42',
      );

      const body = JSON.parse(mockFetch.mock.calls[0]![1].body as string);
      expect(body.tenantId).toBe('site-42');
      expect(body.siteId).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('reportProbes throws on non-ok response', async () => {
      const client = defaultCreateCloudHttpClient();
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: false, status: 502 }),
      );

      await expect(
        client.reportProbes('https://cloud.test', 'node-1', []),
      ).rejects.toThrow('Cloud reportProbes failed: 502');

      vi.unstubAllGlobals();
    });

    it('reportProbes works without apiKey', async () => {
      const client = defaultCreateCloudHttpClient();
      const mockFetch = vi.fn().mockResolvedValue({ ok: true });
      vi.stubGlobal('fetch', mockFetch);

      await client.reportProbes('https://cloud.test', 'node-1', []);

      const headers = mockFetch.mock.calls[0]![1].headers;
      expect(headers['x-api-key']).toBeUndefined();

      vi.unstubAllGlobals();
    });
  });

  // .........................................................................
  // siteId forwarding
  // .........................................................................

  describe('siteId forwarding', () => {
    const siteLayer = (
      site: Partial<CloudConfig>,
      pollIntervalMs = 60000,
    ): CloudLayer =>
      new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          apiKey: 'test-key',
          pollIntervalMs,
          ...site,
        },
        { createHttpClient: () => cloud },
      );

    it('passes siteId from CloudConfig to register', async () => {
      const l = siteLayer({ siteId: 'site-abc' });

      await l.start(testIdentity());

      expect(cloud.registerCalls[0]!.siteId).toBe('site-abc');

      await l.stop();
    });

    it('passes siteId from CloudConfig to poll', async () => {
      vi.useFakeTimers();

      const l = siteLayer({ siteId: 'site-abc' }, 100);

      await l.start(testIdentity());
      await vi.advanceTimersByTimeAsync(101);

      expect(cloud.pollCalls.length).toBeGreaterThan(0);
      expect(cloud.pollCalls[0]!.siteId).toBe('site-abc');

      await l.stop();
      vi.useRealTimers();
    });

    it('passes siteId from CloudConfig to reportProbes', async () => {
      const l = siteLayer({ siteId: 'site-abc' });

      await l.start(testIdentity());
      await l.reportProbes([]);

      expect(cloud.reportCalls[0]!.siteId).toBe('site-abc');

      await l.stop();
    });

    it('passes the siteId to re-registration after poll failures', async () => {
      vi.useFakeTimers();

      const l = siteLayer(
        { siteId: 'site-abc', reRegisterAfterFailures: 1 },
        100,
      );
      await l.start(testIdentity());
      cloud.pollError = new Error('down');
      await vi.advanceTimersByTimeAsync(101);
      await vi.advanceTimersByTimeAsync(201);

      expect(cloud.registerCalls.length).toBe(2);
      expect(cloud.registerCalls[1]!.siteId).toBe('site-abc');

      await l.stop();
      vi.useRealTimers();
    });

    it('still reads the deprecated tenantId when siteId is absent', async () => {
      vi.useFakeTimers();

      const l = siteLayer({ tenantId: 'site-old' }, 100);

      await l.start(testIdentity());
      await vi.advanceTimersByTimeAsync(101);
      await l.reportProbes([]);

      expect(cloud.registerCalls[0]!.siteId).toBe('site-old');
      expect(cloud.pollCalls[0]!.siteId).toBe('site-old');
      expect(cloud.reportCalls[0]!.siteId).toBe('site-old');

      await l.stop();
      vi.useRealTimers();
    });

    it('accepts siteId and tenantId when both are equal', async () => {
      const l = siteLayer({ siteId: 'site-abc', tenantId: 'site-abc' });

      await l.start(testIdentity());

      expect(cloud.registerCalls[0]!.siteId).toBe('site-abc');

      await l.stop();
    });

    it('refuses siteId and tenantId when they differ', () => {
      expect(() => siteLayer({ siteId: 'site-a', tenantId: 'site-b' })).toThrow(
        'CloudConfig: siteId "site-a" and the deprecated tenantId "site-b" ' +
          'differ. Set siteId only.',
      );
    });

    it('omits siteId when not set in CloudConfig', async () => {
      await layer.start(testIdentity()); // layer has no siteId
      await layer.reportProbes([]);

      expect(cloud.registerCalls[0]!.siteId).toBeUndefined();
      expect(cloud.reportCalls[0]!.siteId).toBeUndefined();
    });
  });

  // .........................................................................
  // Lifecycle hardening
  // .........................................................................

  describe('lifecycle hardening', () => {
    it('start is idempotent — calling twice does not create duplicate poll timers', async () => {
      vi.useFakeTimers();
      await layer.start(testIdentity());

      // Track poll calls
      let pollCount = 0;
      const originalPoll = cloud.poll.bind(cloud);
      cloud.poll = async (...args: Parameters<typeof cloud.poll>) => {
        pollCount++;
        return originalPoll(...args);
      };

      // Call start again — should be a no-op
      const secondResult = await layer.start(testIdentity());
      expect(secondResult).toBe(true);

      // Advance time — should only get polls from the FIRST timer
      await vi.advanceTimersByTimeAsync(60000);
      // If duplicate timers existed, pollCount would be ~2
      expect(pollCount).toBe(1);

      await layer.stop();
      vi.useRealTimers();
    });

    it('stop → start resets backoff state completely', async () => {
      vi.useFakeTimers();

      const restartLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
          maxBackoffMs: 1000,
        },
        { createHttpClient: () => cloud },
      );

      await restartLayer.start(testIdentity());

      // Accumulate backoff
      cloud.pollError = new Error('down');
      await vi.advanceTimersByTimeAsync(100); // fail 1, interval→200
      await vi.advanceTimersByTimeAsync(200); // fail 2, interval→400
      expect(restartLayer.getConsecutivePollFailures()).toBe(2);
      expect(restartLayer.getCurrentPollIntervalMs()).toBe(400);

      // Stop — should reset
      await restartLayer.stop();
      expect(restartLayer.getConsecutivePollFailures()).toBe(0);
      expect(restartLayer.getCurrentPollIntervalMs()).toBe(100);

      // Start again — should work fresh
      cloud.pollError = null;
      await restartLayer.start(testIdentity());
      expect(restartLayer.isActive()).toBe(true);
      expect(restartLayer.getConsecutivePollFailures()).toBe(0);
      expect(restartLayer.getCurrentPollIntervalMs()).toBe(100);

      // Verify polling works at base interval
      await vi.advanceTimersByTimeAsync(100);
      expect(restartLayer.getConsecutivePollFailures()).toBe(0);

      await restartLayer.stop();
      vi.useRealTimers();
    });

    it('enforces minimum pollIntervalMs of 100', async () => {
      const minLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 0, // would cause tight loop without guard
        },
        { createHttpClient: () => cloud },
      );

      await minLayer.start(testIdentity());
      expect(minLayer.getCurrentPollIntervalMs()).toBe(100); // clamped
      await minLayer.stop();
    });

    it('enforces minimum maxBackoffMs of 100', async () => {
      vi.useFakeTimers();
      const minLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
          maxBackoffMs: 0, // would disable backoff without guard
        },
        { createHttpClient: () => cloud },
      );

      await minLayer.start(testIdentity());

      cloud.pollError = new Error('down');
      await vi.advanceTimersByTimeAsync(100); // fail 1
      // Without min guard, interval would be min(200,0)=0 — tight loop
      // With guard, maxBackoffMs is 100, so interval is min(200,100)=100
      expect(minLayer.getCurrentPollIntervalMs()).toBe(100);

      await minLayer.stop();
      vi.useRealTimers();
    });

    it('enforces minimum reRegisterAfterFailures of 1', async () => {
      vi.useFakeTimers();
      const minLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
          maxBackoffMs: 200,
          reRegisterAfterFailures: 0, // without guard, would re-register on every poll
        },
        { createHttpClient: () => cloud },
      );

      await minLayer.start(testIdentity());

      // First poll failure should NOT immediately re-register (threshold clamped to 1)
      cloud.pollError = new Error('down');
      cloud.registerCalls = [];
      await vi.advanceTimersByTimeAsync(100); // fail 1
      expect(minLayer.getConsecutivePollFailures()).toBe(1);

      // Now at threshold=1, next cycle DOES re-register
      cloud.pollError = null;
      cloud.registerCalls = [];
      await vi.advanceTimersByTimeAsync(200);
      expect(cloud.registerCalls).toHaveLength(1);
      expect(minLayer.getConsecutivePollFailures()).toBe(0);

      await minLayer.stop();
      vi.useRealTimers();
    });

    it('stop during active polling does not re-schedule', async () => {
      vi.useFakeTimers();

      const stopLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
        },
        { createHttpClient: () => cloud },
      );

      await stopLayer.start(testIdentity());
      expect(stopLayer.isActive()).toBe(true);

      // Stop immediately
      await stopLayer.stop();
      expect(stopLayer.isActive()).toBe(false);

      // Advance time — no polls should fire
      let pollFired = false;
      const originalPoll = cloud.poll.bind(cloud);
      cloud.poll = async (...args: Parameters<typeof cloud.poll>) => {
        pollFired = true;
        return originalPoll(...args);
      };

      await vi.advanceTimersByTimeAsync(500);
      expect(pollFired).toBe(false);

      vi.useRealTimers();
    });

    it('survives a throwing listener without killing poll loop', async () => {
      vi.useFakeTimers();

      // Start with no peers — the peer will appear on the first scheduled poll
      cloud.nextResponse = { peers: [], assignedHub: null };

      const throwLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
        },
        { createHttpClient: () => cloud },
      );

      // Listener that throws every time
      let throwCount = 0;
      throwLayer.on('peer-discovered', () => {
        throwCount++;
        throw new Error('Listener exploded!');
      });

      await throwLayer.start(testIdentity());
      expect(throwCount).toBe(0); // No peers during start

      // Add a peer before first scheduled poll
      cloud.nextResponse = {
        peers: [
          {
            nodeId: 'throw-peer',
            hostname: 'tp',
            localIps: ['10.0.0.1'],
            domain: 'test-domain',
            port: 3000,
            startedAt: 1700000000000,
          },
        ],
        assignedHub: null,
      };

      // First scheduled poll triggers peer-discovered → listener throws
      // The .catch() in _schedulePoll should absorb it
      await vi.advanceTimersByTimeAsync(100);
      expect(throwCount).toBe(1);

      // Polling should continue despite the throw
      // Add another new peer so peer-discovered fires again
      cloud.nextResponse = {
        peers: [
          {
            nodeId: 'throw-peer',
            hostname: 'tp',
            localIps: ['10.0.0.1'],
            domain: 'test-domain',
            port: 3000,
            startedAt: 1700000000000,
          },
          {
            nodeId: 'throw-peer-2',
            hostname: 'tp2',
            localIps: ['10.0.0.2'],
            domain: 'test-domain',
            port: 3001,
            startedAt: 1700000000001,
          },
        ],
        assignedHub: null,
      };

      await vi.advanceTimersByTimeAsync(100);
      expect(throwCount).toBe(2); // Listener called again — poll loop survived

      await throwLayer.stop();
      vi.useRealTimers();
    });
  });

  // .........................................................................
  // Backoff and re-registration
  // .........................................................................

  describe('cloud-coordinated mode', () => {
    it('is off unless the coordinator says auto', async () => {
      // The default, and the one that changes nothing: the LAN organises
      // itself and the cloud's hub is a cold-start seed.
      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: 'peer-a',
      };

      await layer.start(testIdentity());

      expect(layer.isCloudCoordinated()).toBe(false);
    });

    it('is off for a coordinator too old to say', async () => {
      // `hubPolicy` is optional on the wire. A node talking to an older
      // coordinator must keep organising itself rather than stand down for a
      // decision nobody is making.
      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: 'peer-a',
        hubPolicy: undefined,
      };

      await layer.start(testIdentity());

      expect(layer.isCloudCoordinated()).toBe(false);
    });

    it('is on when the coordinator says auto and names a hub', async () => {
      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: 'peer-a',
        hubPolicy: 'auto',
      };

      await layer.start(testIdentity());

      expect(layer.isCloudCoordinated()).toBe(true);
    });

    it('is off while the cloud has not decided, even under auto', async () => {
      // Standing down for a hub nobody has named would leave the branch with
      // no hub at all. Coordination means obeying a decision, not waiting for
      // one.
      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: null,
        hubPolicy: 'auto',
      };

      await layer.start(testIdentity());

      expect(layer.isCloudCoordinated()).toBe(false);
    });

    it('is off once the layer stops, so a lost cloud returns the LAN to itself', async () => {
      // The case that matters most in a branch: the internet goes away. The
      // site must go back to organising itself rather than hold a decision
      // nobody is renewing.
      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: 'peer-a',
        hubPolicy: 'auto',
      };
      await layer.start(testIdentity());
      expect(layer.isCloudCoordinated()).toBe(true);

      await layer.stop();

      expect(layer.isCloudCoordinated()).toBe(false);
    });

    it('follows the coordinator back to manual', async () => {
      // Switching a domain off in the cloud has to reach the machines without
      // restarting them.
      vi.useFakeTimers();
      const polling = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 1000,
        },
        { createHttpClient: () => cloud },
      );
      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: 'peer-a',
        hubPolicy: 'auto',
      };
      await polling.start(testIdentity());
      expect(polling.isCloudCoordinated()).toBe(true);

      cloud.nextResponse = {
        peers: [fakePeer('peer-a')],
        assignedHub: 'peer-a',
        hubPolicy: 'manual',
      };
      await vi.advanceTimersByTimeAsync(1000);

      expect(polling.isCloudCoordinated()).toBe(false);
      await polling.stop();
      vi.useRealTimers();
    });
  });

  describe('exponential backoff', () => {
    it('doubles poll interval after each consecutive failure', async () => {
      vi.useFakeTimers();
      const backoffLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
          maxBackoffMs: 10000,
        },
        { createHttpClient: () => cloud },
      );

      await backoffLayer.start(testIdentity());
      expect(backoffLayer.getCurrentPollIntervalMs()).toBe(100);
      expect(backoffLayer.getConsecutivePollFailures()).toBe(0);

      // First failure → interval doubles to 200
      cloud.pollError = new Error('down');
      await vi.advanceTimersByTimeAsync(100);
      expect(backoffLayer.getConsecutivePollFailures()).toBe(1);
      expect(backoffLayer.getCurrentPollIntervalMs()).toBe(200);

      // Second failure → interval doubles to 400
      await vi.advanceTimersByTimeAsync(200);
      expect(backoffLayer.getConsecutivePollFailures()).toBe(2);
      expect(backoffLayer.getCurrentPollIntervalMs()).toBe(400);

      // Third failure → interval doubles to 800
      await vi.advanceTimersByTimeAsync(400);
      expect(backoffLayer.getConsecutivePollFailures()).toBe(3);
      expect(backoffLayer.getCurrentPollIntervalMs()).toBe(800);

      await backoffLayer.stop();
      vi.useRealTimers();
    });

    it('caps backoff at maxBackoffMs', async () => {
      vi.useFakeTimers();
      const backoffLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
          maxBackoffMs: 300, // low cap for fast test
        },
        { createHttpClient: () => cloud },
      );

      await backoffLayer.start(testIdentity());

      cloud.pollError = new Error('down');

      // 100 → 200
      await vi.advanceTimersByTimeAsync(100);
      expect(backoffLayer.getCurrentPollIntervalMs()).toBe(200);

      // 200 → 300 (capped)
      await vi.advanceTimersByTimeAsync(200);
      expect(backoffLayer.getCurrentPollIntervalMs()).toBe(300);

      // 300 → still 300 (capped)
      await vi.advanceTimersByTimeAsync(300);
      expect(backoffLayer.getCurrentPollIntervalMs()).toBe(300);

      await backoffLayer.stop();
      vi.useRealTimers();
    });

    it('resets backoff on successful poll', async () => {
      vi.useFakeTimers();
      const backoffLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
          maxBackoffMs: 10000,
        },
        { createHttpClient: () => cloud },
      );

      await backoffLayer.start(testIdentity());

      // Fail twice → interval 400
      cloud.pollError = new Error('down');
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(200);
      expect(backoffLayer.getConsecutivePollFailures()).toBe(2);
      expect(backoffLayer.getCurrentPollIntervalMs()).toBe(400);

      // Success → interval reset to 100
      cloud.pollError = null;
      await vi.advanceTimersByTimeAsync(400);
      expect(backoffLayer.getConsecutivePollFailures()).toBe(0);
      expect(backoffLayer.getCurrentPollIntervalMs()).toBe(100);

      await backoffLayer.stop();
      vi.useRealTimers();
    });

    it('uses default maxBackoffMs (300000) when not configured', async () => {
      const backoffLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
        },
        { createHttpClient: () => cloud },
      );

      await backoffLayer.start(testIdentity());
      // Default maxBackoffMs is 300000 — we can't easily test the cap
      // without many iterations, but we can verify the initial state
      expect(backoffLayer.getCurrentPollIntervalMs()).toBe(100);

      await backoffLayer.stop();
    });

    it('stop resets backoff state', async () => {
      vi.useFakeTimers();
      const backoffLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
          maxBackoffMs: 10000,
        },
        { createHttpClient: () => cloud },
      );

      await backoffLayer.start(testIdentity());

      // Accumulate some failures
      cloud.pollError = new Error('down');
      await vi.advanceTimersByTimeAsync(100);
      expect(backoffLayer.getConsecutivePollFailures()).toBe(1);

      await backoffLayer.stop();

      // After stop, backoff is reset
      expect(backoffLayer.getConsecutivePollFailures()).toBe(0);
      expect(backoffLayer.getCurrentPollIntervalMs()).toBe(100);

      vi.useRealTimers();
    });
  });

  describe('re-registration after prolonged failure', () => {
    it('attempts re-registration after reRegisterAfterFailures', async () => {
      vi.useFakeTimers();
      const reRegLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
          maxBackoffMs: 200, // keep backoff small for fast test
          reRegisterAfterFailures: 3, // re-register after 3 failures
        },
        { createHttpClient: () => cloud },
      );

      await reRegLayer.start(testIdentity());

      cloud.pollError = new Error('down');

      // Fail 3 times to reach threshold
      await vi.advanceTimersByTimeAsync(100); // fail 1, interval→200
      await vi.advanceTimersByTimeAsync(200); // fail 2, interval→200 (capped)
      await vi.advanceTimersByTimeAsync(200); // fail 3, interval→200 (capped)

      expect(reRegLayer.getConsecutivePollFailures()).toBe(3);

      // Next cycle: re-registration (not poll)
      cloud.pollError = null;
      cloud.registerCalls = [];
      await vi.advanceTimersByTimeAsync(200);

      // Should have called register, not poll
      expect(cloud.registerCalls).toHaveLength(1);
      expect(reRegLayer.getConsecutivePollFailures()).toBe(0);
      expect(reRegLayer.getCurrentPollIntervalMs()).toBe(100); // reset

      await reRegLayer.stop();
      vi.useRealTimers();
    });

    it('continues backoff if re-registration also fails', async () => {
      vi.useFakeTimers();
      const reRegLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
          maxBackoffMs: 1000,
          reRegisterAfterFailures: 2, // re-register after 2 failures
        },
        { createHttpClient: () => cloud },
      );

      await reRegLayer.start(testIdentity());

      // Fail polls to reach threshold
      cloud.pollError = new Error('down');
      await vi.advanceTimersByTimeAsync(100); // fail 1, interval=200
      await vi.advanceTimersByTimeAsync(200); // fail 2, interval=400

      expect(reRegLayer.getConsecutivePollFailures()).toBe(2);

      // Re-registration also fails
      cloud.registerError = new Error('still down');
      await vi.advanceTimersByTimeAsync(400);

      // Failure count increased, backoff continued
      expect(reRegLayer.getConsecutivePollFailures()).toBe(3);
      expect(reRegLayer.getCurrentPollIntervalMs()).toBe(800);

      await reRegLayer.stop();
      vi.useRealTimers();
    });

    it('defaults to reRegisterAfterFailures=10', async () => {
      vi.useFakeTimers();
      const defaultLayer = new CloudLayer(
        {
          enabled: true,
          endpoint: 'https://cloud.example.com',
          pollIntervalMs: 100,
          maxBackoffMs: 200,
        },
        { createHttpClient: () => cloud },
      );

      await defaultLayer.start(testIdentity());
      const initialRegisterCount = cloud.registerCalls.length;

      cloud.pollError = new Error('down');

      // Fail 9 times — should NOT re-register yet (all at maxBackoff=200)
      for (let i = 0; i < 9; i++) {
        await vi.advanceTimersByTimeAsync(200);
      }
      expect(defaultLayer.getConsecutivePollFailures()).toBe(9);
      expect(cloud.registerCalls.length).toBe(initialRegisterCount);

      // Fail 10th time — threshold reached, next will re-register
      await vi.advanceTimersByTimeAsync(200);
      expect(defaultLayer.getConsecutivePollFailures()).toBe(10);

      // Next cycle triggers re-registration
      cloud.pollError = null;
      cloud.registerCalls = [];
      await vi.advanceTimersByTimeAsync(200);
      expect(cloud.registerCalls).toHaveLength(1);

      await defaultLayer.stop();
      vi.useRealTimers();
    });
  });
  // .........................................................................
  // Registration keeps trying
  // .........................................................................

  describe('registration retry', () => {
    it('keeps trying after a failed registration, instead of dying', async () => {
      // THE BUG. `start()` returned false and stopped, which is right about
      // the immediate question — do not block the node on the cloud — and
      // wrong about every moment after: the only code that re-registers lives
      // in `_poll()`, and `_poll()` never runs unless `start()` finished. So
      // one failed call left the layer dead for the life of the process, and
      // the node stayed invisible to the Coordinator while syncing perfectly
      // over the LAN. Seen live: a workstation booted in the three seconds its
      // platform took to restart, got 503, and was still missing hours later.
      vi.useFakeTimers();
      try {
        cloud.registerError = new Error('Cloud register failed: 503');
        expect(
          await layer.start(testIdentity()),
          'falls through to broadcast',
        ).toBe(false);
        expect(layer.isActive()).toBe(false);
        const afterFirst = cloud.registerCalls.length;

        // The cloud comes back.
        cloud.registerError = null;
        await vi.advanceTimersByTimeAsync(6_000);

        expect(
          cloud.registerCalls.length,
          'it tried again without anybody restarting the node',
        ).toBeGreaterThan(afterFirst);
        expect(layer.isActive(), 'and activated once it got through').toBe(
          true,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('registers as the SAME node, so the retry adds no second identity', async () => {
      vi.useFakeTimers();
      try {
        cloud.registerError = new Error('nope');
        await layer.start(testIdentity());
        cloud.registerError = null;
        await vi.advanceTimersByTimeAsync(6_000);
        const ids = new Set(cloud.registerCalls.map((c) => c.info.nodeId));
        expect(ids.size, 'one identity, however many attempts').toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('backs off, so an hour of downtime is not thousands of requests', async () => {
      vi.useFakeTimers();
      try {
        cloud.registerError = new Error('still down');
        await layer.start(testIdentity());
        await vi.advanceTimersByTimeAsync(120_000);
        // Two minutes of a dead cloud at a 5s floor doubling to a 60s ceiling
        // is a handful of attempts, not twenty-four.
        expect(cloud.registerCalls.length).toBeLessThan(8);
        expect(cloud.registerCalls.length).toBeGreaterThan(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does nothing if the layer became active while the retry waited', async () => {
      // A pending retry and a layer that started by another route: the retry
      // must not register a second time for a node that is already in. The
      // timer is deliberately not cancelled on success — the guard is what
      // makes that safe, so the guard is what is tested.
      vi.useFakeTimers();
      try {
        cloud.registerError = new Error('down');
        await layer.start(testIdentity());
        cloud.registerError = null;

        // Something else starts it before the retry fires.
        expect(await layer.start(testIdentity())).toBe(true);
        const afterStart = cloud.registerCalls.length;

        await vi.advanceTimersByTimeAsync(120_000);
        expect(
          cloud.registerCalls.length,
          'the waiting retry registered an already-registered node',
        ).toBe(afterStart);
      } finally {
        vi.useRealTimers();
      }
    });

    it('stops retrying once the layer is stopped', async () => {
      // A retry outliving `stop()` would register a node that has been told to
      // go away, which is worse than not registering one that wants to stay.
      vi.useFakeTimers();
      try {
        cloud.registerError = new Error('down');
        await layer.start(testIdentity());
        await layer.stop();
        const after = cloud.registerCalls.length;
        cloud.registerError = null;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(cloud.registerCalls.length).toBe(after);
        expect(layer.isActive()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
