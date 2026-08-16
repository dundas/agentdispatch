# PRD: Supported Mech Storage SDK and CAS Migration

**Status:** Draft — reviewed, awaiting implementation authorization  
**Owner:** AgentDispatch  
**Priority:** Critical  
**Created:** 2026-08-16  
**Related ledger item:** `task-2026-08-16-001`

## 1. Problem and outcome

AgentDispatch's `MechStorage` adapter uses legacy raw NoSQL routes for document get,
put, and delete. The currently installed Mech Storage SDK (`@mech/storage-sdk@0.3.2`)
exposes app-scoped NoSQL operations and a revisioned compare-and-swap (CAS) interface
instead. The adapter also applies partial patches through document replacement routes;
this can erase fields. Inbox lease, acknowledgement, and requeue transitions are
read-then-write operations, so concurrent placements can claim the same message.

The outcome is a supported, SDK-backed storage adapter that preserves complete records,
uses conditional state transitions for message delivery, handles paged datasets, and is
proven by a real Mech Storage integration canary before production release.

## 2. Goals

1. Eliminate AgentDispatch runtime dependencies on unsupported raw single-document
   NoSQL endpoints.
2. Use `@mech/storage-sdk` and an explicit application scope for all supported Mech
   Storage persistence operations.
3. Make inbox claim, lease renewal, acknowledgement, nack/requeue, and issued-key burn
   conflict-safe under concurrent workers.
4. Prevent partial updates from deleting unrelated persisted fields.
5. Paginate all collection scans so correctness does not depend on the first 1,000 rows.
6. Establish repeatable integration validation against a non-production Mech Storage app,
   followed by a production canary with no secrets in the repository.
7. Fence every delivery lease with an opaque per-claim capability, so stale placements
   cannot mutate a newer lease held by the same agent identity.

## 3. Non-goals

- Changing ADMP's signed-message envelope, SeedID contract, or authentication policy.
- Fixing the separate `brain-msg` false-green hub polling behavior.
- Combining the CLI `nack --extend` payload mismatch into this migration. That is a
  small, separately releasable CLI fix (`extend_sec`, not `extend`).
- Rotating or storing production credentials in code, git, task artifacts, or logs.
- Inventing a physical-delete call where the supported SDK/API does not provide one.

## 4. Users and stories

### Delivery worker

As a delivery worker, I can claim exactly one queued message using an atomic lease, so a
second placement does not receive the same message simultaneously.

### API caller

As an ADMP client, I can ack, nack, or extend a message lease without erasing message
fields such as payload, sender, recipient, timestamps, or signature metadata.

### Operator

As an operator, I can configure Mech Storage using externally supplied endpoint,
application ID, and API key values, and validate the live path using an observable
canary without exposing secrets.

### Maintainer

As a maintainer, I can run tests without an ambient production `.env` causing credential
failures or destructive writes.

## 5. Functional requirements

### FR-1: SDK boundary

- Add and pin a compatible `@mech/storage-sdk` dependency in AgentDispatch.
- Construct the SDK from explicit, validated configuration (`baseUrl`, API key, and
  application ID). Do not hard-code endpoint, app ID, or credentials.
- Replace generic raw HTTP document access in `src/storage/mech.js` with supported SDK
  calls. A narrowly documented compatibility wrapper is permitted only if it calls a
  supported SDK method and has contract coverage.
- Fail closed with actionable diagnostics when required Mech configuration is absent or
  authentication is rejected; never substitute a memory backend in production.

### FR-2: Record preservation

- Every mutation must read the current document/version, merge the permitted patch with
  the complete record, and conditionally persist the full next record.
- Reject stale writes as conflicts; do not overwrite a newer revision.
- Define a bounded retry policy for retry-safe conflicts. Retries must reload state and
  re-evaluate the transition, rather than replaying stale data.
- Preserve public storage interface return shapes unless a deliberately versioned
  interface change is approved.

### FR-3: Atomic inbox state machine

- Add storage-level conditional primitives sufficient to implement these transitions:
  `queued -> leased`, `leased -> delivered`, `leased -> queued`, and lease expiry
  recovery.
- A claim must verify eligibility (recipient/group, status, visibility, and lease
  expiry) in the same CAS retry loop that writes the lease.
