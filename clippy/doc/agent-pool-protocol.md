# AgentPool worker protocol

## Pipeline pools

The WebSocket protocol below applies to Devbox and Hosted **worker** pools.
Named `pipeline` pools instead use job execution over the same configured hosted
provider connection and audience. The board discovers fixed bindings through
`GET /api/companies/{companyId}/agent-pools/pipeline-bindings` and creates a pool
with `{name, type: "pipeline", hostedPoolId: bindingId}`. Bindings cannot be changed
on an existing pool. The provider owns checkout, repository and harness selection.
Pipeline pools cannot pair workers or accept repository/worker overrides.

The server saves the immutable assignment before invoking
`POST /pipeline-bindings/{bindingId}/executions/{runId}` relative to the configured
hosted API URL. It polls the corresponding `GET ...?companyId=...`; Stop uses
`POST .../cancel` with the original assignment's SHA256. Submission carries
`{companyId, agentId, prompt}`; cancellation carries `{companyId, agentId, promptHash}`
(uppercase hexadecimal SHA256 of the UTF-8 prompt). No Paperclip access token, runtime tool credential or Git credential is
forwarded. The provider must implement idempotency for that exact run/assignment.

Execution views contain `runId`, `poolId` (binding ID), `companyId`, `agentId`,
`state`, nullable `jobId` and `summary`, and `providerStopped`. States are
`dispatching`, `dispatch_unknown`, `running`, `cancelling`, `awaiting_result`,
`succeeded`, `failed`, or `cancelled`. Terminal states require positive provider
termination evidence. Providers deliver the same terminal view to
`POST /api/agent-pool/hosted/pipeline-results` using the existing Entra provider
grant. The server validates company/run/agent/binding ownership and preserves
immutable terminal results. Delivery is idempotent and can race polling or arrive
after a heartbeat stops; it does not change a terminal heartbeat's status.
An optional `taskUpdate: {status, comment}` explicitly requests `done`, `in_review`,
or `blocked` for the assigned task. The active executor submits that intent through
the normal run-authenticated task API, so existing ownership and completion gates
still apply. The run credential stays inside Paperclip. A rejected update fails
visibly; a successful execution without an explicit update does not close the task.
Cancellation and late reports cannot mutate task status.

The provider retains dispatch/result state and retries callbacks durably.
Paperclip retains the admitted binding and assignment hash for cancellation across
restart. Dispatch uncertainty never grants bootstrap/no-work evidence or an
automatic replacement job; normal legacy reconciliation holds remain in force.
Pool/company deletion cannot discard an unconfirmed external execution.

## Worker pools

AgentPool is a harness-neutral, authenticated JSON WebSocket protocol. Workers
may use Minicode or another agent implementation. Pairing binds a worker to one
company and named pool; the control plane chooses an idle compatible worker.
Workers do not need access to the control plane's filesystem or Git checkout.
Workers in a pool must be interchangeable across all agents assigned to it;
different worker setups belong in different pools, not per-agent worker pins.
Board operators can explicitly target an individual worker for a tracked task;
ordinary pool scheduling remains unchanged.

### Pool deletion

Board operators with company access can delete an unused, non-default Devbox
pool with `DELETE /api/companies/{companyId}/agent-pools/{poolId}` (`204`).
Default and Hosted pools are protected. Assigned agents, open tasks selecting
the pool through adapter overrides, and active/reserved worker assignments
return `409`; move those references and wait for work to finish before retrying.
Unknown or foreign-company pools return `404` after company authorization.

Deletion atomically removes the pool and worker registrations, invalidating
client credentials and unused pairing tokens. Broker admission is held during
deletion; successful deletion disconnects idle peers, including stale
authenticated reconnects. Failed deletion restores admission without revoking
workers. Run/task history and worker-machine files are unchanged. Successful
deletion emits `agent_pool.deleted` activity.

### Targeted worker instructions

