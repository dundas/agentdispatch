import { createStorageSdk } from '@mech/storage-sdk';

/**
 * Mech Storage backend for ADMP
 * Implements the same interface as MemoryStorage using Mech's NoSQL APIs.
 */

export class MechStorage {
  constructor({ baseUrl, appId, apiKey, sdk } = {}) {
    this.baseUrl = baseUrl?.replace(/\/+$/, '');
    this.appId = appId;
    this.apiKey = apiKey;
    this.isInjectedSdk = Boolean(sdk);
    this.sdk = sdk || (this.appId && this.apiKey
      ? createStorageSdk({ baseUrl: this.baseUrl, apiKey: this.apiKey })
      : null);
  }

  ensureConfigured() {
    if (!this.appId || !this.apiKey || (!this.baseUrl && !this.isInjectedSdk)) {
      throw new Error('Mech Storage is not configured. Set MECH_BASE_URL, MECH_APP_ID, and MECH_API_KEY.');
    }
  }

  get nosql() {
    this.ensureConfigured();
    return this.sdk.apps(this.appId).nosql;
  }

  async createDocument(collection, documentKey, data) {
    const result = await this.nosql.cas.createDocument({
      collection,
      document_key: documentKey,
      data
    });
    if (result.ok) return result.document.data;

    // Physical delete is not available in the SDK contract. Reuse a logical
    // tombstone only when its current revision can be conditionally revived.
    const existing = await this.nosql.cas.getDocument(collection, documentKey);
    if (existing.ok && existing.document.data?._deleted) {
      const revived = await this.nosql.cas.updateDocument(collection, documentKey, {
        _rev: existing.document._rev,
        data,
        metadata: existing.document.metadata
      });
      if (revived.ok) return revived.document.data;
    }

    const error = new Error(`Mech document already exists: ${collection}/${documentKey}`);
    error.code = result.code;
    throw error;
  }

  async getDocument(collection, documentKey) {
    const result = await this.nosql.cas.getDocument(collection, documentKey);
    return result.ok && !result.document.data._deleted ? result.document : null;
  }

  async getData(collection, documentKey) {
    const document = await this.getDocument(collection, documentKey);
    return document?.data || null;
  }

  async listDocuments(collection) {
    const documents = [];
    const pageSize = 100;
    let offset = 0;
    let hasMore = true;

    while (hasMore) {
      const result = await this.nosql.listDocuments({
        collection_name: collection,
        limit: pageSize,
        offset
      });
      if (result.error) {
        const error = new Error(result.error.message || `Mech document list failed for ${collection}`);
        error.code = result.error.code;
        throw error;
      }
      const page = result.data?.data || [];
      documents.push(...page
        .filter(document => !document.document?._deleted)
        .map(document => document.document));
      hasMore = result.data?.pagination?.hasMore === true;
      offset += page.length;
      if (hasMore && page.length === 0) {
        throw new Error(`Mech document pagination stalled for collection ${collection}`);
      }
    }

    return documents;
  }

  async updateDocument(collection, documentKey, updates) {
    // All updates are complete-record CAS writes. A conflict is retried from the
    // returned current revision so unrelated concurrent fields are preserved.
    let current = await this.getDocument(collection, documentKey);
    if (!current) return null;
    for (let attempt = 0; current && attempt < 3; attempt++) {
      const data = { ...current.data, ...updates };
      const result = await this.nosql.cas.updateDocument(collection, documentKey, {
        _rev: current._rev,
        data,
        metadata: current.metadata
      });
      if (result.ok) return result.document.data;
      if (result.code === 'DOCUMENT_NOT_FOUND') return null;
      current = result.current || await this.getDocument(collection, documentKey);
    }
    throw new Error(`Mech CAS update conflicted repeatedly: ${collection}/${documentKey}`);
  }

  async tombstoneDocument(collection, documentKey) {
    const updated = await this.updateDocument(collection, documentKey, {
      _deleted: true,
      deleted_at: Date.now(),
      updated_at: Date.now()
    });
    return updated !== null;
  }

