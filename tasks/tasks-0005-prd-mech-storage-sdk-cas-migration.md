# Implementation Tasks: Mech Storage SDK and CAS Migration

**PRD:** `tasks/0005-prd-mech-storage-sdk-cas-migration.md`  
**Status:** Ready for implementation, subject to Task 1.0 decision gate  
**Planning branch:** `docs/mech-storage-sdk-cas-migration`

## Relevant Files

- `package.json` — add the pinned Mech Storage SDK and opt-in test commands.
- `bun.lock` — lock the SDK dependency.
- `src/storage/index.js` — backend selection and configuration boundary.
- `src/storage/mech.js` — current ignored local adapter; must be reviewed and added to
  the feature branch before it can be released.
- `src/storage/memory.js` — reference storage contract and test double.
- `src/services/inbox.service.js` — pull, ack, nack, lease expiry, and purge state
  transitions that require conditional operations.
- `src/routes/inbox.js` — request validation and mapping of conflict/no-message results.
- `src/server.test.js` — existing end-to-end behavior coverage; run with the memory
  backend only unless an integration test explicitly opts in.
- `tests/storage/mech.contract.test.js` (new) — mocked SDK/transport coverage for scope,
  revisions, pagination, error mapping, and full-record updates.
- `tests/storage/mech.concurrency.test.js` (new) — competing claim, lease renewal,
  ack/nack, and expired-lease race coverage.
- `tests/storage/mech.integration.test.js` (new) — opt-in non-production SDK suite;
  requires external credentials and an isolated namespace.
- `scripts/canary-mech-storage.js` (new) — redacted staging/production signed-message
  lifecycle canary.
- `.env.example` — document variable names only; never real values.
- `README.md` and `RUNBOOK.md` — supported storage configuration, test commands,
  observability, canary, rollback, and retention behavior.
- `memory/daily/2026-08-16.md` — record completion and durable operational findings.

## Task Ordering and Dependencies

`1.0` blocks all code changes because delete/retention, lease fencing, adapter ownership,
and CAS error semantics define the storage interface. `2.0` blocks implementation because the adapter currently exists
only as an ignored local file and must be deliberately reviewed into the feature branch.
`3.0` establishes the SDK adapter primitives used by `4.0` inbox transitions and `5.0`
retention. `6.0` validates those layers, then `7.0` performs the separately authorized
non-production/production rollout.

## Tasks

- [ ] 1.0 Confirm the supported Mech Storage contract and approve retention
  - [ ] 1.1 Run the SDK's authoritative contract tests or obtain authoritative Mech
    Storage documentation for app-scoped CAS get/create/replace, `_rev` propagation,
    conflict response shape, pagination cursor shape, and retry safety.
  - [ ] 1.2 Confirm whether a supported delete operation exists in the deployed Mech
    Storage version. Do not infer support from legacy raw routes.
  - [ ] 1.3 If delete is unavailable, obtain explicit owner approval for tombstones plus
    retention, or create a Mech Storage enhancement work order; define per-collection
    retention periods and cleanup authorization.
  - [ ] 1.4 Provision or identify a non-production app/namespace and secret-management
    path. Record variable names and access procedure only; never record credentials.
  - [ ] 1.5 Write the signed decision and SDK behavior evidence in the PRD/runbook.
  - [ ] 1.6 Decide and document the deployable adapter owner: version/package it in
    AgentDispatch, or name the overlay repository and its parity/release contract.
  - [ ] 1.7 Define the opaque per-claim `lease_id`/token record schema, generation,
    storage, clearing, CAS predicates, error response, and client-facing API fields.
  - [ ] 1.8 Approve a staged API/CLI rollout for mandatory lease tokens. Define legacy
    tokenless behavior, adoption metrics, enforcement date, and compatibility tests.
  - [ ] 1.9 Collect sanitized non-production legacy-record fixtures for every collection;
    prove SDK read, first CAS mutation, pagination, and rollback-read compatibility.
  - [ ] 1.10 Decide storage/server time or a bounded clock-skew policy for expiry, and
    specify issued-key primary/index compensation, repair, and idempotency semantics.
  - [ ] 1.11 Human approval gate: accept retention, adapter ownership, lease-token
    rollout, CAS, legacy-data, and time/index decisions before
    proceeding to Task 2.0.

