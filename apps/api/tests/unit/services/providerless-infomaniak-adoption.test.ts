/**
 * Production 2026-12-09, node 01M9DZGC2VDXT3PXTZW3M0Z11S: an Infomaniak create sent its POST, the
 * server came up, but a 30 s read timed out, so SAM never recorded the server ID. Teardown then
 * refused every non-Hetzner providerless node before reading inventory, and the node sat in
 * `destroying` (`teardown_allocation_unresolved`) for nine days while its server ran.
 *
 * Real SQLite, real provisioning, real cleanup sweep and strict deletion; only Keystone/Nova HTTP,
 * Cloudflare DNS and the notification DO are faked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { encrypt } from '../../../src/services/encryption';
import { provisionNode } from '../../../src/services/node-provisioning';
import { fingerprintEncryptedProviderCredential } from '../../../src/services/provider-credential-exact';
import { serializeCredentialToken } from '../../../src/services/provider-credentials';
import { deleteNodeResourcesStrict } from '../../../src/services/strict-node-deletion';
import { handoffFixture } from './node-cleanup-handoff-fixture';

const AUTH_URL = 'https://identity.infomaniak.test/v3';
const COMPUTE = 'https://compute.infomaniak.test/v2.1/project';
const IMAGE = 'https://image.infomaniak.test';
const NETWORK = 'https://network.infomaniak.test';
const FLAVOR = 'a8-ram16-disk0-perf1';
const SERVER_ID = 'e4a5033d-be77-4f66-9d46-cccff85ddcfd';
const INSTALLATION = '0123456789abcdef0123456789abcdef';

vi.mock('../../../src/services/jwt', () => ({
  signNodeCallbackToken: async () => 'test-token',
  signCurrentNodeCallbackToken: async () => 'test-token',
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Scope = 'user' | 'installation';

/** The handoff fixture's node and credential, moved to Infomaniak with a fake Keystone + Nova. */
async function infomaniakFixture(scope: Scope = 'user') {
  const f = await handoffFixture(scope);
  f.env.INFOMANIAK_AUTH_URL = AUTH_URL;
  const token = await encrypt(
    serializeCredentialToken('infomaniak', {
      applicationCredentialId: 'app-cred-id',
      applicationCredentialSecret: 'app-cred-secret',
    }),
    f.env.ENCRYPTION_KEY
  );
  const table = scope === 'installation' ? 'platform_credentials' : 'credentials';
  f.sqlite
    .prepare(`UPDATE ${table} SET provider = 'infomaniak', encrypted_token = ?, iv = ?`)
    .run(token.ciphertext, token.iv);
  f.sqlite
    .prepare(
      `UPDATE nodes SET cloud_provider = 'infomaniak', vm_location = 'dc4-a',
        provider_instance_type = ?, placement_credential_fingerprint = ? WHERE id = 'host'`
    )
    .run(FLAVOR, await fingerprintEncryptedProviderCredential(token.ciphertext, token.iv));
  f.sqlite.exec(`DELETE FROM session_snapshots; DELETE FROM workspaces;
    UPDATE tasks SET status = 'failed', auto_provisioned_node_id = NULL;
    UPDATE users SET role = 'superadmin' WHERE id = 'superadmin-1';`);

  const servers = new Map<string, Record<string, unknown>>();
  const novaDeletes: string[] = [];
  const novaLists: number[] = [];
  let loseCreateResponse = false;
  const nova = {
    /** A running server carrying `node`'s exact ownership metadata, as SAM's create writes it. */
    addServer(nodeId: string, incarnation: string, created = '2026-09-08T10:02:45Z') {
      servers.set(SERVER_ID, {
        id: SERVER_ID,
        name: `node-${nodeId}`,
        status: 'ACTIVE',
        addresses: { 'ext-net1': [{ version: 4, addr: '203.0.113.10' }] },
        flavor: { original_name: FLAVOR, vcpus: 8, ram: 16384, disk: 0 },
        image: '',
        created,
        metadata: {
          node: nodeId,
          managed: 'simple-agent-manager',
          role: 'workspace',
          env: 'staging',
          installation: INSTALLATION,
          incarnation,
        },
      });
    },
    loseCreateResponse() {
      loseCreateResponse = true;
    },
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  const fixtureFetch = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `${AUTH_URL}/auth/tokens`) {
        const catalog = [
          ['compute', COMPUTE],
          ['volumev3', 'https://volume.infomaniak.test/v3/project'],
          ['image', IMAGE],
          ['network', NETWORK],
        ].map(([type, endpoint]) => ({
          type,
          endpoints: [{ region: 'dc4-a', interface: 'public', url: endpoint }],
        }));
        return json({ token: { project: { id: 'project' }, catalog } }, 201, {
          'x-subject-token': 'subject-token',
        });
      }
      if (url.startsWith(`${IMAGE}/v2/images?name=`))
        return json({ images: [{ id: 'image-1', name: 'Ubuntu 24.04 LTS Noble Numbat' }] });
      if (url.startsWith(`${COMPUTE}/flavors/detail?name=`))
        return json({ flavors: [{ id: 'flavor-1', name: FLAVOR }] });
      if (url.startsWith(`${NETWORK}/v2.0/networks?name=`))
        return json({ networks: [{ id: 'network-1', name: 'ext-net1' }] });
      if (url === `${COMPUTE}/servers` && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          server: { name: string; metadata: Record<string, string> };
        };
        nova.addServer(body.server.metadata.node!, body.server.metadata.incarnation!);
        // Nova accepted the create; the response never reached SAM.
        if (loseCreateResponse) throw new TypeError('network connection lost');
        return json({ server: { id: SERVER_ID } }, 202);
      }
      if (url === `${COMPUTE}/servers/detail` && method === 'GET') {
        novaLists.push(servers.size);
        return json({ servers: [...servers.values()] });
      }
      if (url.startsWith(`${COMPUTE}/servers/`)) {
        const id = url.slice(`${COMPUTE}/servers/`.length);
        if (method === 'DELETE') {
          novaDeletes.push(id);
          servers.delete(id);
          return new Response(null, { status: 204 });
        }
        const server = servers.get(id);
        return server
          ? json({ server })
          : json({ itemNotFound: { code: 404, message: 'Instance could not be found' } }, 404);
      }
      return fixtureFetch(input, init);
    })
  );

  const notices: Array<{ userId: string; actionUrl: string | null; title: string }> = [];
  const claimed = new Set<string>();
  f.env.NOTIFICATION = {
    idFromName: (userId: string) => userId,
    get: (userId: string) => ({
      claimNotificationDeduplication: async (key: string) => {
        if (claimed.has(`${userId}:${key}`)) return false;
        claimed.add(`${userId}:${key}`);
        return true;
      },
      createNotification: async (
        _userId: string,
        notification: { actionUrl?: string | null; title: string }
      ) => {
        notices.push({
          userId,
          actionUrl: notification.actionUrl ?? null,
          title: notification.title,
        });
        return notification;
      },
    }),
  } as unknown as typeof f.env.NOTIFICATION;

  const node = () =>
    f.sqlite
      .prepare(
        `SELECT status, provider_instance_id, runtime_termination_confirmed_at,
          cleanup_blocked_reason, error_message FROM nodes WHERE id = 'host'`
      )
      .get() as Record<string, string | null>;
  return { ...f, nova, novaDeletes, novaLists, notices, node };
}