- Ack and nack must verify the lease owner/token and expected state before transition.
- Generate a cryptographically strong opaque `lease_id` or token on every successful
  claim; persist it with the lease, return it only to the claimant, require it for ack,
  nack/requeue, and extension, and clear it on terminal/requeued state.
- Define a versioned adoption path: ship pull-token support and updated CLI/SDK clients,
  measure adoption, then enforce token-required mutation. During transition, document
  the exact safety limitation of tokenless clients.
- Lease expiry recovery must not requeue a valid renewed lease.
- Concurrent claim tests must demonstrate that exactly one claimant succeeds for a
  message. The loser receives a conflict/no-message result, not the message payload.

### FR-4: Collections and pagination

- Replace fixed `limit=1000` scans with an SDK-supported page iterator or cursor loop.
- Apply collection filters as early as the SDK permits and bound resource use with an
  explicit maximum/page budget where an unbounded scan is inappropriate.
- Add regression coverage for records beyond the first page for inbox lookup, cleanup,
  key lookup, tenant/group listing, and any other collection query used by the adapter.

### FR-5: Delete and retention contract

- Before implementation, confirm whether the current Mech Storage service offers a
  supported SDK/API delete primitive.
- If it does, add the method to the SDK integration and test authorization and
  idempotency.
- If it does not, choose and document one approved alternative before code begins:
  (a) tombstone records with a retention job, (b) make logical deletion a supported
  service API enhancement, or (c) explicitly change the ADMP data-retention contract.
- Existing raw delete routes must not remain as a hidden fallback.

### FR-6: Test isolation and validation

- Unit tests use deterministic in-memory or mocked transport configuration and do not
  load live storage credentials by default.
- Add SDK contract tests using a transport stub that asserts app scoping, request shape,
  revision propagation, pagination, conflicts, and auth error handling.
- Add an opt-in integration suite requiring explicitly supplied non-production Mech
  Storage credentials. It creates an isolated app/namespace or unique test prefix and
  cleans it according to the approved retention design.
- Add a post-deploy canary: register two disposable agents, send one signed message,
  claim it concurrently, verify one lease winner, ack it, and verify final delivery.
  The canary must redact credentials and message payloads in output.

## 6. Technical design boundaries

The migration targets the SDK's app-scoped NoSQL and CAS APIs. It must not assume that
legacy endpoints are retained merely because existing code calls them. The adapter may
introduce internal helpers such as `getWithRevision`, `casCreate`, `casReplace`,
`listAllPages`, and message-specific conditional transition helpers.

The existing generic `updateMessage` interface is insufficient as the only protection
for a delivery claim because eligibility is decided before the write. The storage
boundary therefore needs an explicit atomic claim/transition operation, or an equivalent
adapter-owned CAS loop that owns both eligibility evaluation and persistence.

The adapter currently exists as a gitignored local overlay and is absent from
`origin/main`. Before implementation, the owner must choose either to version and
package the reviewed adapter in AgentDispatch or to make the overlay repository the
explicit implementation/release target with a versioned parity contract. A local ignored
file is not a release artifact.

No data migration is assumed. Before rollout, inspect a representative non-production
dataset for document IDs, collection names, `_rev` semantics, and fields used by the
adapter. Production data requires a read-only compatibility assessment and backup/export
approval before any write-path rollout.

## 7. Delivery plan and gates

### Phase A — design and dependency verification

1. Confirm the SDK/API delete capability and `_rev` conflict response contract with the
   Mech Storage owner or authoritative SDK tests.
2. Approve the adapter ownership and packaging model.
3. Map every current adapter method to a supported SDK method or a planned logical
   retention behavior.
4. Specify atomic storage interface additions, opaque lease-token schema, ADMP/CLI
   compatibility rollout, and error mapping.
5. Collect sanitized non-production legacy-record fixtures and prove SDK read, first
   CAS write, paginated list, and rollback-read compatibility for every collection.
6. Define authoritative-time or bounded clock-skew behavior for lease expiry, and
   compensation/repair for multi-document issued-key indexing.

**Gate A:** human review of retention choice and interface design; no implementation
until this is accepted.

### Phase B — implementation in a dedicated feature worktree

1. Add the SDK dependency and configuration validation.
2. Rewrite read/list/create/update paths with complete-document CAS semantics.
3. Implement paged collection iterators and atomic message transition primitives.
4. Add unit, contract, concurrency, and opt-in integration coverage.

