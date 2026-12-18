import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentPools, agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import type { HostedPipelineExecution } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import type { AdapterExecutionContext } from "../adapters/types.js";
import { agentPoolService } from "../services/agent-pools.js";
import { pipelinePoolExecutionService } from "../services/pipeline-pool-executions.js";
import { legacyExecutionNeedsReconciliation, terminalizeLegacyExecution } from "../services/legacy-execution-recovery.js";
import { agentPoolPairingRoutes } from "../routes/agent-pools.js";
import { errorHandler } from "../middleware/error-handler.js";
import * as hosted from "../services/hosted-worker-client.js";
import * as entra from "../services/entra-hosted-workers.js";
import * as remoteHttp from "../services/remote-http-fetch.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Pipeline pool tests unavailable: ${support.reason}`);

describe.skipIf(!support.supported)("pipeline pool executions", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const config = { apiUrl: "https://provider.example.test/v1/hosted-worker", audience: "api://provider" };
  const grant = { ...config, clientId: randomUUID(), principalId: randomUUID() };
  const binding = { id: randomUUID(), name: "Fixed pipeline", repository: "repo", branch: "main" };
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("pipeline-pool-executions");
    db = createDb(database.connectionString);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function fixture() {
    const client = hosted.hostedWorkerClient(config);
    vi.spyOn(hosted, "defaultHostedWorkerConfig").mockReturnValue(config);
    vi.spyOn(hosted, "hostedWorkerClient").mockReturnValue(client);
    vi.spyOn(client, "pipelineBindings").mockResolvedValue([binding]);
    const [company] = await db.insert(companies).values({ name: "Pipeline fixture", issuePrefix: `P${randomUUID().slice(0, 7)}` }).returning();
    const pools = agentPoolService(db);
    const pool = await pools.create(company.id, "pipeline", { type: "pipeline", hostedPoolId: binding.id });
    const [agent] = await db.insert(agents).values({
      companyId: company.id, name: "Pipeline agent", adapterType: "agent_pool", adapterConfig: { name: pool.name },
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, status: "running" }).returning();
    const controller = new AbortController();
    const ctx: AdapterExecutionContext = {
      runId: run.id, agent, config: agent.adapterConfig, context: {
        paperclipTaskMarkdown: "Complete the assigned repository change.",
        paperclipRuntimeTools: { bearerToken: "never-forward-runtime-token" },
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      authToken: "never-forward-paperclip-token", signal: controller.signal,
      onLog: vi.fn(async () => {}), onDispatch: vi.fn(), onCancellationReady: vi.fn(async () => {}),
      onProviderStopped: vi.fn(async () => {}),
    };
    const result: HostedPipelineExecution = {
      runId: run.id, poolId: binding.id, companyId: company.id, agentId: agent.id,
      state: "succeeded", jobId: randomUUID(), summary: "Completed in the pipeline.", providerStopped: true,
    };
    return { client, company, pool, pools, agent, run, ctx, result, controller, service: pipelinePoolExecutionService(db) };
  }

  it("admits a fixed pipeline without workers and does not permit worker/repository overrides", async () => {
    const f = await fixture();
    expect(await f.pools.reserveQueuedRun(f.run, f.agent, null)).toBe(true);
    expect(await f.pools.workers(f.company.id, f.pool.id)).toEqual([]);
    await expect(f.pools.issuePairing(f.company.id, f.pool.id, "not-a-worker")).rejects.toThrow("Only Devbox");
    await expect(f.pools.validateAgentRepositories(f.company.id, { name: "pipeline", primaryRepositoryId: "other" }))
      .rejects.toThrow("control their harness");
    await expect(f.pools.create(f.company.id, "unapproved", { type: "pipeline", hostedPoolId: randomUUID() }))
      .rejects.toThrow("available fixed pipeline");
  });

  it("pins the assignment before dispatch and forwards instructions without Paperclip credentials or repository control", async () => {
    const f = await fixture();
    const submit = vi.spyOn(f.client, "submitPipeline").mockImplementation(async (_poolId, _runId, assignment) => {
      const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
      expect(saved.resultJson?.pipelineExecution).toMatchObject({ poolId: binding.id, state: "dispatching" });
      expect(assignment.prompt).toContain("assigned repository change");
      expect(JSON.stringify(assignment)).not.toMatch(/never-forward|bearerToken|repositories/);
      return f.result;
    });
    expect(await f.service.execute(f.ctx)).toMatchObject({
      exitCode: 0, summary: f.result.summary, resultJson: { pipelineExecution: f.result },
    });
    expect(submit).toHaveBeenCalledOnce();
    expect(f.ctx.onDispatch).toHaveBeenCalledOnce();
    expect(f.ctx.onProviderStopped).toHaveBeenCalledOnce();
    await expect(f.service.execute(f.ctx)).rejects.toThrow("dispatch boundary");
    expect(submit).toHaveBeenCalledOnce();
  });

  it("retains uncertain dispatch for reconciliation rather than granting automatic replay", async () => {
    const f = await fixture();
    const submit = vi.spyOn(f.client, "submitPipeline").mockRejectedValue(new Error("Provider receipt was lost."));
    const result = await f.service.execute(f.ctx);
    expect(result).toMatchObject({ exitCode: 1, errorCode: "pipeline_execution_unconfirmed" });
    const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
    expect(legacyExecutionNeedsReconciliation({ ...saved, status: "interrupted" })).toBe(true);
    expect(f.ctx.onProviderStopped).not.toHaveBeenCalled();
    await expect(f.service.execute(f.ctx)).rejects.toThrow("dispatch boundary");
    expect(submit).toHaveBeenCalledOnce();
    vi.spyOn(f.client, "cancelPipeline").mockResolvedValue({ ...f.result, state: "cancelling", providerStopped: false });
    await expect(f.pools.deleteHostedPools(f.company.id)).rejects.toThrow("waiting for pipeline execution termination");
  });

  it.each([200, 409])("applies explicit task results through the normal run-authenticated API without bypassing HTTP %i", async status => {
    const f = await fixture();
    const [issue] = await db.insert(issues).values({
      companyId: f.company.id, title: "Assigned pipeline task", assigneeAgentId: f.agent.id, status: "in_progress",
    }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id }).where(eq(heartbeatRuns.id, f.run.id));
    const taskUpdate = { status: "done" as const, comment: "Completed the assigned task with verification evidence." };
    vi.spyOn(f.client, "submitPipeline").mockResolvedValue({ ...f.result, taskUpdate });
    vi.stubEnv("PAPERCLIP_API_URL", "https://paperclip.example.test");
    const request = vi.spyOn(remoteHttp, "guardedRemoteHttpFetch").mockResolvedValue(new Response(
      JSON.stringify(status === 200 ? { id: issue.id } : { error: "Completion approval is required." }), { status },
    ));
    if (status === 200) expect(await f.service.execute(f.ctx)).toMatchObject({ exitCode: 0 });
    else await expect(f.service.execute(f.ctx)).rejects.toThrow("HTTP 409");
    expect(request).toHaveBeenCalledWith(`https://paperclip.example.test/api/issues/${issue.id}`, expect.objectContaining({
      method: "PATCH", body: JSON.stringify(taskUpdate),
      headers: expect.objectContaining({
        Authorization: `Bearer ${f.ctx.authToken}`, "X-Paperclip-Run-Id": f.run.id,
      }),
    }), expect.anything());
    expect(f.ctx.onProviderStopped).toHaveBeenCalledOnce();
  });

  it("cancels the exact retained assignment after an aborted submission and requires a stop receipt", async () => {
    const f = await fixture();
    vi.spyOn(f.client, "submitPipeline").mockImplementation(async () => {
      f.controller.abort();
      throw new Error("Submission interrupted.");
    });
    const cancelled = { ...f.result, state: "cancelled" as const,
      taskUpdate: { status: "done" as const, comment: "A late result cannot complete a stopped task." } };
    const updateTask = vi.spyOn(remoteHttp, "guardedRemoteHttpFetch");
    const cancel = vi.spyOn(f.client, "cancelPipeline").mockResolvedValue(cancelled);
    expect(await f.service.execute(f.ctx)).toMatchObject({
      exitCode: 1, resultJson: { status: "cancelled", pipelineExecution: cancelled },
    });
    expect(cancel).toHaveBeenCalledWith(binding.id, f.run.id, expect.objectContaining({
      companyId: f.company.id, agentId: f.agent.id, promptHash: expect.stringMatching(/^[A-F0-9]{64}$/),
    }), expect.any(AbortSignal));
    expect(f.ctx.onProviderStopped).toHaveBeenCalledOnce();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("authenticates callback ownership, deduplicates results and preserves a cancelled heartbeat on late completion", async () => {
    const f = await fixture();
    vi.spyOn(f.client, "submitPipeline").mockResolvedValue({ ...f.result, state: "dispatch_unknown", providerStopped: false });
    await f.service.execute(f.ctx);
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, f.run.id));
    vi.spyOn(entra, "authenticateHostedWorkerProvider").mockResolvedValue(grant);
    const app = express().use(express.json()).use(agentPoolPairingRoutes(db)).use(errorHandler);
    const path = "/api/agent-pool/hosted/pipeline-results";
    await request(app).post(path).send({ ...f.result, companyId: randomUUID() }).expect(404);
    await request(app).post(path).send({ ...f.result, poolId: randomUUID() }).expect(403);
    await request(app).post(path).send(f.result).expect(204);
    await request(app).post(path).send(f.result).expect(204);
    await request(app).post(path).send({ ...f.result, summary: "Different summary" }).expect(409);
    const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
    expect(saved).toMatchObject({ status: "cancelled", resultJson: { pipelineExecution: f.result } });
    await terminalizeLegacyExecution({ db, run: saved, status: "cancelled", patch: {
      resultJson: { pipelineExecution: { ...f.result, state: "running", providerStopped: false } },
    } });
    const [settled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
    expect(settled).toMatchObject({ status: "cancelled", resultJson: { pipelineExecution: f.result } });
    await expect(f.service.acceptResult(f.result, { ...grant, audience: "api://another-provider" })).rejects.toThrow("does not own");
    expect(await db.select().from(agentPools).where(eq(agentPools.id, f.pool.id))).toHaveLength(1);
  });
});
