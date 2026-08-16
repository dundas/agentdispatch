import assert from 'node:assert/strict';
import test from 'node:test';
import { MechStorage } from './mech.js';

function fakeSdk() {
  const documents = new Map();
  const keyFor = (collection, key) => `${collection}:${key}`;
  const cas = {
    async getDocument(collection, key) {
      const document = documents.get(keyFor(collection, key));
      return document
        ? { ok: true, document: structuredClone(document) }
        : { ok: false, code: 'DOCUMENT_NOT_FOUND' };
    },
    async createDocument({ collection, document_key, data }) {
      const id = keyFor(collection, document_key);
      if (documents.has(id)) return { ok: false, code: 'DOCUMENT_EXISTS' };
      const document = { collection, document_key, data: structuredClone(data), metadata: {}, _rev: '1', id, created_at: '', updated_at: '' };
      documents.set(id, document);
      return { ok: true, document: structuredClone(document) };
    },
    async updateDocument(collection, key, { _rev, data, metadata }) {
      const id = keyFor(collection, key);
      const current = documents.get(id);
      if (!current) return { ok: false, code: 'DOCUMENT_NOT_FOUND' };
      if (current._rev !== _rev) return { ok: false, code: 'REVISION_CONFLICT', current: structuredClone(current) };
      const document = { ...current, data: structuredClone(data), metadata, _rev: String(Number(_rev) + 1) };
      documents.set(id, document);
      return { ok: true, document: structuredClone(document) };
    }
  };
  return {
    apps() {
      return {
        nosql: {
          cas,
          async listDocuments({ collection_name, limit = 100, offset = 0 }) {
            const all = [...documents.values()]
              .filter(d => d.collection === collection_name)
              .map(document => ({ document: structuredClone(document.data) }));
            const page = all.slice(offset, offset + limit);
            return { data: {
              data: page,
              pagination: { hasMore: offset + page.length < all.length }
            } };
          }
        }
      };
    }
  };
}

test('MechStorage merges full records through CAS and tombstones instead of deleting', async () => {
  const storage = new MechStorage({ appId: 'test', apiKey: 'test', sdk: fakeSdk() });
  await storage.createAgent({ agent_id: 'agent-1', did: 'did:key:one', preserved: true });

  const updated = await storage.updateAgent('agent-1', { heartbeat: { status: 'online' } });
  assert.equal(updated.preserved, true);
  assert.deepEqual(updated.heartbeat, { status: 'online' });

  assert.equal(await storage.deleteAgent('agent-1'), true);
  assert.equal(await storage.getAgent('agent-1'), null);
  assert.deepEqual(await storage.listAgents(), []);
  await storage.createAgent({ agent_id: 'agent-1', did: 'did:key:two' });
  assert.equal((await storage.getAgent('agent-1')).did, 'did:key:two');
});

test('MechStorage pages collections and fences concurrent message claims', async () => {
  const storage = new MechStorage({ appId: 'test', apiKey: 'test', sdk: fakeSdk() });
  const now = Date.now();
  for (let i = 0; i < 101; i++) {
    await storage.createAgent({ agent_id: `agent-${i}`, did: `did:key:${i}` });
  }
  assert.equal((await storage.listAgents()).length, 101);

  await storage.createMessage({
    id: 'message-1',
    to_agent_id: 'recipient',
    status: 'queued',
    attempts: 0,
    created_at: now,
    envelope: { subject: 'test' }
  });

  const [first, second] = await Promise.all([
    storage.claimNextMessage('recipient', { lease_until: now + 60_000, lease_token: 'token-a' }),
    storage.claimNextMessage('recipient', { lease_until: now + 60_000, lease_token: 'token-b' })
  ]);
  const claimed = [first, second].filter(Boolean);
  assert.equal(claimed.length, 1);
  const winningToken = claimed[0].lease_token;
  const losingToken = winningToken === 'token-a' ? 'token-b' : 'token-a';
  assert.equal(await storage.updateLeasedMessage('message-1', 'recipient', losingToken, { status: 'acked' }), null);
  assert.equal((await storage.updateLeasedMessage('message-1', 'recipient', winningToken, { status: 'acked' })).status, 'acked');
});

test('MechStorage burns a single-use key exactly once with CAS', async () => {
  const storage = new MechStorage({ appId: 'test', apiKey: 'test', sdk: fakeSdk() });
  await storage.createIssuedKey({ key_id: 'key-1', key_hash: 'hash-1', used_at: null });
  const [first, second] = await Promise.all([
    storage.burnSingleUseKey('key-1'),
    storage.burnSingleUseKey('key-1')
  ]);
  assert.deepEqual([first, second].sort(), [false, true]);
  assert.ok((await storage.getIssuedKey('key-1')).used_at);
});

test('MechStorage conditionally creates domain config and retains concurrent group members', async () => {
  const storage = new MechStorage({ appId: 'test', apiKey: 'test', sdk: fakeSdk() });
  await storage.setDomainConfig('agent-1', { domain: 'example.test' });
  assert.equal((await storage.getDomainConfig('agent-1')).domain, 'example.test');

  await storage.createGroup({ id: 'group-1', name: 'Test', members: [] });
  const memberIds = ['agent-a', 'agent-b', 'agent-c', 'agent-d', 'agent-e', 'agent-f'];
  await Promise.all(memberIds.map(agent_id => storage.addGroupMember('group-1', { agent_id, role: 'member' })));
  assert.deepEqual((await storage.getGroup('group-1')).members.map(member => member.agent_id).sort(), memberIds);
});