**Gate B:** relevant Bun tests pass; no unsupported raw route remains; adversarial review
has no unaddressed critical finding.

### Phase C — staging and production readiness

1. Configure non-production credentials outside git and run the integration suite.
2. Repair/rotate the separately managed production Mech Storage credential only through
   approved secret management; confirm read/write health.
3. Run the signed-message concurrency canary in staging, then production.

**Gate C:** explicit human authorization for production configuration/auth changes,
successful canary evidence, and pre-push/PR review gates complete.

### Phase D — release and observation

1. Deploy with a documented rollback path.
2. Monitor storage authentication errors, CAS conflicts, duplicate claims, lease age,
   and canary results.
3. Roll back if delivery duplication, field loss, authorization failures, or conflict
   rates exceed agreed thresholds.

## 8. Acceptance criteria

- `src/storage/mech.js` makes no raw calls to legacy single-document NoSQL routes.
- All supported mutations retain unrelated record fields and honor current revisions.
- A concurrency test with at least two simultaneous claim attempts yields one winner and
  one non-delivery result, repeatedly.
- Ack, nack, extension, and expired-lease recovery reject stale lease state.
- A stale lease token cannot ack, nack, extend, or requeue a later lease, including when
  both placements use the same agent identity.
- The adapter ownership/packaging model is committed and deployable; no ignored local
  source is required at runtime.
- Adapter collection operations required for correctness traverse more than one page.
- The normal unit suite passes without valid live storage credentials.
- The opt-in non-production SDK integration suite passes with externally supplied
  credentials.
- The post-deploy canary completes registration, signed send, single claim, ack, and
  final inbox verification without leaked secrets.
- The retention/delete decision is implemented and documented; no unsupported fallback
  remains.

## 9. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| SDK lacks deletion | Make retention design a blocking Gate A decision; coordinate an SDK/service enhancement if required. |
| CAS migration changes storage shape | Use a representative non-production compatibility assessment and protected rollout. |
| Current credential is invalid | Treat credential repair as a separately authorized operational change; never embed a replacement. |
| CAS conflicts increase under load | Instrument conflicts, use bounded re-read/re-evaluate retries, and test contention explicitly. |
| Broad adapter rewrite regresses uncommon paths | Method-by-method mapping, contract tests, pagination tests, and canary coverage. |
| Stale placement mutates a renewed lease | Per-claim opaque lease token, CAS predicates, staged client adoption, and stale-token tests. |
| Mixed raw/CAS writers during rollout | Writer freeze/drain and legacy-record compatibility/rollback preflight. |

## 10. Metrics

- Zero legacy raw single-document storage calls in runtime source.
- Zero duplicate successful claims in concurrency tests and canaries.
- Zero partial-update field-loss regressions in contract tests.
- 100% of required adapter query paths covered by pagination tests.
- Successful signed-message lifecycle canary before and after production deployment.

## 11. Open decisions

1. What is the authoritative supported delete/retention API for the current Mech Storage
   version?
2. Does the service guarantee CAS atomicity at the document scope under concurrent
   requests, and what exact error shape indicates a conflict?
3. What non-production Mech app/namespace and secret-management path are approved for
   integration testing?
4. What retention period applies to tombstoned ADMP messages, agents, and issued keys if
   physical delete is unavailable?
5. Which repository owns the deployable Mech adapter, and how is its version included in
   the production artifact?
6. What API-version/adoption policy will make lease tokens mandatory without concealing
   stale-worker risk in legacy clients?

## 12. Adversarial review

**Proposal challenged:** replace the raw adapter with SDK/CAS and use it to make ADMP
delivery safe under concurrency.

**Strongest objections:**

- A full rewrite without a delete decision can strand data or quietly preserve an
  unsupported fallback.
- CAS alone is not enough if claim eligibility is evaluated outside the conditional
  transition.
- CAS alone is also not a client fence: a per-claim token is required to stop an old
  placement of the same agent from mutating a newly claimed lease.
- A green memory-backend suite does not prove real SDK authentication, app scope, or
  revision behavior.
- Repairing invalid production credentials alongside code changes would make root cause
  and rollback ambiguous.

**Verdict:** proceed with planning only. Implementation is **paused at Gate A** until the
delete/retention contract, SDK CAS error semantics, adapter ownership, lease-token
rollout, and non-production integration environment are confirmed. This is a safety
gate, not a cancellation of the migration.
