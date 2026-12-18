import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, ne, notInArray, sql } from "drizzle-orm";
import { agents, agentPools, agentPoolWorkers, companies, heartbeatRuns, issues, issueWorkProducts, prInspectionResults, type Db } from "@paperclipai/db";
import { AGENT_POOL_CLAUDECODE_DEFAULT_MODEL, agentPoolNameSchema, agentPoolHarnessIdSchema, agentPoolHarnessModelSchema,
  agentPoolRequiresGitHubLogin, hostedAgentRepositoriesSchema, type AgentPool, type HostedWorkerRepository,
  createAgentPoolSchema,
  type hostedAgentPoolWorkerSchema, type hostedAgentPoolSlotsSchema } from "@paperclipai/shared";
import type { z } from "zod";
import { badRequest, conflict, forbidden, notFound, unauthorized } from "../errors.js";
import type { HostedWorkerProviderGrant } from "./entra-hosted-workers.js";
import { defaultHostedWorkerConfig, hostedWorkerClient } from "./hosted-worker-client.js";
import { AgentPoolCapacityWaitError, agentPoolBroker } from "./agent-pool-broker.js";
import type { AdapterExecutionContext } from "../adapters/types.js";
import { setTimeout as delay } from "node:timers/promises";
import { logger } from "../middleware/logger.js";
import { agentGitHubAuthService } from "./agent-github-auth.js";
import { prInspectorService } from "./pr-inspector.js";
import { parseObject } from "../adapters/utils.js";
import { parseIssueAssigneeAdapterOverrides } from "./execution-workspace-policy.js";
import { pipelinePoolExecutionService } from "./pipeline-pool-executions.js";

type Pool = typeof agentPools.$inferSelect;
type QueueAgent = Pick<typeof agents.$inferSelect, "id" | "companyId" | "name" | "adapterType" | "adapterConfig">;
type QueueIssue = Pick<typeof issues.$inferSelect, "assigneeAgentId" | "assigneeAdapterOverrides">;
const waiting = new Map<string, { runs: Set<string>; tail: Promise<void> }>();

function queuedExecutionConfig(agent: QueueAgent, issue: QueueIssue | null) {
  const overrides = issue?.assigneeAgentId === agent.id
    ? parseIssueAssigneeAdapterOverrides(issue.assigneeAdapterOverrides)?.adapterConfig : null;
  return { ...parseObject(agent.adapterConfig), ...overrides };
}

function poolView(pool: Pool): AgentPool {
  return { ...pool, type: pool.type === "freelance" ? "devbox" : pool.type };
}