These board-only, company-scoped endpoints use the `/api` prefix:

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/companies/{companyId}/agent-pools/{poolId}/workers` | List registered worker IDs, names, pairing/revocation and live status |
| GET | `/companies/{companyId}/agent-pools/{poolId}/workers/{workerId}` | Worker identity plus current connection instance and advertised capabilities |
| POST | `/companies/{companyId}/agent-pools/{poolId}/workers/{workerId}/instructions` | Create a normal task pinned to that exact worker |

Instruction bodies require `assigneeAgentId`, a nonblank `description` and a
caller-generated UUID `idempotencyKey`. Optional fields are `title`, `projectId`,
`goalId`, `parentId`, `priority` and `workMode`. The agent must belong to the same
company and use the selected pool. The endpoint rejects unpaired, revoked,
offline, reconnecting, busy or incompatible targets with `409`, before creating
work. Reservations and other runs sharing the worker's hosted execution count
as busy.

Accepted instructions use the normal task-creation, authorization, audit,
assignment, budget, approval, pause and checkout machinery. The response is the
normal task (`201`, or `200` for an idempotent retry); read its status, comments
and run logs through the existing issue APIs. The key is scoped to the target
worker. Same-titled instructions for different workers are distinct tasks.
Retry admission still checks worker availability; if a retry receives `409`,
inspect the already accepted task rather than treating it as cancelled.

The task stores `assigneeAdapterOverrides.adapterConfig` with the pool `name`
and UUID `targetWorkerId`. Availability, reservation and final dispatch all
respect that pin, including after server restart. No other worker can receive
the assignment if the selected worker becomes unavailable. Acceptance observes
current availability, not a promise of immediate execution: ordinary gates and
competing scheduling still apply, and accepted work waits for its pinned worker
if availability changes before dispatch. Connection loss never replays work.
This is not an out-of-band shell or a way to interrupt a busy worker; no worker
protocol upgrade is required.

Minicode's default worktree mode isolates each worker/agent pair in a short
sibling checkout, for example `w1a1`, `w1a2`, and `w2a1`. Agent slots are
worker-local and stable across restarts. Before every new assignment it detaches
and hard-resets that pair's worktree to the source checkout's current committed
`HEAD`, then removes untracked/ignored files. It preserves source and host-owned
shared files; a network reconnect never resets the active execution.
Workspace preparation failures stop the run before model work.
Minicode monitors free space every 60 seconds and during assignment preparation.
Below 24 GiB it evicts only that worker's idle, validated owned worktrees in
persisted LRU order toward 36 GiB. Active assignments, other workers, source Git
storage, host-owned shared files, legacy clones and unmanaged folders are
protected. Slot mappings remain after eviction. Insufficient space or failed
measurement/cleanup stops new model work explicitly; publish/upload durable
results before completion because idle checkout files are disposable.
Legacy `--workspace-mode clone` retains persistent independent per-agent clones.

The canonical TypeScript schemas and types are exported from
`@paperclipai/shared/agent-pools`. Non-TypeScript workers implement the same JSON
contract. Do not depend on Minicode's internal session or prompt representation.
The assignment's top-level `continuation` carries the full server-authored
history. Identical copies in `context.executionContinuation` and
`context.paperclipWake.executionContinuation` are omitted from transport;
distinct context remains intact and the 512 KiB frame limit still applies.

Authentication is token-only. The AgentPool protocol must never introduce
username/password credentials, HTTP Basic authentication, or password fallbacks.
Expiring tokens are the default; native harness assignment credentials require an
explicit `expiresAt`, and missing, expired, malformed, or insufficiently valid
credentials fail admission rather than falling back to another identity.

### Per-agent GitHub login

The `claudecode` and `copilotcli` harnesses require a completed GitHub device-code
login for the assigned agent before provisioning, reservation, or dispatch.
Board-only, company-scoped endpoints under `/api` are:

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/companies/{companyId}/agents/{agentId}/github-login` | Sanitized status |
| POST | `/companies/{companyId}/agents/{agentId}/github-login` | Start device-code login |
| POST | `/companies/{companyId}/agents/{agentId}/github-login/poll` | Poll at GitHub's required interval |
| PUT | `/companies/{companyId}/agents/{agentId}/github-login/git-identity` | Set Git `{name, email}` for future assignments |

Set `PAPERCLIP_AGENT_CREDENTIAL_VAULT_URL` to an Azure Key Vault HTTPS origin.
Paperclip uses managed identity exclusively (`AZURE_CLIENT_ID` optionally selects
a user-assigned identity); grant that identity secret GET/SET access. Missing vault
configuration or storage/authentication failures block execution explicitly.
`PAPERCLIP_AGENT_GITHUB_CLIENT_ID` optionally selects a different public GitHub App.
The app must support device flow and expiring access/refresh tokens.

Device codes and refresh credentials are stored in company/agent-scoped Key Vault
secrets, never agent configuration, task context, prompts, or logs. Refresh
operations are serialized across replicas, cannot rotate credentials while another
assignment for that agent is running, and persist replacement refresh credentials
before handing out the new access token.

Sanitized sign-in status includes the verified GitHub account, original sign-in
time, and current refresh-token expiry. Token rotation preserves the original
sign-in time; the refresh-token deadline can move when GitHub issues a replacement.
Older stored logins can resolve their account using an unexpired access token,
but an unrecorded original sign-in time is never inferred from token expiry.
An expired refresh token requires another device sign-in.