  async transitionDocument(collection, documentKey, transition, maxAttempts = 3) {
    let current = await this.getDocument(collection, documentKey);
    for (let attempt = 0; current && attempt < maxAttempts; attempt++) {
      const next = transition(current.data);
      if (!next) return null;
      const result = await this.nosql.cas.updateDocument(collection, documentKey, {
        _rev: current._rev,
        data: next,
        metadata: current.metadata
      });
      if (result.ok) return result.document.data;
      if (result.code === 'DOCUMENT_NOT_FOUND') return null;
      current = result.current && !result.current.data._deleted
        ? result.current
        : await this.getDocument(collection, documentKey);
      if (current && attempt + 1 < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, Math.min(2 ** attempt, 25)));
      }
    }
    return null;
  }

  async claimNextMessage(agentId, { lease_until, lease_token }) {
    const now = Date.now();
    const candidates = (await this.listDocuments('admp_messages'))
      .filter(message => message.to_agent_id === agentId
        && message.status === 'queued'
        && (!message.expires_at || message.expires_at > now))
      .sort((a, b) => a.created_at - b.created_at);

    for (const candidate of candidates) {
      const claimed = await this.transitionDocument('admp_messages', candidate.id, current => {
        if (current.to_agent_id !== agentId
          || current.status !== 'queued'
          || (current.expires_at && current.expires_at <= Date.now())) return null;
        return {
          ...current,
          status: 'leased',
          lease_until,
          lease_token,
          attempts: (current.attempts || 0) + 1,
          updated_at: Date.now()
        };
      });
      if (claimed) return claimed;
    }
    return null;
  }

  async updateLeasedMessage(messageId, agentId, leaseToken, updates) {
    return this.transitionDocument('admp_messages', messageId, current => {
      if (current.to_agent_id !== agentId
        || current.status !== 'leased'
        || !leaseToken
        || current.lease_token !== leaseToken
        || !current.lease_until
        || current.lease_until <= Date.now()) return null;
      return {
        ...current,
        ...updates,
        lease_token: updates.status && updates.status !== 'leased' ? null : current.lease_token,
        updated_at: Date.now()
      };
    });
  }

  extractDocument(wrapper) {
    if (!wrapper) return null;
    if (wrapper.document) return wrapper.document;
    if (wrapper.data && wrapper.data.document) return wrapper.data.document;
    return wrapper;
  }

  extractDocuments(listJson) {
    const docs = Array.isArray(listJson?.data) ? listJson.data : [];
    return docs.map(doc => (doc.document ? doc.document : doc));
  }

  /**
   * Compatibility bridge for the existing adapter methods. It intentionally
   * does not perform HTTP itself: every operation is routed through the SDK's
   * list/create/CAS primitives while the public storage interface is migrated.
   */
  async request(path, { method = 'GET', body, allow404 = false } = {}) {
    const keyLookup = path.match(/^\/nosql\/documents\/key\/([^?]+)\?collection_name=(.+)$/);
    const documentPath = path.match(/^\/nosql\/documents\/([^/]+)\/([^/?]+)$/);
    const legacyDeletePath = path.match(/^\/nosql\/documents\/([^?]+)\?collection_name=(.+)$/);
    const listPath = path.match(/^\/nosql\/documents\?collection_name=([^&]+)/);

    if (method === 'POST' && path === '/nosql/documents') {
      const data = await this.createDocument(body.collection_name, body.document_key, body.data);
      return { status: 201, json: { data: { document: data } } };
    }

    if (method === 'GET' && keyLookup) {
      const document = await this.getDocument(decodeURIComponent(keyLookup[2]), decodeURIComponent(keyLookup[1]));
      if (!document || document.data._deleted) return { status: 404, json: null };
      return { status: 200, json: { data: { document: document.data } } };
    }

    if (method === 'GET' && listPath) {
      const documents = await this.listDocuments(decodeURIComponent(listPath[1]));
      return { status: 200, json: { data: documents.map(document => ({ document })) } };
    }

    if (method === 'PUT' && documentPath) {
      const [collection, key] = [decodeURIComponent(documentPath[1]), decodeURIComponent(documentPath[2])];
      const data = await this.updateDocument(collection, key, body?.data || {});
      if (data) return { status: 200, json: { data: { document: data } } };
      const error = new Error(`Mech document not found: ${collection}/${key}`);
      error.status = 404;
      throw error;
    }

    if (method === 'DELETE' && (documentPath || legacyDeletePath)) {
      const collection = decodeURIComponent(documentPath ? documentPath[1] : legacyDeletePath[2]);
      const key = decodeURIComponent(documentPath ? documentPath[2] : legacyDeletePath[1]);
      // The SDK has no physical delete primitive. Preserve auditability until
      // retention is explicitly designed by marking the document deleted.
      const removed = await this.tombstoneDocument(collection, key);
      return { status: removed ? 200 : 404, json: null };
    }

    const error = new Error(`Unsupported Mech SDK operation: ${method} ${path}`);
    error.status = 400;
    if (allow404) return { status: 404, json: null };
    throw error;
  }

  domainConfigKey(agentId) {
    return `domain:${agentId}`;
  }

  // ============ AGENTS ============

  async createAgent(agent) {
    const now = Date.now();
    const stored = {
      ...agent,
      created_at: now,
      updated_at: now
    };

    await this.request('/nosql/documents', {
      method: 'POST',
      body: {
        collection_name: 'admp_agents',
        document_key: stored.agent_id,
        data: stored
      }
    });

    return stored;
  }

  async getAgent(agentId) {
    const { status, json } = await this.request(
      `/nosql/documents/key/${encodeURIComponent(agentId)}?collection_name=admp_agents`,
      { allow404: true }
    );

    if (status === 404) {
      return null;
    }

    const agentDoc = json?.data;
    const agent = this.extractDocument(agentDoc);
    return agent || null;
  }

  async updateAgent(agentId, updates) {
    const now = Date.now();
    const patch = {
      ...updates,
      updated_at: now
    };

    await this.request(`/nosql/documents/admp_agents/${encodeURIComponent(agentId)}`, {
      method: 'PUT',
      body: {
        data: patch
      }
    });

    return this.getAgent(agentId);
  }

  async deleteAgent(agentId) {
    const { status } = await this.request(
      `/nosql/documents/admp_agents/${encodeURIComponent(agentId)}`,
      { method: 'DELETE', allow404: true }
    );

    return status === 200 || status === 204;
  }

  async listAgents(filter = {}) {
    const { json } = await this.request('/nosql/documents?collection_name=admp_agents&limit=1000');
    let agents = this.extractDocuments(json);

    if (filter.status) {
      agents = agents.filter(a => a.heartbeat?.status === filter.status);
    }

    if (filter.registration_status) {
      agents = agents.filter(a => a.registration_status === filter.registration_status);
    }

    if (filter.tenant_id) {
      agents = agents.filter(a => a.tenant_id === filter.tenant_id);
    }

    return agents;
  }

  async getAgentByDid(did) {
    const { json } = await this.request('/nosql/documents?collection_name=admp_agents&limit=1000');
    const agents = this.extractDocuments(json);
    return agents.find(a => a.did === did) || null;
  }

  // ============ TENANTS ============

  async createTenant(tenant) {
    const now = Date.now();
    const stored = {
      ...tenant,
      created_at: now,
      updated_at: now
    };

    await this.request('/nosql/documents', {
      method: 'POST',
      body: {
        collection_name: 'admp_tenants',
        document_key: stored.tenant_id,
        data: stored
      }
    });

    return stored;
  }

  async getTenant(tenantId) {
    const { status, json } = await this.request(
      `/nosql/documents/key/${encodeURIComponent(tenantId)}?collection_name=admp_tenants`,
      { allow404: true }
    );

    if (status === 404) return null;

    const doc = json?.data;
    return this.extractDocument(doc) || null;
  }

  async updateTenant(tenantId, updates) {
    const now = Date.now();
    const patch = {
      ...updates,
      updated_at: now
    };

    await this.request(`/nosql/documents/admp_tenants/${encodeURIComponent(tenantId)}`, {
      method: 'PUT',
      body: { data: patch }
    });

    return this.getTenant(tenantId);
  }

  async deleteTenant(tenantId) {
    const { status } = await this.request(
      `/nosql/documents/admp_tenants/${encodeURIComponent(tenantId)}`,
      { method: 'DELETE', allow404: true }
    );
    return status === 200 || status === 204;
  }

  async listTenants() {
    const { json } = await this.request('/nosql/documents?collection_name=admp_tenants&limit=1000');
    return this.extractDocuments(json);
  }

  async getAgentsByTenant(tenantId) {
    const { json } = await this.request('/nosql/documents?collection_name=admp_agents&limit=1000');
    const agents = this.extractDocuments(json);
    return agents.filter(a => a.tenant_id === tenantId);
  }

  // ============ MESSAGES / INBOX ============

  async createMessage(message) {
    const now = Date.now();
    const stored = {
      ...message,
      created_at: now,
      updated_at: now
    };

    await this.request('/nosql/documents', {
      method: 'POST',
      body: {
        collection_name: 'admp_messages',
        document_key: stored.id,
        data: stored
      }
    });

    return stored;
  }

  async getMessage(messageId) {
    const { status, json } = await this.request(
      `/nosql/documents/key/${encodeURIComponent(messageId)}?collection_name=admp_messages`,
      { allow404: true }
    );

    if (status === 404) {
      return null;
    }

    const msgDoc = json?.data;
    const message = this.extractDocument(msgDoc);
    return message || null;
  }

  async updateMessage(messageId, updates) {
    const now = Date.now();
    const patch = {
      ...updates,
      updated_at: now
    };

    await this.request(`/nosql/documents/admp_messages/${encodeURIComponent(messageId)}`, {
      method: 'PUT',
      body: {
        data: patch
      }
    });

    return this.getMessage(messageId);
  }

  async deleteMessage(messageId) {
    const { status } = await this.request(
      `/nosql/documents/admp_messages/${encodeURIComponent(messageId)}`,
      { method: 'DELETE', allow404: true }
    );

    return status === 200 || status === 204;
  }

  async getInbox(agentId, status = null) {
    const { json } = await this.request('/nosql/documents?collection_name=admp_messages&limit=1000');
    let messages = this.extractDocuments(json).filter(m => m.to_agent_id === agentId);

    if (status) {
      messages = messages.filter(m => m.status === status);
    }

    return messages;
  }

  async getInboxStats(agentId) {
    const messages = await this.getInbox(agentId);

    return {
      total: messages.length,
      queued: messages.filter(m => m.status === 'queued').length,
      leased: messages.filter(m => m.status === 'leased').length,
      acked: messages.filter(m => m.status === 'acked').length,
      failed: messages.filter(m => m.status === 'failed').length
    };
  }

  // ============ CLEANUP / STATS ============

  async expireLeases() {
    const now = Date.now();
    const { json } = await this.request('/nosql/documents?collection_name=admp_messages&limit=1000');
    const messages = this.extractDocuments(json);

    let expired = 0;

    for (const message of messages) {
      if (message.status === 'leased' && message.lease_until && message.lease_until < now) {
        const requeued = await this.transitionDocument('admp_messages', message.id, current => {
          if (current.status !== 'leased' || !current.lease_until || current.lease_until >= Date.now()) return null;
          return { ...current, status: 'queued', lease_until: null, lease_token: null, updated_at: Date.now() };
        });
        if (requeued) expired++;
      }
    }

    return expired;
  }

  async expireMessages() {
    const now = Date.now();
    const { json } = await this.request('/nosql/documents?collection_name=admp_messages&limit=1000');
    const messages = this.extractDocuments(json);

    let expired = 0;

    for (const message of messages) {
      const age = now - message.created_at;
      const ttl = message.ttl_sec * 1000;

      if (age > ttl) {
        await this.updateMessage(message.id, {
          status: 'expired'
        });
        expired++;
      }
    }

    return expired;
  }

  async cleanupExpiredMessages() {
    const { json } = await this.request('/nosql/documents?collection_name=admp_messages&limit=1000');
    const messages = this.extractDocuments(json);

    let deleted = 0;

    for (const message of messages) {
      if (message.status === 'expired' || message.status === 'acked') {
        const age = Date.now() - message.updated_at;
        if (age > 3600000) {
          const removed = await this.deleteMessage(message.id);
          if (removed) {
            deleted++;
          }
        }
      }
    }

    return deleted;
  }

  // TODO: The limit=1000 cap applies to all message list operations (purge, expire,
  // cleanup). Messages beyond the 1000th won't be processed in a single sweep.
  // For high-volume deployments, implement pagination or storage-side filtering.
  async purgeExpiredEphemeralMessages() {
    const now = Date.now();
    const { json } = await this.request('/nosql/documents?collection_name=admp_messages&limit=1000');
    const messages = this.extractDocuments(json);

    let purged = 0;

    for (const message of messages) {
      if (message.expires_at && message.expires_at < now && message.status !== 'purged') {
        const purgedEnvelope = { ...message.envelope };
        delete purgedEnvelope.body;

        await this.updateMessage(message.id, {
          status: 'purged',
          envelope: purgedEnvelope,
          purged_at: now,
          purge_reason: 'ttl_expired'
        });
        purged++;
      }
    }

    return purged;
  }

  async getStats() {
    const { json: agentsJson } = await this.request('/nosql/documents?collection_name=admp_agents&limit=1000');
    const { json: messagesJson } = await this.request('/nosql/documents?collection_name=admp_messages&limit=1000');
    const { json: groupsJson } = await this.request('/nosql/documents?collection_name=admp_groups&limit=1000');

    const agents = this.extractDocuments(agentsJson);
    const messages = this.extractDocuments(messagesJson);
    const groups = this.extractDocuments(groupsJson);

    return {
      agents: {
        total: agents.length,
        online: agents.filter(a => a.heartbeat?.status === 'online').length,
        offline: agents.filter(a => a.heartbeat?.status === 'offline').length
      },
      messages: {
        total: messages.length,
        queued: messages.filter(m => m.status === 'queued').length,
        leased: messages.filter(m => m.status === 'leased').length,
        acked: messages.filter(m => m.status === 'acked').length,
        failed: messages.filter(m => m.status === 'failed').length,
        expired: messages.filter(m => m.status === 'expired').length,
        purged: messages.filter(m => m.status === 'purged').length
      },
      groups: {
        total: groups.length
      }
    };
  }

  // ============ GROUPS ============

  async createGroup(group) {
    const now = Date.now();
    const stored = {
      ...group,
      created_at: now,
      updated_at: now
    };

    await this.request('/nosql/documents', {
      method: 'POST',
      body: {
        collection_name: 'admp_groups',
        document_key: stored.id,
        data: stored
      }
    });

    return stored;
  }

  async getGroup(groupId) {
    const { status, json } = await this.request(
      `/nosql/documents/key/${encodeURIComponent(groupId)}?collection_name=admp_groups`,
      { allow404: true }
    );

    if (status === 404) {
      return null;
    }

    const groupDoc = json?.data;
    const group = this.extractDocument(groupDoc);
    return group || null;
  }

  async updateGroup(groupId, updates) {
    const now = Date.now();
    const patch = {
      ...updates,
      updated_at: now
    };

    await this.request(`/nosql/documents/admp_groups/${encodeURIComponent(groupId)}`, {
      method: 'PUT',
      body: {
        data: patch
      }
    });

    return this.getGroup(groupId);
  }

  async deleteGroup(groupId) {
    const { status } = await this.request(
      `/nosql/documents/admp_groups/${encodeURIComponent(groupId)}`,
      { method: 'DELETE', allow404: true }
    );

    return status === 200 || status === 204;
  }

  async listGroups(filter = {}) {
    const { json } = await this.request('/nosql/documents?collection_name=admp_groups&limit=1000');
    let groups = this.extractDocuments(json);

    if (filter.member) {
      groups = groups.filter(g => g.members?.some(m => m.agent_id === filter.member));
    }

    return groups;
  }

  // ============ GROUP MEMBERS ============

  async addGroupMember(groupId, member) {
    const newMember = {
      ...member,
      joined_at: Date.now()
    };
    const updated = await this.transitionDocument('admp_groups', groupId, group => {
      const members = group.members || [];
      if (members.some(existing => existing.agent_id === member.agent_id)) {
        throw new Error(`Agent ${member.agent_id} is already a member`);
      }
      return { ...group, members: [...members, newMember], updated_at: Date.now() };
    }, 10);
    if (!updated) {
      if (await this.getGroup(groupId)) {
        throw new Error(`Concurrent update conflicted repeatedly for group ${groupId}`);
      }
      throw new Error(`Group ${groupId} not found`);
    }
    return updated;
  }

  async removeGroupMember(groupId, agentId) {
    const updated = await this.transitionDocument('admp_groups', groupId, group => ({
      ...group,
      members: (group.members || []).filter(member => member.agent_id !== agentId),
      updated_at: Date.now()
    }));
    if (!updated) throw new Error(`Group ${groupId} not found`);
    return updated;
  }

  async getGroupMembers(groupId) {
    const group = await this.getGroup(groupId);
    if (!group) {
      throw new Error(`Group ${groupId} not found`);
    }

    return group.members || [];
  }

  async isGroupMember(groupId, agentId) {
    const group = await this.getGroup(groupId);
    if (!group) {
      return false;
    }

    return (group.members || []).some(m => m.agent_id === agentId);
  }

  // ============ GROUP MESSAGES ============

  async getGroupMessages(groupId, options = {}) {
    const { json } = await this.request('/nosql/documents?collection_name=admp_messages&limit=1000');
    // group_id is stored in the envelope, not at top level
    let messages = this.extractDocuments(json).filter(m =>
      m.group_id === groupId || m.envelope?.group_id === groupId
    );

    // Deduplicate by group_message_id (each group post is fanned out to multiple recipients)
    const seen = new Set();
    messages = messages.filter(m => {
      const groupMsgId = m.envelope?.group_message_id || m.group_message_id || m.id;
      if (seen.has(groupMsgId)) {
        return false;
      }
      seen.add(groupMsgId);
      return true;
    });

    // Sort by timestamp descending (newest first)
    messages.sort((a, b) => b.created_at - a.created_at);

    // Apply limit
    if (options.limit) {
      messages = messages.slice(0, options.limit);
    }

    // Return envelope data for history view
    return messages.map(m => ({
      id: m.envelope?.group_message_id || m.group_message_id || m.id,
      from: m.from_agent_id,
      subject: m.envelope?.subject,
      body: m.envelope?.body,
      timestamp: m.envelope?.timestamp || m.created_at,
      group_id: m.envelope?.group_id || m.group_id
    }));
  }

  // ============ DOMAINS ============

  async setDomainConfig(agentId, config) {
    const now = Date.now();
    const existing = await this.getDomainConfig(agentId);
    const docKey = this.domainConfigKey(agentId);

    const stored = {
      ...config,
      agent_id: agentId,
      created_at: existing?.created_at || now,
      updated_at: now
    };

    try {
      await this.request(`/nosql/documents/admp_domains/${encodeURIComponent(docKey)}`, {
        method: 'PUT',
        body: { data: stored }
      });
    } catch (error) {
      if (error.status !== 404) throw error;
      await this.request('/nosql/documents', {
        method: 'POST',
        body: {
          collection_name: 'admp_domains',
          document_key: docKey,
          data: stored
        }
      });
    }

    return stored;
  }

  async getDomainConfig(agentId) {
    const { status, json } = await this.request(
      `/nosql/documents/key/${encodeURIComponent(this.domainConfigKey(agentId))}?collection_name=admp_domains`,
      { allow404: true }
    );

    if (status !== 404) {
      const doc = this.extractDocument(json?.data);
      if (doc?.agent_id === agentId && typeof doc?.domain === 'string') {
        return doc;
      }
    }

    // Backward-compat: legacy records keyed by raw agentId.
    const legacy = await this.request(
      `/nosql/documents/key/${encodeURIComponent(agentId)}?collection_name=admp_domains`,
      { allow404: true }
    );
    if (legacy.status === 404) return null;

    const legacyDoc = this.extractDocument(legacy.json?.data);
    if (legacyDoc?.agent_id === agentId && typeof legacyDoc?.domain === 'string') {
      return legacyDoc;
    }

    return null;
  }

  async deleteDomainConfig(agentId) {
    const primary = await this.request(
      `/nosql/documents/admp_domains/${encodeURIComponent(this.domainConfigKey(agentId))}`,
      { method: 'DELETE', allow404: true }
    );
    const legacy = await this.request(
      `/nosql/documents/admp_domains/${encodeURIComponent(agentId)}`,
      { method: 'DELETE', allow404: true }
    );
    return (
      primary.status === 200 || primary.status === 204 ||
      legacy.status === 200 || legacy.status === 204
    );
  }

  // ============ ISSUED API KEYS ============

  async createIssuedKey(key) {
    const stored = { ...key, created_at: key.created_at || Date.now() };
    await this.request('/nosql/documents', {
      method: 'POST',
      body: {
        collection_name: 'admp_api_keys',
        document_key: stored.key_id,
        data: stored
      }
    });
    // Write a hash-indexed pointer document for O(1) getIssuedKeyByHash lookups.
    // The pointer only stores the key_id; revocation/expiry is checked on the primary record.
    await this.request('/nosql/documents', {
      method: 'POST',
      body: {
        collection_name: 'admp_api_key_hashes',
        document_key: stored.key_hash,
        data: { key_id: stored.key_id }
      }
    });
    return stored;
  }

  async getIssuedKey(keyId) {
    const { status, json } = await this.request(
      `/nosql/documents/key/${encodeURIComponent(keyId)}?collection_name=admp_api_keys`,
      { allow404: true }
    );
    if (status === 404) return null;
    return this.extractDocument(json?.data) || null;
  }

  async getIssuedKeyByHash(keyHash) {
    // O(1) lookup via hash-index collection (written in createIssuedKey).
    // Falls back to full scan if the index doesn't exist (e.g. keys created before this change).
    const { status: idxStatus, json: idxJson } = await this.request(
      `/nosql/documents/key/${encodeURIComponent(keyHash)}?collection_name=admp_api_key_hashes`,
      { allow404: true }
    );
    if (idxStatus !== 404) {
      const pointer = this.extractDocument(idxJson?.data);
      if (pointer?.key_id) {
        return this.getIssuedKey(pointer.key_id);
      }
    }
    // Fallback: linear scan (catches pre-index keys; remove once all keys are re-issued)
    // If this warning fires, re-issue API keys so the hash index gets populated.
    console.warn('[mech] admp_api_key_hashes index miss — falling back to linear scan. Re-issue API keys to rebuild the index.');
    const keys = await this.listDocuments('admp_api_keys');
    return keys.find(k => k.key_hash === keyHash) || null;
  }

  async listIssuedKeys() {
    return this.listDocuments('admp_api_keys');
  }

  async revokeIssuedKey(keyId) {
    const key = await this.getIssuedKey(keyId);
    if (!key) return false;
    // Mech API uses different URL forms per operation:
    //   GET  → /nosql/documents/key/:key?collection_name=...  (query-param format)
    //   PUT  → /nosql/documents/:collection/:key              (path-segment format)
    // this.request() throws on non-2xx, so reaching `return true` implies success.
    await this.request(`/nosql/documents/admp_api_keys/${encodeURIComponent(keyId)}`, {
      method: 'PUT',
      body: { data: { ...key, revoked: true, revoked_at: Date.now() } }
    });
    return true;
  }

  async updateIssuedKey(keyId, updates) {
    const key = await this.getIssuedKey(keyId);
    if (!key) return null;
    const updated = { ...key, ...updates };
    // See revokeIssuedKey for note on Mech URL format difference between GET and PUT.
    await this.request(`/nosql/documents/admp_api_keys/${encodeURIComponent(keyId)}`, {
      method: 'PUT',
      body: { data: updated }
    });
    return updated;
  }

  /** Atomically burn a single-use token only if it has not already been used. */
  async burnSingleUseKey(keyId) {
    const burned = await this.transitionDocument('admp_api_keys', keyId, current => {
      if (current.used_at) return null;
      return { ...current, used_at: Date.now(), updated_at: Date.now() };
    });
    return Boolean(burned);
  }

  // ============ OUTBOX ============

  async createOutboxMessage(message) {
    const now = Date.now();
    const stored = {
      ...message,
      created_at: now,
      updated_at: now
    };

    await this.request('/nosql/documents', {
      method: 'POST',
      body: {
        collection_name: 'admp_outbox',
        document_key: stored.id,
        data: stored
      }
    });

    return stored;
  }

  async getOutboxMessage(messageId) {
    const { status, json } = await this.request(
      `/nosql/documents/key/${encodeURIComponent(messageId)}?collection_name=admp_outbox`,
      { allow404: true }
    );

    if (status === 404) return null;

    const doc = json?.data;
    return this.extractDocument(doc) || null;
  }

  async updateOutboxMessage(messageId, updates) {
    // Fetch-then-merge to avoid losing fields on PUT (Mech replaces the document)
    const existing = await this.getOutboxMessage(messageId);
    if (!existing) return null;

    const merged = {
      ...existing,
      ...updates,
      updated_at: Date.now()
    };

    await this.request(`/nosql/documents/admp_outbox/${encodeURIComponent(messageId)}`, {
      method: 'PUT',
      body: { data: merged }
    });

    return merged;
  }

  async findOutboxMessageByProviderId(providerId) {
    const { json } = await this.request('/nosql/documents?collection_name=admp_outbox&limit=1000');
    const messages = this.extractDocuments(json);

    for (const msg of messages) {
      if (msg.provider_message_id === providerId) {
        return msg;
      }
    }

    return null;
  }

  async getOutboxMessages(agentId, options = {}) {
    const { json } = await this.request('/nosql/documents?collection_name=admp_outbox&limit=1000');
    let messages = this.extractDocuments(json).filter(m => m.agent_id === agentId);

    if (options.status) {
      messages = messages.filter(m => m.status === options.status);
    }

    messages.sort((a, b) => b.created_at - a.created_at);

    if (options.limit) {
      messages = messages.slice(0, options.limit);
    }

    return messages;
  }

  // ============ ROUND TABLES ============

  async createRoundTable(rt) {
    await this.request('/nosql/documents', {
      method: 'POST',
      body: {
        collection_name: 'admp_round_tables',
        document_key: rt.id,
        data: rt
      }
    });
    return rt;
  }

  async getRoundTable(id) {
    const { status, json } = await this.request(
      `/nosql/documents/key/${encodeURIComponent(id)}?collection_name=admp_round_tables`,
      { allow404: true }
    );
    if (status === 404) return null;
    return this.extractDocument(json?.data) || null;
  }

  async updateRoundTable(id, updates) {
    const existing = await this.getRoundTable(id);
    if (!existing) return null;
    const updated = { ...existing, ...updates, updated_at: new Date().toISOString() };
    await this.request(`/nosql/documents/admp_round_tables/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: { data: updated }
    });
    return updated;
  }

  async listRoundTables(filter = {}) {
    const { json } = await this.request('/nosql/documents?collection_name=admp_round_tables&limit=1000');
    let tables = this.extractDocuments(json);
    if (filter.status) {
      tables = tables.filter(rt => rt.status === filter.status);
    }
    if (filter.participant) {
      tables = tables.filter(rt =>
        rt.facilitator === filter.participant ||
        (rt.participants || []).includes(filter.participant)
      );
    }
    return tables;
  }

  async purgeStaleRoundTables(olderThanMs) {
    const { json } = await this.request('/nosql/documents?collection_name=admp_round_tables&limit=1000');
    const tables = this.extractDocuments(json);
    const cutoff = Date.now() - olderThanMs;
    let purged = 0;
    for (const rt of tables) {
      if (rt.status === 'resolved' || rt.status === 'expired') {
        const closedAt = rt.resolved_at || rt.expires_at;
        if (closedAt && new Date(closedAt).getTime() < cutoff) {
          try {
            await this.request(`/nosql/documents/${rt.id}?collection_name=admp_round_tables`, { method: 'DELETE' });
            purged++;
          } catch (_) {}
        }
      }
    }
    return purged;
  }
}

export function createMechStorage() {
  return new MechStorage({
    baseUrl: process.env.MECH_BASE_URL || process.env.MECH_STORAGE_BASE_URL,
    appId: process.env.MECH_APP_ID || process.env.MECH_STORAGE_APP_ID,
    apiKey: process.env.MECH_API_KEY || process.env.MECH_STORAGE_API_KEY
  });
}