export function hashAgentPoolToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function agentPoolService(db: Db) {
  function hostedConfig(pool: Pool) {
    if (pool.type !== "hosted" || pool.name !== "default") {
      throw conflict("Only the default pool uses the built-in agent host.");
    }
    const config = defaultHostedWorkerConfig();
    if (!config) throw conflict("The built-in agent host is not configured. Set PAPERCLIP_HOSTED_WORKER_URL and PAPERCLIP_HOSTED_WORKER_AUDIENCE in the deployment.");
    return config;
  }

  function provider(pool: Pool) {
    const config = hostedConfig(pool);
    if (!pool.hostedPoolId) throw conflict("Hosted pool is not provisioned. Retry after the built-in agent host is available.");
    return { client: hostedWorkerClient(config), poolId: pool.hostedPoolId };
  }

  async function provision(companyId: string, poolId: string, signal?: AbortSignal) {
    return db.transaction(async (tx) => {
      const [pool] = await tx.select().from(agentPools)
        .where(and(eq(agentPools.id, poolId), eq(agentPools.companyId, companyId))).for("update");
      if (!pool) throw notFound("Agent pool not found");
      if (pool.type !== "hosted") return pool;
      const config = hostedConfig(pool);
      if (pool.hostedPoolId) return pool;
      const hostedPoolId = await hostedWorkerClient(config).create(companyId, pool.name, signal);
      const [updated] = await tx.update(agentPools).set({ hostedPoolId }).where(eq(agentPools.id, pool.id)).returning();
      return updated;
    });
  }

  async function ensureDefault(companyId: string, provisionHosted = true) {
    const config = defaultHostedWorkerConfig();
    await db.insert(agentPools).values({
      companyId, name: "default", type: "hosted",
      hostedApiUrl: config?.apiUrl ?? null, hostedAudience: config?.audience ?? null,
    }).onConflictDoNothing();
    const [pool] = await db.select().from(agentPools)
      .where(and(eq(agentPools.companyId, companyId), eq(agentPools.name, "default")));
    return poolView(provisionHosted && config ? await provision(companyId, pool.id) : pool);
  }

  async function list(companyId: string) {
    await ensureDefault(companyId, false);
    const pools = await db.select().from(agentPools).where(eq(agentPools.companyId, companyId)).orderBy(agentPools.name);
    return pools.map(poolView);
  }

  async function get(companyId: string, poolId: string) {
    const [pool] = await db.select().from(agentPools)
      .where(and(eq(agentPools.id, poolId), eq(agentPools.companyId, companyId)));
    if (!pool) throw notFound("Agent pool not found");
    return poolView(pool);
  }

  async function isPipelinePool(companyId: string, name: string) {
    const [pool] = await db.select({ type: agentPools.type }).from(agentPools)
      .where(and(eq(agentPools.companyId, companyId), eq(agentPools.name, name)));
    return pool?.type === "pipeline";
  }

  async function worker(companyId: string, poolId: string, workerId: string) {
    await get(companyId, poolId);
    const [found] = await db.select().from(agentPoolWorkers)
      .where(and(eq(agentPoolWorkers.poolId, poolId), eq(agentPoolWorkers.id, workerId)));
    if (!found) throw notFound("AgentPool worker not found");
    return found;
  }

  async function reportDemand(pool: Pool, signal: AbortSignal) {
    const pending = waiting.get(pool.id) ?? { runs: new Set<string>(), tail: Promise.resolve() };
    waiting.set(pool.id, pending);
    const send = async () => {
      signal.throwIfAborted();
      const queued = await db.select({ id: heartbeatRuns.id, agent: agents, issue: {
        assigneeAgentId: issues.assigneeAgentId, assigneeAdapterOverrides: issues.assigneeAdapterOverrides,
      } }).from(heartbeatRuns)
        .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
        .leftJoin(issues, and(eq(issues.companyId, heartbeatRuns.companyId),
          sql`${issues.id}::text = ${heartbeatRuns.contextSnapshot}->>'issueId'`))
        .where(and(eq(heartbeatRuns.status, "queued"), eq(agents.adapterType, "agent_pool"),
          eq(heartbeatRuns.companyId, pool.companyId)));
      const runIds = new Set(queued.filter(({ agent, issue }) =>
        (queuedExecutionConfig(agent, issue).name ?? "default") === pool.name).map(run => run.id));
      for (const id of pending.runs) runIds.add(id);
      signal.throwIfAborted();
      const { client, poolId } = provider(await provision(pool.companyId, pool.id, signal));
      await client.report(poolId, runIds.size, signal);
    };
    const report = pending.tail = pending.tail.then(send, send);
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        report.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
        if (signal.aborted) abort();
      });
    } finally {
      if (!pending.runs.size && pending.tail === report && waiting.get(pool.id) === pending) waiting.delete(pool.id);
    }
  }

  function resolveRepositories(config: Record<string, unknown>, repos: HostedWorkerRepository[]) {
    if (repos.every(repo => repo.workspaceMode === "all_repositories")) {
      const { primaryRepositoryId: _primary, referenceRepositoryIds: _references, ...workspaceConfig } = config;
      return {
        config: workspaceConfig,
        repositories: { mode: "all_repositories" as const, repositories: repos.map(repo => ({
          id: repo.id, name: repo.name, branch: repo.branch, readOnly: repo.readOnly === true,
          supervisory: repo.supervisory === true,
        })) },
      };
    }
    const selections = hostedAgentRepositoriesSchema.parse(config);
    const primaryRepositoryId = selections.primaryRepositoryId ?? repos.find((repo) => repo.isDefault)!.id;
    const primary = repos.find((repo) => repo.id === primaryRepositoryId);
    if (!primary || selections.referenceRepositoryIds.some((id) => !repos.some((repo) => repo.id === id))
      || selections.referenceRepositoryIds.includes(primaryRepositoryId)) {
      throw badRequest("Select distinct primary and reference repositories from this pool's catalog.");
    }
    return {
      config: { ...config, primaryRepositoryId, referenceRepositoryIds: selections.referenceRepositoryIds },
      repositories: { primary, references: selections.referenceRepositoryIds.map((id) => repos.find((repo) => repo.id === id)!) },
    };
  }

  async function hostedWorker(input: z.infer<typeof hostedAgentPoolWorkerSchema>, grant: HostedWorkerProviderGrant,
    mode: "pair" | "revoke" | "deactivate") {
    const revoke = mode !== "pair";
    return db.transaction(async (tx) => {
      const registration = tx.select().from(agentPools).where(and(
        eq(agentPools.companyId, input.companyId), eq(agentPools.name, input.poolName),
        eq(agentPools.type, "hosted"), eq(agentPools.hostedPoolId, input.poolId),
      ));
      // Provider retirement callbacks must not wait for the pool's provisioning lock.
      const [pool] = await (revoke ? registration : registration.for("update"));
      if (!pool) {
        if (revoke) return { workerId: input.workerId, created: false, revoked: false };
        throw conflict("Hosted pool is not registered; retry worker bootstrap after provisioning commits");
      }
      const config = hostedConfig(pool);
      if (config.apiUrl.replace(/\/+$/, "") !== grant.apiUrl.replace(/\/+$/, "")
        || config.audience !== grant.audience) {
        throw forbidden("The calling provider does not own this Hosted pool");
      }
      let created = false;
      if (!revoke) {
        if (!input.clientToken) throw badRequest("Hosted worker pairing requires a client credential");
        const inserted = await tx.insert(agentPoolWorkers).values({
          id: input.workerId, poolId: pool.id, name: `hosted-${input.workerId}`,
          clientTokenHash: hashAgentPoolToken(input.clientToken),
          hostedExecutionId: input.executionId ?? null, hostedGeneration: input.generation ?? null,
          hostedActivationVersion: input.activationVersion ?? 0,
        }).onConflictDoNothing().returning({ id: agentPoolWorkers.id });
        created = inserted.length !== 0;
      }
      const [worker] = await tx.select().from(agentPoolWorkers)
        .where(eq(agentPoolWorkers.id, input.workerId)).for("update");
      if (!worker) return { workerId: input.workerId, created: false, revoked: false };
      if (worker.poolId !== pool.id) throw forbidden("The Hosted worker belongs to another pool");
      let reactivated = false;
      if (mode === "deactivate") {
        if (!input.executionId || worker.hostedExecutionId !== input.executionId || worker.hostedGeneration !== input.generation) {
          return { workerId: worker.id, created: false, revoked: false, reactivated: false, deactivated: false };
        }
        await tx.update(agentPoolWorkers).set({ clientTokenHash: null, hostedExecutionId: null })
          .where(eq(agentPoolWorkers.id, worker.id));
        return { workerId: worker.id, created: false, revoked: false, reactivated: false, deactivated: true };
      } else if (revoke) {
        if (input.executionId && (worker.hostedExecutionId !== input.executionId || worker.hostedGeneration !== input.generation)) {
          return { workerId: worker.id, created: false, revoked: false, reactivated: false };
        }
        await tx.update(agentPoolWorkers).set({
          revokedAt: new Date(), clientTokenHash: null, pairingTokenHash: null, pairingExpiresAt: null,
        }).where(eq(agentPoolWorkers.id, worker.id));
      } else if (!worker.revokedAt && input.executionId
        && (input.activationVersion ?? 0) > worker.hostedActivationVersion) {
        await tx.update(agentPoolWorkers).set({
          clientTokenHash: hashAgentPoolToken(input.clientToken!),
          hostedExecutionId: input.executionId, hostedGeneration: input.generation,
          hostedActivationVersion: input.activationVersion!,
          pairingTokenHash: null, pairingExpiresAt: null,
        }).where(eq(agentPoolWorkers.id, worker.id));
        reactivated = true;
      } else if (worker.revokedAt && !/^W\d\d$/.test(worker.name) && input.executionId
        && worker.hostedActivationVersion === 0 && !input.activationVersion && input.generation !== worker.hostedGeneration) {
        await tx.update(agentPoolWorkers).set({
          revokedAt: null, clientTokenHash: hashAgentPoolToken(input.clientToken!),
          hostedExecutionId: input.executionId, hostedGeneration: input.generation,
          pairingTokenHash: null, pairingExpiresAt: null,
        }).where(eq(agentPoolWorkers.id, worker.id));
        reactivated = true;
      } else if (worker.revokedAt || worker.clientTokenHash !== hashAgentPoolToken(input.clientToken!)
        || worker.hostedExecutionId !== (input.executionId ?? null) || worker.hostedGeneration !== (input.generation ?? null)
        || worker.hostedActivationVersion !== (input.activationVersion ?? 0)) {
        throw forbidden("The Hosted worker is revoked or already paired to another credential");
      }
      return { workerId: worker.id, created, revoked: revoke, reactivated };
    });
  }

  return {
    worker,
    async assertInstructionTarget(companyId: string, poolId: string, workerId: string, agentId: string) {
      const pool = await get(companyId, poolId);
      const target = await worker(companyId, poolId, workerId);
      const [agent] = await db.select().from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
      if (!agent) throw notFound("Agent not found");
      const config: Record<string, unknown> = { ...parseObject(agent.adapterConfig), targetWorkerId: workerId };
      if (agent.adapterType !== "agent_pool" || (config.name ?? "default") !== pool.name) {
        throw badRequest("Select an AgentPool agent assigned to the target worker's pool.");
      }
      if (target.revokedAt || !target.clientTokenHash || !agentPoolBroker.hasAvailableWorker({
        runId: randomUUID(), agent, config,
        context: { paperclipAgentInstructions: Boolean(config.instructionsFilePath) },
      })) {
        throw conflict("The target worker must be paired, connected, idle and compatible; instructions were not queued.");
      }
      return pool;
    },
    isPipelinePool,
    async pipelineBindings() {
      const config = defaultHostedWorkerConfig();
      if (!config) throw conflict("The built-in execution provider is not configured.");
      return hostedWorkerClient(config).pipelineBindings();
    },
    async reserveQueuedRun(run: Pick<typeof heartbeatRuns.$inferSelect, "id">, agent: QueueAgent, issue: QueueIssue | null) {
      if (agent.adapterType !== "agent_pool") return true;
      const config = queuedExecutionConfig(agent, issue);
      if (await isPipelinePool(agent.companyId, String(config.name ?? "default"))) return true;
      return agentPoolBroker.reserveAvailableWorker({
        runId: run.id, agent, config,
        context: { paperclipAgentInstructions: Boolean(config.instructionsFilePath) },
      });
    },
    async reportQueuedDemand() {
      if (!defaultHostedWorkerConfig()) return;
      const pools = await db.select({ pool: agentPools }).from(agentPools)
        .innerJoin(companies, eq(companies.id, agentPools.companyId))
        .where(and(eq(agentPools.type, "hosted"), eq(companies.status, "active")));
      if (!pools.length) return;
      await Promise.all(pools.map(async ({ pool }) => {
        try {
          await reportDemand(pool, AbortSignal.timeout(2_000));
        } catch (error) {
          logger.warn({ err: error, poolId: pool.id }, "Hosted durable queue demand report failed");
        }
      }));
    },
    async hostedOrganizationNames(grant: HostedWorkerProviderGrant) {
      const config = defaultHostedWorkerConfig();
      if (!config || config.apiUrl.replace(/\/+$/, "") !== grant.apiUrl.replace(/\/+$/, "")
        || config.audience !== grant.audience) {
        throw forbidden("The calling provider does not own these Hosted pools");
      }
      return db.select({ companyId: companies.id, name: companies.name }).from(agentPools)
        .innerJoin(companies, eq(companies.id, agentPools.companyId))
        .where(and(eq(agentPools.type, "hosted"), eq(agentPools.name, "default"), isNotNull(agentPools.hostedPoolId)));
    },
    pairHostedWorker: (input: z.infer<typeof hostedAgentPoolWorkerSchema>, grant: HostedWorkerProviderGrant) =>
      hostedWorker(input, grant, "pair"),
    revokeHostedWorker: (input: z.infer<typeof hostedAgentPoolWorkerSchema>, grant: HostedWorkerProviderGrant) =>
      hostedWorker(input, grant, "revoke"),
    deactivateHostedWorker: (input: z.infer<typeof hostedAgentPoolWorkerSchema>, grant: HostedWorkerProviderGrant) =>
      hostedWorker(input, grant, "deactivate"),
    async registerHostedSlots(input: z.infer<typeof hostedAgentPoolSlotsSchema>, grant: HostedWorkerProviderGrant) {
      return db.transaction(async tx => {
        const [pool] = await tx.select().from(agentPools).where(and(
          eq(agentPools.companyId, input.companyId), eq(agentPools.name, input.poolName),
          eq(agentPools.hostedPoolId, input.poolId), eq(agentPools.type, "hosted"),
        )).for("update");
        if (!pool) throw conflict("Hosted pool is not registered");
        const config = hostedConfig(pool);
        if (config.apiUrl.replace(/\/+$/, "") !== grant.apiUrl.replace(/\/+$/, "")
          || config.audience !== grant.audience) throw forbidden("The calling provider does not own this Hosted pool");
        const existing = await tx.select({ poolId: agentPoolWorkers.poolId }).from(agentPoolWorkers)
          .where(inArray(agentPoolWorkers.id, input.slots.map(slot => slot.workerId)));
        if (existing.some(worker => worker.poolId !== pool.id)) throw forbidden("A worker slot belongs to another pool");
        await tx.insert(agentPoolWorkers).values(input.slots.map(slot => ({
          id: slot.workerId, poolId: pool.id, name: slot.name,
        }))).onConflictDoUpdate({ target: agentPoolWorkers.id, set: { name: sql`excluded.name` } });
        return { registeredSlots: input.slots.length };
      });
    },
    list,
    get,
    ensureDefault,
    async status(companyId: string, poolId: string) {
      const { client, poolId: remoteId } = provider(await provision(companyId, poolId));
      return client.status(remoteId);
    },
    async repositories(companyId: string, poolId: string) {
      const { client, poolId: remoteId } = provider(await provision(companyId, poolId));
      return client.repositories(remoteId);
    },
    async harnesses(companyId: string, poolId: string) {
      const pool = await get(companyId, poolId);
      if (pool.type === "devbox") return [{ id: "default", name: "Default" }];
      const { client, poolId: remoteId } = provider(await provision(companyId, poolId));
      return client.harnesses(remoteId);
    },
    async report(companyId: string, poolId: string, itemsWaiting: number) {
      const { client, poolId: remoteId } = provider(await provision(companyId, poolId));
      await client.report(remoteId, itemsWaiting);
    },
    async validateAgentRepositories(companyId: string, config: Record<string, unknown>, signal?: AbortSignal) {
      const name = agentPoolNameSchema.parse(config.name ?? "default");
      const harness = agentPoolHarnessIdSchema.parse(config.harness ?? "default");
      if (config.harnessModel !== undefined) agentPoolHarnessModelSchema.parse(config.harnessModel);
      const [pool] = await db.select().from(agentPools)
        .where(and(eq(agentPools.companyId, companyId), eq(agentPools.name, name)));
      if (!pool) {
        if (harness !== "default") throw badRequest("Select the Hosted pool before choosing a harness.");
        const selections = hostedAgentRepositoriesSchema.parse(config);
        if (selections.primaryRepositoryId !== undefined || selections.referenceRepositoryIds.length > 0) {
          throw badRequest("Select an existing agent pool before choosing repositories.");
        }
        return config;
      }
      if (pool.type === "pipeline") {
        if (harness !== "default" || config.primaryRepositoryId
          || (Array.isArray(config.referenceRepositoryIds) && config.referenceRepositoryIds.length)
          || config.targetWorkerId) throw badRequest("Pipeline pools control their harness, repository and compute.");
        return config;
      }
      if (pool.type !== "hosted") {
        if (harness !== "default") throw badRequest("Harness selection is only available for Hosted pools.");
        return config;
      }
      const { client, poolId: remoteId } = provider(await provision(companyId, pool.id, signal));
      if (harness !== "default" && !(await client.harnesses(remoteId, signal)).some(entry => entry.id === harness)) {
        throw badRequest("The selected harness is not available from this Hosted provider.");
      }
      const repos = await client.repositories(remoteId, signal);
      const resolved = resolveRepositories(config, repos).config;
      return harness === "claudecode" && config.harnessModel === undefined
        ? { ...resolved, harnessModel: AGENT_POOL_CLAUDECODE_DEFAULT_MODEL } : resolved;
    },
    async deleteHostedPools(companyId: string) {
      const retained = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, companyId), sql`${heartbeatRuns.resultJson}->'pipelineExecution' is not null`,
        sql`coalesce((${heartbeatRuns.resultJson}->'pipelineExecution'->>'providerStopped')::boolean, false) = false`,
      ));
      for (const run of retained) {
        const stopped = await pipelinePoolExecutionService(db).cancelRetained(run.id, companyId);
        if (stopped && !stopped.providerStopped)
          throw conflict("Company deletion is waiting for pipeline execution termination.");
      }
      const pools = await db.select().from(agentPools).where(eq(agentPools.companyId, companyId));
      for (const pool of pools) {
        if (pool.type !== "hosted") continue;
        if (!pool.hostedPoolId && !pool.hostedApiUrl && !pool.hostedAudience && !defaultHostedWorkerConfig()) continue;
        const provisioned = await provision(companyId, pool.id);
        const { client, poolId: remoteId } = provider(provisioned);
        await client.delete(remoteId);
      }
    },
    async prepareExecution(ctx: AdapterExecutionContext, options?: { waitForWorker: boolean }) {
      const prPolicy = await prInspectorService(db).assignmentPolicy(ctx.agent.companyId, ctx.agent.id);
      const name = agentPoolNameSchema.parse(ctx.config.name ?? "default");
      const harness = agentPoolHarnessIdSchema.parse(ctx.config.harness ?? "default");
      const [pool] = await db.select().from(agentPools)
        .where(and(eq(agentPools.companyId, ctx.agent.companyId), eq(agentPools.name, name)));
      if (prPolicy.isInspector && (pool?.type !== "devbox" || harness !== "default"))
        throw conflict("The PR Inspector requires the default Devbox harness.");
      ctx.context.paperclipPrRevisionRequired = false;
      const issueId = ctx.context.issueId ?? ctx.context.taskId;
      if (prPolicy.isInspector && typeof issueId === "string") {
        const [review] = await db.select({ parentId: issues.parentId, description: issues.description }).from(issues)
          .where(and(eq(issues.companyId, ctx.agent.companyId), eq(issues.id, issueId)));
        if (review?.parentId) {
          const [published] = await db.select({ id: issues.id }).from(issues)
            .innerJoin(prInspectionResults, and(eq(prInspectionResults.inspectionIssueId, issues.id),
              eq(prInspectionResults.companyId, issues.companyId)))
            .innerJoin(issueWorkProducts, and(eq(issueWorkProducts.issueId, issues.id),
              eq(issueWorkProducts.companyId, issues.companyId), eq(issueWorkProducts.type, "pull_request")))
            .where(and(eq(issues.companyId, ctx.agent.companyId), eq(issues.parentId, review.parentId), ne(issues.id, issueId),
              eq(sql<string>`${prInspectionResults.result}->>'outcome'`, "approved"))).limit(1);
          ctx.context.paperclipPrRevisionRequired = Boolean(published)
            || (review.description ?? "").split(/\r?\n/).some(line => line.startsWith("Revision of inspection: "));
          if (!ctx.context.paperclipPrRevisionRequired) {
            const [parentPr] = await db.select({ id: issueWorkProducts.id }).from(issueWorkProducts).where(and(
              eq(issueWorkProducts.companyId, ctx.agent.companyId), eq(issueWorkProducts.issueId, review.parentId),
              eq(issueWorkProducts.type, "pull_request"))).limit(1);
            ctx.context.paperclipPrRevisionRequired = Boolean(parentPr);
          }
        }
      }
      if (!pool || pool.type !== "hosted") {
        if (harness !== "default") throw badRequest("Harness selection is only available for Hosted pools.");
        return { prPolicy };
      }
      const { githubCredential, gitIdentity } = agentPoolRequiresGitHubLogin(harness)
        ? await agentGitHubAuthService(db).assignmentCredentials(ctx.agent.companyId, ctx.agent.id, ctx.runId)
        : { githubCredential: undefined, gitIdentity: undefined };
      const deadline = AbortSignal.timeout(118_000);
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
      signal.throwIfAborted();
      const { client, poolId: remoteId } = provider(await provision(ctx.agent.companyId, pool.id, signal));
      if (harness !== "default" && !(await client.harnesses(remoteId, signal)).some(entry => entry.id === harness)) {
        throw badRequest("The selected harness is no longer available from this Hosted provider.");
      }
      const repos = await client.repositories(remoteId, signal);
      const resolved = resolveRepositories(ctx.config, repos);
      Object.assign(ctx.config, resolved.config);
      ctx.context.paperclipHostedRepositories = resolved.repositories;
      const reserve = async () => {
        if (!agentPoolBroker.reserveAvailableWorker(ctx)) return false;
        const worker = agentPoolBroker.reservedWorker(ctx.runId);
        if (worker?.executionId) await client.claim(remoteId, {
          workerId: worker.id, runId: ctx.runId, agentId: ctx.agent.id, gitIdentity,
          prInspectorAgentId: prPolicy.inspectorAgentId,
        }, signal);
        return true;
      };
      if (await reserve()) return { githubCredential, gitIdentity, prPolicy };
      if (options?.waitForWorker === false) throw new AgentPoolCapacityWaitError();
      const pending = waiting.get(pool.id) ?? { runs: new Set<string>(), tail: Promise.resolve() };
      waiting.set(pool.id, pending);
      pending.runs.add(ctx.runId);
      const report = (reportSignal: AbortSignal) => reportDemand(pool, reportSignal);
      try {
        await client.status(remoteId, signal);
        await report(signal);
        while (!await reserve()) {
          await delay(250, undefined, { signal });
          const current = await get(ctx.agent.companyId, pool.id);
          if (current.type !== "hosted" || current.hostedPoolId !== remoteId
            || current.hostedApiUrl !== pool.hostedApiUrl || current.hostedAudience !== pool.hostedAudience) {
            throw conflict("Agent pool changed while waiting for a hosted worker. Retry the task.");
          }
        }
      } catch (error) {
        if (signal.aborted && !ctx.signal?.aborted) {
          throw new Error("No hosted worker connected within two minutes. Provider capacity is not a connected, compatible worker.", { cause: error });
        }
        throw error;
      } finally {
        pending.runs.delete(ctx.runId);
        // A cancelled or admitted run is no longer waiting, even if no other task arrives.
        try {
          await report(AbortSignal.timeout(2_000));
        } catch (error) {
          logger.warn({ err: error, poolId: pool.id }, "Hosted worker backlog cleanup failed");
        }
        if (pending.runs.size === 0 && waiting.get(pool.id) === pending) waiting.delete(pool.id);
      }
      return { githubCredential, gitIdentity, prPolicy };
    },
    async create(companyId: string, name: string, options: { type?: "devbox" | "pipeline"; hostedPoolId?: string } = {}) {
      const input = createAgentPoolSchema.parse({ name, ...options });
      await list(companyId);
      const config = input.type === "pipeline" ? defaultHostedWorkerConfig() : null;
      if (input.type === "pipeline" && (!config || !(await hostedWorkerClient(config).pipelineBindings())
        .some(binding => binding.id === input.hostedPoolId))) throw badRequest("Select an available fixed pipeline binding.");
      const [pool] = await db.insert(agentPools).values({ companyId, name: input.name, type: input.type,
        ...(input.type === "pipeline" ? { hostedPoolId: input.hostedPoolId, hostedApiUrl: config!.apiUrl, hostedAudience: config!.audience } : {}),
      })
        .onConflictDoNothing().returning();
      if (!pool) throw conflict("An agent pool with that name already exists");
      return poolView(pool);
    },
    async remove(companyId: string, poolId: string) {
      const deletion: { release?: () => void } = {};
      try {
        const deleted = await db.transaction(async (tx) => {
          const [pool] = await tx.select().from(agentPools)
            .where(and(eq(agentPools.id, poolId), eq(agentPools.companyId, companyId))).for("update");
          if (!pool) throw notFound("Agent pool not found");
          if (pool.name === "default" || pool.type === "hosted") {
            throw conflict("The default Hosted pool cannot be deleted.");
          }
          const [active] = pool.type === "pipeline" ? await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
            .where(and(eq(heartbeatRuns.companyId, companyId),
              sql`${heartbeatRuns.resultJson}->'pipelineExecution'->>'poolId' = ${pool.hostedPoolId}`,
              sql`coalesce((${heartbeatRuns.resultJson}->'pipelineExecution'->>'providerStopped')::boolean, false) = false`,
            )).limit(1) : [];
          if (active) throw conflict("This pipeline pool has an execution whose termination is not confirmed.");
          const release = agentPoolBroker.beginPoolDeletion(companyId, pool.name);
          if (!release) throw conflict("This pool has active worker assignments or is being deleted. Wait for work to finish and retry.");
          deletion.release = release;
          const [assigned] = await tx.select({ id: agents.id }).from(agents).where(and(
            eq(agents.companyId, companyId), eq(agents.adapterType, "agent_pool"),
            sql`coalesce(${agents.adapterConfig}->>'name', 'default') = ${pool.name}`,
          )).limit(1);
          if (assigned) throw conflict("Agents still use this pool. Move them to another pool before deleting it.");
          const [task] = await tx.select({ id: issues.id }).from(issues)
            .innerJoin(agents, and(eq(agents.id, issues.assigneeAgentId), eq(agents.companyId, issues.companyId)))
            .where(and(eq(issues.companyId, companyId), eq(agents.adapterType, "agent_pool"),
              notInArray(issues.status, ["done", "cancelled"]),
              sql`${issues.assigneeAdapterOverrides}->'adapterConfig'->>'name' = ${pool.name}`,
            )).limit(1);
          if (task) throw conflict("Open tasks still select this pool. Update their execution settings before deleting it.");
          const workers = await tx.delete(agentPoolWorkers).where(eq(agentPoolWorkers.poolId, poolId))
            .returning({ id: agentPoolWorkers.id });
          await tx.delete(agentPools).where(and(eq(agentPools.id, poolId), eq(agentPools.companyId, companyId)));
          return { pool, workers };
        });
        for (const worker of deleted.workers) agentPoolBroker.revoke(worker.id, "AgentPool was deleted");
        return poolView(deleted.pool);
      } finally {
        deletion.release?.();
      }
    },
    async workers(companyId: string, poolId: string) {
      await get(companyId, poolId);
      return db.select().from(agentPoolWorkers).where(eq(agentPoolWorkers.poolId, poolId));
    },
    async issuePairing(companyId: string, poolId: string, name: string) {
      const serverToken = randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + 10 * 60_000);
      const worker = await db.transaction(async (tx) => {
        const [pool] = await tx.select().from(agentPools)
          .where(and(eq(agentPools.id, poolId), eq(agentPools.companyId, companyId))).for("update");
        if (!pool) throw notFound("Agent pool not found");
        if ((pool.type !== "devbox" && pool.type !== "freelance") || pool.name === "default") {
          throw conflict("Only Devbox pools support manual worker pairing.");
        }
        const [issued] = await tx.insert(agentPoolWorkers).values({
          poolId, name, pairingTokenHash: hashAgentPoolToken(serverToken), pairingExpiresAt: expiresAt,
        }).returning();
        return issued;
      });
      return { workerId: worker.id, serverToken, expiresAt: expiresAt.toISOString() };
    },
    async pair(workerId: string, serverToken: string, clientToken: string) {
      const [worker] = await db.update(agentPoolWorkers).set({
        clientTokenHash: hashAgentPoolToken(clientToken), pairingTokenHash: null, pairingExpiresAt: null,
      }).where(and(
        eq(agentPoolWorkers.id, workerId),
        eq(agentPoolWorkers.pairingTokenHash, hashAgentPoolToken(serverToken)),
        gt(agentPoolWorkers.pairingExpiresAt, new Date()),
        isNull(agentPoolWorkers.clientTokenHash), isNull(agentPoolWorkers.revokedAt),
        inArray(agentPoolWorkers.poolId, db.select({ id: agentPools.id }).from(agentPools)
          .where(and(inArray(agentPools.type, ["devbox", "freelance"]), ne(agentPools.name, "default")))),
      )).returning();
      if (!worker) throw unauthorized("Invalid, expired, or already used AgentPool pairing token");
      return { workerId: worker.id };
    },
    async authenticate(workerId: string, token: string) {
      if (!/^[a-f0-9]{64}$/.test(token)) return null;
      const [worker] = await db.select({
        id: agentPoolWorkers.id, companyId: agentPools.companyId, poolName: agentPools.name,
        executionId: agentPoolWorkers.hostedExecutionId,
      }).from(agentPoolWorkers).innerJoin(agentPools, eq(agentPoolWorkers.poolId, agentPools.id))
        .where(and(eq(agentPoolWorkers.id, workerId),
          eq(agentPoolWorkers.clientTokenHash, hashAgentPoolToken(token)), isNull(agentPoolWorkers.revokedAt)));
      return worker ?? null;
    },
    async revoke(companyId: string, poolId: string, workerId: string) {
      const pool = await get(companyId, poolId);
      if (pool.type !== "devbox") {
        throw conflict("Only Devbox pools support manual worker revocation.");
      }
      const [worker] = await db.update(agentPoolWorkers).set({
        revokedAt: new Date(), clientTokenHash: null, pairingTokenHash: null, pairingExpiresAt: null,
      }).where(and(eq(agentPoolWorkers.id, workerId), eq(agentPoolWorkers.poolId, poolId))).returning();
      if (!worker) throw notFound("AgentPool worker not found");
      return worker;
    },
  };
}