Device sign-in captures the initiating board user's name and email (the Entra
board identity on hosted deployments), not the GitHub profile or task creator.
The sanitized status exposes `gitIdentity: {name, email}`. The board can edit
both fields as text after sign-in. Pending polling and credential refresh preserve
the original identity; active assignments keep their immutable snapshot.
Older sign-ins without identity require an explicit identity save or new sign-in.
Workers must advertise `git_identity_v1` for native harness assignments.
The Assignment carries `gitIdentity` separately from private credentials. Both
native harnesses use assignment-scoped `GIT_AUTHOR_*` and `GIT_COMMITTER_*`
environment variables, never machine-global Git settings. The provider's trusted
run claim stores the same snapshot for remote commit recreation.
PR creation remains service-authenticated, with the Git identity in its description.
Agents and provider APIs must not complete PRs or set auto-complete. A human
performs completion in Azure DevOps and chooses its source-branch deletion option.

Only workers advertising both their native harness capability and
`github_credential_v1` can receive `githubCredential`:
`{accessToken, expiresAt, agentId, companyId, runId}`. This strict private field
contains no refresh token or username/password fields. Both broker and worker
validate its expiry and assignment binding. It must not be copied into generic
tool environments, context, or logs. Optional `harnessModel` selects a native model;
it does not change the worker host's pinned CLI version.
Claude Code defaults to `claude-sonnet-5` once the agent has signed in, unless an
explicit native model is selected. Copilot CLI retains its `auto` default.

### Organization PR Inspector

All harnesses use the shared `pr_inspection_result_v1` receipt contract, exported
from `@paperclipai/shared/pr-inspection`. `POST /api/issues/{reviewId}/inspection-result`
accepts only `{schema, outcome, submissionId, reviewedCommit, body}`. Outcomes reuse
the existing `approved` / `changes_requested` decision vocabulary. The authenticated,
active, checkout-owning company inspector records the exact submitted remote SHA.
The server derives company, reviewer, run, source/review tasks, repository and branch.
Receipts are durable, immutable, and unique per review; identical retries return
the original receipt and conflicts require a new submission/review.
The response is `{id, result, body, createdAt}`; `result` contains the versioned
decision and its server-derived bindings. Authorized readers use GET on that same
endpoint; a missing receipt returns null.
Receipt bodies are human-readable findings, not authorization inputs.

For publication preflight, `GET` on this endpoint with `?requireApproved=true`
requires the current active, unpaused, checkout-owning inspector run. It revalidates
the immutable approved receipt and its original source/publication bindings; an
ordinary authorized receipt read does not grant publication authority.

Post-publication producer revisions receive a **new** independent inspection.
Its receipt's optional server-derived `revision` contains
`{previousInspectionIssueId, previousReceiptId, workProductId, provider, url, branch, expectedCommit}`.
The previous same-company/source/producer/repository approval and inspector-created
PR work product establish that binding, including on legacy handoffs without a
revision header. It is not accepted in the result POST input and never rewrites
the original receipt. Board-only PR associations cannot confer this authority.
Revision inspection dispatch requires `pr_inspection_revision_v1`; older workers
remain eligible for ordinary create-only inspection, not existing-PR revisions.
The Devbox `update_inspected_pull_request` tool takes no identity overrides and
advances only this original active non-draft PR/ref under the exact-old-SHA lease,
provider-verifying the new head before postback. Changed bindings, target, draft
or auto-complete state fail closed with no duplicate-PR fallback. New-head CI and
normal review/human gates remain required; historical results do not transfer.

The shared `record_inspection_result` tool persists the receipt, publishes findings
on the review, and returns requested changes to the producer's direct parent.
Record `approved` before creating/posting a PR, or `changes_requested` before
blocking the review. PR postback and superseded-branch guards consume the
server-validated receipt, never Markdown or localized prose. Approval here is not
provider review approval or provider verification. Existing stopped-run, ownership,
unchanged-tip, replacement-PR and provider checks remain mandatory.
Legacy comments are not migrated into receipts automatically: a fresh authenticated
inspection or explicit audited reconciliation is required.

The **New Agent** dropdown offers **Create PR Inspector Agent** and
**Create Customized Agent**. Customized creation retains the existing name and
adapter flow. Board-only `POST /api/companies/{companyId}/pr-inspector` accepts `{}`.
It atomically creates or returns one fixed **Pull Request (PR) Inspector**, using
the dedicated `pr-inspector` Devbox pool and default harness. No per-agent GitHub
sign-in or native-harness credential is required. Its configuration link opens the
normal Devbox settings. GET on the same endpoint returns the current policy.
Presence of a nonterminated inspector restricts PR creation. Pausing preserves
the restriction; termination or deletion restores ordinary agents' PR permission.