- [ ] 2.0 Establish a clean, reviewable Mech adapter baseline
  - [ ] 2.1 Create `feat/mech-storage-sdk-cas` in the approved adapter-owner repository
    from current `origin/main` (or the approved overlay baseline) in a separate
    worktree; do not work in the shared dirty checkout.
  - [ ] 2.2 Compare the ignored local `src/storage/mech.js` with `src/storage/memory.js`
    and enumerate every required storage-interface method and collection.
  - [ ] 2.3 Add the intended adapter source to the feature branch deliberately, without
    copying embedded credentials, temporary canaries, or unsupported raw endpoint code.
  - [ ] 2.4 Add a storage-interface parity test or method inventory so future backends
    cannot silently omit an ADMP operation.
  - [ ] 2.5 Verify `STORAGE_BACKEND=memory` remains the deterministic default for unit
    tests and that `STORAGE_BACKEND=mech` fails closed on missing configuration.

- [ ] 3.0 Replace legacy document access with SDK/CAS primitives
  - [ ] 3.1 Add a pinned, compatibility-tested `@mech/storage-sdk` dependency and
    update `bun.lock`.
  - [ ] 3.2 Construct the SDK from configurable base URL, application ID, and API key;
    validate all required values and preserve safe error messages.
  - [ ] 3.3 Remove the adapter's generic raw `fetch` request helper and legacy
    single-document get/put/delete route usage.
  - [ ] 3.4 Implement app-scoped create, read-with-revision, CAS create/replace, and
    normalized error mapping helpers using supported SDK calls.
  - [ ] 3.5 Make every update read the current record, merge permitted fields, and CAS
    write the full next record. Use a bounded re-read/re-evaluate retry only for
    explicitly retry-safe conflicts.
  - [ ] 3.6 Implement a cursor/page iterator and replace fixed first-page collection
    scans for agents, tenants, messages/inbox, groups, issued keys, outbox, and round
    tables.
  - [ ] 3.7 Add contract tests for SDK headers/app scope, document shape, `_rev`, 404,
    authentication failure, conflicts, complete-record preservation, and multi-page
    iteration.

- [ ] 4.0 Make message delivery and key consumption conditional
  - [ ] 4.1 Add explicit storage operations for conditional message claim, conditional
    ack, conditional nack/requeue, conditional lease extension, and lease-expiry
    recovery. Do not expose a generic stale patch as the sole concurrency defense.
  - [ ] 4.2 Generate a fresh opaque lease token during claim; return it in pull, require
    it for ack/nack/extension, and make token/state/revision part of every CAS predicate.
  - [ ] 4.3 Version the inbox API and CLI/SDK client contract for token rollout. Test the
    documented legacy mode, token-capable mode, adoption telemetry, and enforcement mode.
  - [ ] 4.4 Move recipient/status/TTL/lease eligibility evaluation inside the CAS retry
    loop used by claim and transition operations.
  - [ ] 4.5 Update `InboxService.pull` to use atomic claim semantics for normal and
    auto-ack paths while preserving FIFO intent, `retain_until_acked`, and ephemeral
    behavior.
  - [ ] 4.6 Update ack, nack, purge, and expiry flows to reject stale state, wrong
    recipient, and expired/renewed lease transitions consistently.
  - [ ] 4.7 Make single-use issued-key consumption conflict-safe so concurrent redemption
    cannot succeed twice.
  - [ ] 4.8 Map storage conflict/no-message outcomes in routes to stable, documented ADMP
    API responses without leaking internal revision values.
  - [ ] 4.9 Add concurrency tests for two pullers, old-token-after-reclaim,
    renew-versus-expiry under clock skew, ack-versus-nack,
    auto-ack races, and two single-use-key consumers. Repeat contested tests enough to
    detect timing-sensitive duplicate claims.