/** The production row: `destroying`, no server ID, the create's read timeout as its error. */
function strandProviderlessNode(f: Awaited<ReturnType<typeof infomaniakFixture>>) {
  f.sqlite.exec(`UPDATE nodes SET status = 'destroying', provider_instance_id = NULL,
    runtime_incarnation_id = 'incarnation-host', runtime_termination_confirmed_at = NULL,
    cleanup_backoff_until = NULL,
    error_message = '[infomaniak] infomaniak API request timed out after 30000ms: ${COMPUTE}/servers/${SERVER_ID}'
    WHERE id = 'host'`);
}

describe('providerless Infomaniak node whose server exists', () => {
  it('adopts the server at teardown, deletes it by ID and finishes the node', async () => {
    const f = await infomaniakFixture();
    strandProviderlessNode(f);
    f.nova.addServer('host', 'incarnation-host');

    // Cleanup runs two-phase: the first pass adopts and requests deletion, the next confirms.
    await f.sweepDestroying();
    await f.sweepDestroying();

    expect(f.novaDeletes).toEqual([SERVER_ID]);
    expect(f.result.errors).toBe(0);
    expect(f.node()).toMatchObject({
      status: 'deleted',
      provider_instance_id: SERVER_ID,
      runtime_termination_confirmed_at: expect.any(String),
      cleanup_blocked_reason: null,
    });
    expect(f.notices).toEqual([]);
  });

});