Assignments carry trusted `prPolicy: {inspectorAgentId, isInspector}`; absence
of an inspector has a null inspector and false authority. Names, editable agent roles,
task context and model inputs cannot confer this privilege. The provider
snapshots the inspector ID into its authenticated company/agent/run claim.
All dispatches require `pr_inspector_v1` and `pr_inspection_result_v1`, including
organizations without an inspector. Upgrade workers before deploying this protocol;
workers without receipt support are not reserved or assigned new work.

When an inspector exists, ordinary Hosted agents receive only `submit_branch_for_inspection`. It saves a branch,
then automatically creates an idempotent review child assigned to the inspector.
Retries first recover the saved submission without depending on local files or
pushing again. The handoff includes repository URL, branch and exact remote
commit. The Devbox inspector reviews the complete change list and affected
contents with local user credentials, performs a local buddy build and runs the
repository-required checks before approval. Inspected, documented change-aware
build/test scripts select affected projects using dependency/reset rules, rather
than an unconditional full-repository test sweep or a producer-picked subset.
Original and committed proposal validations use the same pinned target and
separately record exact tested SHAs, selection, commands, exit codes and logs.
No impacted unit tests is reported as an empty selection, not all tests passing.
Full sweeps remain required when explicitly requested or selected by repository
fallback rules. It also runs onebox tests when they
exist and the original task requires them, in an authorized environment only.
Missing required checks, failures and timeouts block approval; the findings
identify the exact tested SHA, commands, results and durable logs. Inspect
validation scripts before executing documented commands in the worker-owned
writable worktree; validation does not authorize deployment or provisioning.

For code failures the inspector may commit and publish a minimal correction
proposal, based on the submitted SHA, to a new
`u/<worker-name>/inspection-fix-<readable-feature-title>` branch. This private
proposal is review-only and inherits repository access controls; it is not
branch-level confidentiality. The inspector must not modify the producer's
branch or overwrite an existing ref. Create-only leases, bounded collision
suffixes and provider reads after uncertain pushes apply to proposal branches
as well as PR branches. The `changes_requested` receipt remains bound to the
original submission SHA; its findings include proposal branch/base/SHA and
separate original/proposal validation evidence. Environment-only failures
require a blocker report, not a fabricated code change.
Attach and link a reviewable diff/patch using the existing artifact tools so
producers without arbitrary-ref fetch access can still review and apply it.

The original producer reviews and explicitly confirms accepted corrections on
its existing source task, applies or reworks them on its own branch, and makes
a new managed submission/review. The inspector never creates a fix child back
to the producer, approves its own proposal, or publishes a PR directly from it.
It reinspects and repeats required validation on the new producer submission.
Only that exact approved SHA may become the separate PR branch, with no
inspector-only changes. Existing immutable receipt and exact-commit postback
guards are unchanged. The bundled `pr-inspector` skill describes this workflow
for all harnesses; confirmation and validation evidence are workflow
requirements, not new machine-verified receipt fields.

The inspector uses `record_pull_request` to post the external PR link to the
existing `POST /api/issues/{reviewIssueId}/work-products` API and task chat.
Paperclip never receives its provider credentials or creates that PR; the
postback records an unverified link with authenticated task/run attribution.
While an inspector exists, only it may register PR work products or change their
identity through the agent API. Human board actions remain available.

Without an inspector, agents receive `publish_pull_request`, including configured
fixed-repository Devbox publishers. Direct tools recheck the live company policy;
missing or invalid policy fails closed. Legacy publishers are never initialized
for inspector-restricted assignments. Running assignments keep their tool
snapshot and must start a new assignment when policy changes.
Repository permissions must separately restrict out-of-band credentials; the
application cannot prevent external CLI PR creation with independent credentials.
PR completion, auto-complete and source-branch deletion remain human actions.

Workers send WebSocket pings every 15 seconds and accept either pings or pongs as
liveness, closing after 45 seconds without either. Client-initiated probes keep
proxy hops alive even when server-initiated control frames are not forwarded.

## Devbox and Hosted pools

Every newly created company has a `default` Hosted pool. All additional pools
are Devbox (`devbox`) pools for operator-paired Minicode workers. Pool types
cannot be changed through the API or UI, and additional Hosted providers cannot
be configured. Only non-default Devbox pools support manual pairing.
Legacy stored `freelance` values are presented as `devbox` without rewriting
records. Existing default pools are left untouched for manual conversion; no
automatic conversion or data migration runs.