- [ ] 5.0 Implement approved retention and removal behavior
  - [ ] 5.1 Implement the approved SDK delete operation, or add explicit tombstone state
    and retention metadata for every collection that currently deletes records.
  - [ ] 5.2 Update cleanup, expired-message, ephemeral-purge, domain-config, agent,
    tenant, group, and key paths to use the approved behavior; remove all raw delete
    fallbacks.
  - [ ] 5.3 Ensure list/read operations consistently exclude tombstones where the public
    ADMP contract requires absence.
  - [ ] 5.4 Add idempotency, authorization, retention-expiry, and pagination tests for
    the chosen behavior.
  - [ ] 5.5 Document retention period, cleanup trigger, backup/export prerequisite, and
    restoration implications in the runbook.

- [ ] 6.0 Add isolated validation and operational documentation
  - [ ] 6.1 Ensure normal tests never load ambient live Mech credentials; use explicit
    memory/mock configuration and fail if integration credentials are absent.
  - [ ] 6.2 Implement the opt-in non-production integration suite using an isolated app
    or unique namespace, externally injected credentials, and approved cleanup.
  - [ ] 6.3 Implement a redacted canary that registers disposable agents, sends a signed
    message, runs concurrent pull, verifies one winner, acks, and checks final state.
  - [ ] 6.4 Standardize a validated canonical storage configuration schema, with tested
    legacy aliases only where deliberately retained; update `.env.example`, scripts,
    diagnostics, and docs together.
  - [ ] 6.5 Add configuration guidance to `.env.example`; document integration test,
    canary, metrics, alerts, rollback, and retention in `README.md`/`RUNBOOK.md`.
  - [ ] 6.6 Run the relevant Bun test suite, SDK contract suite, concurrency suite, and
    opt-in integration suite. Record commands and sanitized outcomes.

- [ ] 7.0 Review, release, and verify
  - [ ] 7.0a Ship the independently tracked CLI `nack --extend` compatibility correction
    (`extend_sec`) with a request-shape regression test and published-artifact validation
    before relying on extension canary coverage.
  - [ ] 7.0b Before cutover, inventory representative production records read-only, block
    mixed raw/CAS writers with a rollout flag or write freeze, drain/expire active leases,
    and prove rollback can read records containing lease-token fields.
  - [ ] 7.1 Run adversarial review on the implemented change, specifically challenging
    CAS atomicity, field-loss protection, retry behavior, data retention, and test
    isolation.
  - [ ] 7.2 Run the repository pre-push review (including secret scanning) and address
    all blocking findings.
  - [ ] 7.3 Open a PR with the PRD, task list, retention decision, migration/rollback
    plan, and exact validation evidence. Request human review for configuration/auth
    changes.
  - [ ] 7.4 After each push, obtain code review and run the PR review loop; do not merge
    on CI-only evidence.
  - [ ] 7.5 Deploy to the approved non-production environment, run the canary, and
    inspect authentication errors, CAS conflicts, duplicate claims, and lease age.
  - [ ] 7.6 Obtain explicit authorization before production secret/configuration changes,
    then deploy and run the redacted production canary.
  - [ ] 7.7 If delivery duplication, field loss, authorization failure, or unacceptable
    conflict rate occurs, execute the documented rollback and preserve incident evidence.
  - [ ] 7.8 After merge, run full local validation, update the task checklist and daily
    memory, and promote durable storage lessons to `memory/MEMORY.md`.

## Full-list Adversarial Review

**Challenge:** The plan could be mistaken for authorization to rewrite an ignored local
adapter and repair production credentials simultaneously.

**Findings incorporated:**

1. Task 1.0 is a hard decision gate: no delete behavior is assumed, and no production
   credential is requested or stored.
2. Task 2.0 treats the ignored adapter as untrusted input requiring intentional,
   reviewed intake into a clean branch.
3. Task 4.0 requires an atomic storage operation that owns eligibility plus mutation;
   merely changing `updateMessage` to CAS would still race.
4. Task 6.0 separates mocked/normal tests from opt-in real-storage tests, preventing a
   false-green memory suite.
5. Task 7.0 requires human approval for production configuration/auth changes and a
   rollback-tested canary before declaring success.

**Verdict:** approved as an implementation checklist. Begin at Task 1.1 to gather the
required evidence; do not begin Task 2.0 or any adapter rewrite until Gate 1.11 has
explicit human approval.