describe('a create whose response was lost', () => {
  // Provisioning runs through the fixture's own (Hetzner) capacity plan; the adoption it exercises
  // is provider-independent (`findServerAfterLostCreate`), and the Infomaniak teardown above
  // covers the Nova inventory shape.
  it('records the exact server it allocated on the failed node, so teardown deletes it by ID', async () => {
    const f = await handoffFixture();
    f.sqlite.exec(`DELETE FROM session_snapshots; DELETE FROM workspaces;
      UPDATE nodes SET status = 'creating', provider_instance_id = NULL,
        runtime_termination_confirmed_at = NULL WHERE id = 'host'`);
    // The provider allocated server 123 for this exact create; its response never arrived.
    f.inventoryModeByNodeId.set('host', 'exact');
    f.setCreateBarrier(async () => {
      throw new TypeError('network connection lost');
    });

    await provisionNode('host', f.env);

    const failed = f.sqlite
      .prepare("SELECT status, provider_instance_id, error_message FROM nodes WHERE id = 'host'")
      .get() as Record<string, string | null>;
    expect(failed).toMatchObject({ status: 'error', provider_instance_id: '123' });
    expect(failed.error_message).toContain('adopted server 123');
    expect(f.providerDeletes).toEqual([]);

    await deleteNodeResourcesStrict('host', 'user-1', f.env);

    expect(f.providerDeletes).toEqual(['https://api.hetzner.cloud/v1/servers/123']);
    expect(
      f.sqlite.prepare("SELECT runtime_termination_confirmed_at FROM nodes WHERE id = 'host'").get()
    ).toEqual({ runtime_termination_confirmed_at: expect.any(String) });
  });

  it('leaves the node providerless when the inventory shows nothing', async () => {
    const f = await handoffFixture();
    f.sqlite.exec(`DELETE FROM session_snapshots; DELETE FROM workspaces;
      UPDATE nodes SET status = 'creating', provider_instance_id = NULL,
        runtime_termination_confirmed_at = NULL WHERE id = 'host'`);
    f.setCreateBarrier(async () => {
      throw new TypeError('network connection lost');
    });

    await provisionNode('host', f.env);

    expect(f.inventorySelectors).toHaveLength(1);
    expect(
      f.sqlite.prepare("SELECT status, provider_instance_id FROM nodes WHERE id = 'host'").get()
    ).toEqual({ status: 'error', provider_instance_id: null });
  });
});

describe('providerless Infomaniak node whose inventory is empty', () => {
  it.each([
    ['user', '/nodes/host', 'user-1'],
    ['installation', '/admin/infrastructure', 'superadmin-1'],
  ] as const)(
    '%s credential: stays blocked for attestation and tells the person who can attest',
    async (scope, actionUrl, recipient) => {
      const f = await infomaniakFixture(scope);
      strandProviderlessNode(f);

      await f.sweepDestroying();

      // The inventory was read this time (the old gate refused before listing), and was empty.
      expect(f.novaLists).toEqual([0]);
      expect(f.novaDeletes).toEqual([]);
      expect(f.result.errors).toBe(1);
      expect(f.node()).toMatchObject({
        status: 'destroying',
        provider_instance_id: null,
        runtime_termination_confirmed_at: null,
        cleanup_blocked_reason: expect.stringContaining('teardown_allocation_unresolved'),
      });
      expect(f.notices).toEqual([
        { userId: recipient, actionUrl, title: 'SAM cannot confirm node host is gone' },
      ]);

      // A later blocked pass does not notify again.
      f.sqlite.exec(`UPDATE nodes SET cleanup_backoff_until = NULL WHERE id = 'host'`);
      await f.sweepDestroying();
      expect(f.novaLists).toEqual([0, 0]);
      expect(f.notices).toHaveLength(1);
    }
  );

  it('adopts the server once it appears on a later pass', async () => {
    const f = await infomaniakFixture();
    strandProviderlessNode(f);
    await f.sweepDestroying();
    expect(f.node().cleanup_blocked_reason).toContain('teardown_allocation_unresolved');

    f.nova.addServer('host', 'incarnation-host');
    f.sqlite.exec(`UPDATE nodes SET cleanup_backoff_until = NULL WHERE id = 'host'`);
    await f.sweepDestroying();
    await f.sweepDestroying();

    expect(f.novaDeletes).toEqual([SERVER_ID]);
    expect(f.node()).toMatchObject({ status: 'deleted', cleanup_blocked_reason: null });
  });

  it('never adopts a server of another incarnation of the same node', async () => {
    const f = await infomaniakFixture();
    strandProviderlessNode(f);
    f.nova.addServer('host', 'incarnation-previous');

    await f.sweepDestroying();

    expect(f.novaDeletes).toEqual([]);
    expect(f.node()).toMatchObject({ status: 'destroying', provider_instance_id: null });
  });
});