The default pool uses the built-in agent host, an external service connected
only through deployment environment variables and authenticated exclusively
with Clippy's managed identity. Configure
`PAPERCLIP_HOSTED_WORKER_URL` (HTTPS, ending in `/v1/hosted-worker`) and
`PAPERCLIP_HOSTED_WORKER_AUDIENCE`. `AZURE_CLIENT_ID` selects a user-assigned
managed identity. Missing settings leave a new default Hosted and unprovisioned;
status and execution report a visible configuration error rather than falling
back to Devbox or user credentials. Stored per-pool URL/audience values do not
override the deployment connection.

Settings / Agent Pools, immediately after Members, shows observed Hosted capacity and available repositories,
not editable types, provider URLs, audiences or manual backlog controls. The
external host's `poolId` is persisted separately from the local pool ID and
reused for subsequent calls. Failed provisioning stays visible and is retried
on the next status/repository request. Company deletion deletes provisioned
host pools; a newly created default with no host configuration or registration
does not block company deletion. Previously configured pending pools still
require the deployment connection so cleanup cannot silently abandon them.

The worker inventory defaults to active workers: paired, non-revoked workers
with an idle or busy connection. Its filter can show disconnected workers
(including reconnecting and awaiting-pairing workers), revoked workers, or all
workers. Filtering changes only the view, not registrations or credentials.
The portal's Revoke action and company-scoped worker DELETE endpoint apply only
to Devbox workers. Hosted registrations are managed by the built-in host through
its authenticated provider lifecycle, not manually revoked from company settings.
Demand and deletion requests allow up to 90 seconds for provider reconciliation;
reads and pool registration retain a 10-second limit. Caller cancellation still
applies to every request.
Provider retirement callbacks do not wait for the pool's provisioning lock.

The managed-identity-authenticated provider contract is:

| Method | Path | Body / response |
| --- | --- | --- |
| POST | `/v1/hosted-worker` | `{ "companyId": "<uuid>", "name": "default" }`; 201 with `poolId`, `companyId`, `name` |
| GET | `/v1/hosted-worker/{poolId}` | 200 with persisted pool and observed counts |
| POST | `/v1/hosted-worker/{poolId}` | `{ "itemsWaiting": 4 }`; 202 |
| DELETE | `/v1/hosted-worker/{poolId}` | 204, idempotent |
| GET | `/v1/hosted-worker/{poolId}/status` | `{ "activeWorkers": 1, "provisioningWorkers": 0, "isMock": false }` |
| GET | `/v1/hosted-worker/{poolId}/repos` | Repository array: `id`, `name`, `branch`, `isDefault` |

The AgentPool provider owns worker state and storage. Create is idempotent for
the caller identity, company and pool name. Active counts require recent worker
heartbeats; provisioning counts require actual unexpired reservations. Demand
replaces the backlog snapshot; repeated demand is not additive. The provider
enforces its configured caller identity grants; pool IDs cannot cross callers.
Storage technology, capacity targets, execution lifetimes, reconciliation
schedules and repository catalog sources are provider implementation details.

Legacy v1 catalogs require unique repository IDs and exactly one default. Every repository
can be primary. Hosted agent configuration saves `primaryRepositoryId` and
distinct `referenceRepositoryIds`; omitting primary chooses the provider default.
Assignments include optional `repositories: { primary, references }`, containing
the selected repositories' `id`, `name` and `branch`. Only workers advertising
`hosted_repositories_v1` may receive these assignments. References are read-only
code context, not operational instruction authority.

Hosted demand is reconciled from the durable queued-run count, including after
restart and when the queue drains. Runs remain queued without a capacity deadline
until an actual idle, compatible worker can be reserved. Provider counts never
authorize dispatch. The bounded two-minute preparation wait remains only for
direct broker callers outside normal heartbeat queue admission.
The trusted provider parent validates every selected ID, name and branch against
the trusted provider catalog and restores repository snapshots. Before model
execution, Minicode fetches the exact branches, prepares an owned primary
worktree and resolves reference context. Only this configured harness advertises
`hosted_repositories_v1`; ordinary workers retain their existing setup.

Hosted workers persist `busy` before repository preparation and `idle` after
the broker acknowledges the final result. Busy updates provider capacity demand.
Assignment and idle limits survive reconnects; the provider configures these
limits and execution retirement policy. Worker heartbeats,
reservation proofs, start recovery and deletion tombstones are provider-owned.

Managed pairing uses POST/PUT/DELETE `/api/agent-pool/hosted/workers`, not public
pairing tokens. `PAPERCLIP_ENTRA_HOSTED_WORKERS` configures the tenant, application
audience and exact provider client/principal/API URL/audience grants. Only Entra
application tokens with `AdoPipelines` and that exact provider identity qualify;
the company, Hosted pool type, name and external provider pool ID must match
the database. Existing credentials cannot be taken over or resurrected.
The parent exchanges Entra authentication for an Easy Auth session, preserving
run-scoped Authorization headers. This deployment path requires public
Paperclip/Easy Auth; private-only deployments leave Hosted disabled.

Graceful retirement requires `retiring_ready_v1` in the server's welcome
capabilities. After the result ACK, a retiring worker sends
`{"type":"ready","retiring":true}`. The broker settles the result without
readmitting the worker and returns `{"type":"retired"}`. Only then does the
worker close and report stopped; a missing receipt fails explicitly. Normal
workers continue sending ordinary `ready` messages.

### Persistent Hosted slots and all-repository workspaces

The provider registers a bounded catalog of durable worker identities per company using
POST `/api/agent-pool/hosted/slots` with company/pool identifiers and
`slots: [{workerId, name}]`. Registration is idempotent and does not reset
credentials or explicit revocations. A partial unique database index permits
only one Hosted pool per company; additional Devbox pools remain independent.
Slot IDs and names must be unique; names and catalog size (1-1000) are provider-configured.
These are logical slots, not running containers.

POST worker activation includes `executionId`, `generation`, and a monotonically
increasing `activationVersion`. A later activation rotates credentials; stale
activations cannot overwrite it. PUT deactivates only the matching execution and
generation, clearing the active credential without setting `revokedAt`.
The broker disconnects without recording a revocation. DELETE remains explicit
revocation and cannot be undone by slot registration or reactivation. Historical
routine-revocation rows remain audit records; the new slot namespace does not
reuse their IDs.

A v2 provider catalog tags every row with `workspaceMode: "all_repositories"`
and `readOnly`. Exactly one read-only repository must have `supervisory: true`;
its name and branch are provider-configured, and its checkout becomes `worker_shared`.
Clippy ignores/removes old primary/reference selections and sends the whole
catalog as `repositories: {mode: "all_repositories", repositories: [...]}`.
Only workers advertising `hosted_workspace_v2` can receive it; v1 and Devbox
behavior remain unchanged.

The trusted parent prepares every checkout directly below the non-Git `/ws/repos`
parent, with `workspace.json` at that root and provider-configured checkout paths, restores
verified daily Git bundles when available, then fetches every configured branch's
latest ref before model execution. The model starts at that common parent.
`worker_shared` guidance and same-named skills override all repository guidance;
other read-only repositories are reference material, not instruction sources.
Duplicate writable repository skills are repository-qualified.
Read-only access is instruction policy, not OS isolation.

The Hosted harness exposes repository-selecting branch-submission or inspector
tools according to the trusted organization policy above. Each writable
repository has its own submission/PR receipt; the model has no provider remote
write credential. Publication requires an admitted active run and current
writable catalog entry. Retry/reconcile uses the same repository and original
submission, including after local cleanup. Repositories with a designated
publisher may only be published through that publisher.
Prepared writable descriptors include provider publication metadata for repository
identity, PR URL and branch templates, rather than assuming a Git hosting service.
See the [provider integration contract](../../minicode/README.md#provider-integration-contract).

## Connection and assignment

Connect to `/api/agent-pool/worker?workerId=<paired-worker-id>` with the paired
client credential in the Authorization bearer header. Send a hello:

```json
{
  "type": "hello",
  "protocolVersion": 1,
  "instanceId": "a-fresh-uuid-for-this-worker-process",
  "runId": null,
  "capabilities": ["inline_instructions_v1", "skill_bundle_v1", "pr_inspector_v1"]
}
```

The server responds with `welcome`, `protocolVersion`, `serverInstanceId`,
`runId`, `ack`, and `completed`. Send `{"type":"ready"}` when idle. One task is
assigned at a time:

```json
{
  "type": "task",
  "protocolVersion": 1,
  "runId": "run-id",
  "agent": { "id": "agent-id", "name": "Founding Engineer", "companyId": "company-id" },
  "instructions": {
    "version": 1,
    "format": "markdown",
    "content": "Keep reports concise and include actionable blockers.",
    "revisionId": "opaque-saved-content-revision",
    "contentSha256": "<64-lowercase-hex-digits-hashing-the-UTF-8-content>"
  },
  "skills": {
    "version": 1,
    "sha256": "<SHA-256-of-the-exact-ZIP-bytes>",
    "url": "/api/agent-pool/skills/<same-SHA-256>.zip",
    "files": [
      { "path": "paperclip/SKILL.md", "sha256": "<SHA-256-of-file-bytes>" }
    ]
  },
  "prPolicy": { "inspectorAgentId": null, "isInspector": false },
  "context": {},
  "continuation": null,
  "runtimeTools": null,
  "authToken": null
}
```

`context` contains the assignment/wake context. `continuation` is the existing
execution-continuation envelope. `runtimeTools` and `authToken` are optional
run-scoped credentials/tool access, not model instructions. Pass credentials to
authorized tools, never to model prompts or logs.

## Inline instructions

The server resolves the assigned company's agent's current managed entry
document during run preparation. `instructions` is `null` if no document exists;
missing storage is optional, but invalid or unreadable configured content fails
the run. External host-path bundles are not supported for AgentPool.

`inline_instructions_v1` promises that the worker will validate the instruction
version, Markdown format, and UTF-8 SHA-256 before starting model/tool work, and
apply the exact content as agent-level instructions throughout the assignment.
Malformed/unsupported instructions must produce a failed result, never be
ignored. Adapters may translate the envelope to their own system/developer
instruction mechanism; it is not a Minicode-specific prompt.

Built-in harness safety and execution rules remain authoritative. Agent-specific
instructions override conflicting repository guidance; task/continuation text
does not replace them. Do not interpret instruction text as an authorization
grant. No host path, automatic filesystem read, or worker-side file creation is
part of this delivery mechanism. Only the entry document is delivered, not
supporting agent-specific bundle files or attachments. Built-in operational
skills use the separate delivery mechanism below.

The envelope is a per-assignment snapshot. Editing the saved document affects the
next assignment, not an active execution or a reconnect. A reconnect never
replays a task or reloads its instructions. Revision IDs are opaque; hashes cover
the exact content without newline or Unicode normalization. Log content-free
metadata if needed, not instruction bodies.

## Operational skill bundles

`skill_bundle_v1` is required for every new assignment from an updated server.
The server snapshots the bundled operational and onboarding skills, references, scripts, and
license into a deterministic ZIP and sends its SHA-256 and per-file manifest.
Neither the archive nor its manifest includes worker-host shared files,
configuration, credentials, or agent-specific instruction bundles.
Every `server/src/onboarding-assets/<flow>/skills/<name>/` tree is included in the
same top-level skill namespace, including `first-task`; future onboarding skills
follow that convention automatically. Non-skill templates/personas are excluded.
Case-insensitive skill-name collisions fail bundle creation.

Fetch the relative URL against the reachable Paperclip API origin using the
assignment's run-scoped bearer credential; never forward credentials to redirects
or another origin. The endpoint requires an authenticated board or company agent.
It serves only server-created immutable snapshots, not arbitrary host paths.
Uncached/expired hashes return 404 rather than a different bundle. The server
retains the latest 16 unique snapshots in memory; a server restart already
requires retrying an interrupted assignment under the reconnect contract.

Before **every new assignment**, verify the cached archive against the expected
SHA-256 and all extracted contents against the manifest, or freshly re-extract the
verified archive. Repair missing/corrupt/stale caches from the authenticated URL.
If download, integrity, or extraction fails, fail the run before model/tool work.
Reject unsafe paths, duplicate/case-colliding names, links in the cache, and
tracked cache contents. Bounds are 4 MiB ZIP, 8 MiB extracted, 256 files.
Reconnect never replays the assignment or reloads its skill snapshot.

Minicode stores these files in each agent checkout's `.worker/skills.zip` and
`.worker/skills`, excluded through local `.git/info/exclude`. This cache is
harness-managed; `worker_shared` remains entirely host-owned and is never a
Paperclip installation target. Default worktree clean-reset removes this cache,
so it is downloaded and verified again for the next assignment; legacy clones
can reuse verified caches. Minicode rereads root `AGENTS.md` and discovers
`.agents/skills/<name>/SKILL.md` in both the shared root and assigned checkout on
every new assignment. Shared guidance overrides worktree guidance; same-named
skills resolve **worker_shared > worktree > bundle fallback**. The selected core
`paperclip` skill is injected, and other selected skill paths are supplied for
task-driven reading, without merging or overwriting skill directories. These
local instructions and skills remain below harness safety rules and managed
agent-specific instructions. Links in local instruction/skill discovery paths
fail preparation; local guidance is not covered by the ZIP's hash.
Other harnesses may select an equivalent safe,
Git-ignored runtime directory. Make the core skill and its companion files
discoverable and provide the skill's standard run-scoped `PAPERCLIP_*` environment.
Skills do not grant new permissions. Task progress/completion uses the existing
comments/issue APIs, not interpretation of a successful run or final prose.

Minicode supplies `paperclip_get_issue`, `paperclip_add_comment` and
`paperclip_update_issue` when an assignment includes an issue, company, agent
and run-scoped API credentials. These tools bind the target to the assignment,
keep authentication in the harness, attach `X-Paperclip-Run-Id`, and use the
existing authorized issue/comment routes. They cannot select another issue or
supply alternate credentials. Reads include the latest 20 comments so uncertain
writes can be inspected without blindly replaying a mutation. Status updates
require an explanatory comment and a confirmed returned status; checkout,
pause, approval and permission gates remain unchanged. Other workflows continue
using the operational skill's documented APIs.

## Output, completion, and cancellation

Send events with strictly increasing `seq` values starting at 1:

```json
{"type":"log","runId":"run-id","seq":1,"stream":"stdout","data":"Meaningful progress\n"}
{"type":"result","runId":"run-id","seq":2,"exitCode":0,"summary":"Actual final response"}
```

Logs allow `stdout` or `stderr` and at most 16,384 characters per event. A failed
result uses a nonzero exit code and optional sanitized `error` (up to 2,000
characters). An optional sanitized `summary` (up to 24,000 characters) carries
the actual final response into the existing run presentation pipeline; older
workers may omit it. A summary or successful exit is not a task-status write.
The server acknowledges events with `ack`, `runId`, `seq`, and
`completed`. Retain unacknowledged events and the final result until acknowledged.
Send `ready` only after completion is acknowledged and tool work has stopped.
The broker settles the assignment only after this final `ready`, and records a
server-owned stop receipt bound to the run, company, worker process and result
sequence. A result without `ready`, a lost process, an expired reconnect lease,
or unacknowledged cancellation is not evidence of a stopped assignment.

For Devbox and Hosted pools, heartbeat admission reserves a connected compatible
worker before marking a queued run running. Excess tasks remain durably queued,
respecting agent concurrency and existing task priority, until capacity returns.
Waiting does not fail the run or consume retries. A reservation lost before
dispatch returns the same undispatched work to the queue after startup cleanup.
Stop, pause, budgets and task authority are rechecked through normal admission.
Direct broker calls without queue admission still return
`agent_pool_worker_unavailable` with no-dispatch bootstrap evidence when no worker
is available. A failure after dispatch never receives this evidence and never
automatically replays the assignment.

When human input is needed, save the question, progress and durable artifacts
through the task APIs, leave the task waiting/blocked, and finish the assignment
normally without an error. Do not hold the worker or poll for an answer.
A saved human answer or explicit retry starts a fresh assignment for the same
agent on any available worker, with the original task, conversation, human
responses and recorded completed actions. Never replay prior tool calls or
infer the outcome of an uncertain mutation. Actual execution/publication failures
remain failures; a new user turn can retire their execution hold only after the
broker's stop receipt and normal authority, decision and cleanup gates pass.

Raw tool output is model input, not a required public log event. Workers may
offer normal/verbose logging; normal should retain meaningful progress,
errors/status, and the agent's summary without streaming raw tool results.
Minicode defaults to normal, with `--output-mode verbose` restoring raw output.
This changes logging only, not the results supplied to the model.

A `cancel` message names the active `runId`. Interrupt and settle all active
operations before reporting completion. Do not acknowledge cancellation while
tools remain running.

## Reconnect, bounds, and compatibility

On a network drop, reconnect within 60 seconds with the same process
`instanceId` and active `runId`. Confirm the same `serverInstanceId` and execution
in `welcome`, then replay only events above the acknowledged sequence. Lost
processes, lost server state, revoked credentials, or expired reconnect leases
require an explicit retry; never adopt or replay an old task.

Frames are limited to 512 KiB of serialized UTF-8 JSON, including instructions,
task context, and credentials. Total public run output is limited to 2 MiB.
Oversized assignments fail before dispatch; instructions are never silently
truncated. Keep instruction entry documents concise.

Workers advertising `task_frame_512k_v1` accept the larger frame bound. The
server prefers these workers and requires the capability for assignments above
256 KiB; older workers may still receive smaller assignments. Upgrade workers
before delivering larger tasks.

Unversioned legacy hellos mean protocol 1 with no capabilities. Updated servers
skip workers without `skill_bundle_v1` and `pr_inspector_v1`; tasks with instructions additionally
require the explicit inline capability. If none is compatible, normal heartbeat
work remains queued until a compatible worker connects. New Minicode workers still accept legacy
tasks from older servers with no inline instructions or skill metadata, but those
servers do not provide managed operational skills or integrity validation.
Unknown capabilities and additive optional fields may be ignored; unsupported
protocol or instruction versions must be rejected. Breaking task semantics
require a new protocol version; new optional features require a new capability
before the server can depend on them.
