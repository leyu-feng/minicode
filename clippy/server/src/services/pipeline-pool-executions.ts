import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { agentPools, heartbeatRuns, type Db } from "@paperclipai/db";
import {
  agentPoolInstructionsSchema, hostedPipelineAssignmentSchema, hostedPipelineExecutionSchema, hostedPipelineCancellationSchema,
  type HostedPipelineExecution, type HostedPipelineAssignment,
} from "@paperclipai/shared";
import type { AdapterExecutionContext, AdapterExecutionResult } from "../adapters/types.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { defaultHostedWorkerConfig, hostedWorkerClient } from "./hosted-worker-client.js";
import type { HostedWorkerProviderGrant } from "./entra-hosted-workers.js";
import { prInspectorService } from "./pr-inspector.js";
import { parseObject } from "../adapters/utils.js";
import { paperclipApiBaseUrl } from "./heartbeat/run-preparation.js";
import { guardedRemoteHttpFetch } from "./remote-http-fetch.js";
import { readBoundedResponse } from "./native-runtime/runner-api-client.js";

const terminal = (execution: HostedPipelineExecution) => ["succeeded", "failed", "cancelled"].includes(execution.state);

function provider() {
  const config = defaultHostedWorkerConfig();
  if (!config) throw conflict("The built-in execution provider is not configured.");
  return { config, client: hostedWorkerClient(config) };
}

export function pipelineAssignment(ctx: AdapterExecutionContext): HostedPipelineAssignment {
  const instructions = ctx.context.paperclipAgentInstructions == null ? null
    : agentPoolInstructionsSchema.parse(ctx.context.paperclipAgentInstructions);
  const task = ctx.context.paperclipTaskMarkdown ?? ctx.context.prompt ?? ctx.context.message;
  if (typeof task !== "string" || !task.trim()) throw badRequest("Pipeline execution requires a task instruction snapshot.");
  return hostedPipelineAssignmentSchema.parse({
    companyId: ctx.agent.companyId, agentId: ctx.agent.id,
    prompt: [
      instructions ? `Managed agent instructions (revision ${instructions.revisionId}, SHA256 ${instructions.contentSha256}):\n${instructions.content}` : null,
      task,
      ctx.executionContinuation ? `Execution continuation:\n${JSON.stringify(ctx.executionContinuation)}` : null,
    ].filter(Boolean).join("\n\n"),
  });
}

export function pipelinePoolExecutionService(db: Db) {
  async function save(input: HostedPipelineExecution) {
    const execution = hostedPipelineExecutionSchema.parse(input);
    return db.transaction(async tx => {
      const [run] = await tx.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, execution.runId), eq(heartbeatRuns.companyId, execution.companyId),
        eq(heartbeatRuns.agentId, execution.agentId),
      )).for("update");
      if (!run) throw notFound("Pipeline execution run not found.");
      const retained = hostedPipelineExecutionSchema.safeParse(run.resultJson?.pipelineExecution);
      if (!retained.success || retained.data.poolId !== execution.poolId)
        throw forbidden("The provider result does not match the admitted pipeline binding.");
      if (terminal(retained.data)) {
        if (terminal(execution) && JSON.stringify(retained.data) !== JSON.stringify(execution))
          throw conflict("A different terminal pipeline result is already recorded.");
        return retained.data;
      }
      await tx.update(heartbeatRuns).set({
        resultJson: { ...run.resultJson, pipelineExecution: execution }, externalRunId: execution.jobId, updatedAt: new Date(),
      }).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId)));
      return execution;
    });
  }

  async function acceptResult(input: HostedPipelineExecution, grant: HostedWorkerProviderGrant) {
    const { config } = provider();
    if (config.apiUrl.replace(/\/+$/, "") !== grant.apiUrl.replace(/\/+$/, "") || config.audience !== grant.audience)
      throw forbidden("The calling provider does not own this pipeline execution.");
    const execution = hostedPipelineExecutionSchema.parse(input);
    if (!terminal(execution)) throw badRequest("Pipeline callbacks must contain a stopped, terminal execution.");
    // Saving a late report never changes a cancelled/failed heartbeat to success.
    // Its external result remains inspectable without replaying the assignment.
    return save(execution);
  }

  async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult | null> {
    const [pool] = await db.select().from(agentPools).where(and(
      eq(agentPools.companyId, ctx.agent.companyId), eq(agentPools.name, String(ctx.config.name ?? "default")),
    ));
    if (pool?.type !== "pipeline") return null;
    if (ctx.config.harness && ctx.config.harness !== "default")
      throw badRequest("Pipeline pools use the pipeline's configured harness.");
    if (ctx.config.primaryRepositoryId || (Array.isArray(ctx.config.referenceRepositoryIds) && ctx.config.referenceRepositoryIds.length)
      || ctx.config.targetWorkerId) throw badRequest("The pipeline controls its repository and compute; worker and repository overrides are not supported.");
    const policy = await prInspectorService(db).assignmentPolicy(ctx.agent.companyId, ctx.agent.id);
    if (policy.isInspector) throw conflict("The PR Inspector requires the default Devbox harness.");
    if (!pool.hostedPoolId) throw conflict("The pipeline pool has no fixed provider binding.");
    const { client } = provider();
    await ctx.onCancellationReady?.();
    ctx.signal?.throwIfAborted();
    const assignment = pipelineAssignment(ctx);
    const cancellation = hostedPipelineCancellationSchema.parse({
      companyId: assignment.companyId, agentId: assignment.agentId,
      promptHash: createHash("sha256").update(assignment.prompt).digest("hex").toUpperCase(),
    });
    const initial: HostedPipelineExecution = {
      runId: ctx.runId, poolId: pool.hostedPoolId, companyId: ctx.agent.companyId, agentId: ctx.agent.id,
      state: "dispatching", jobId: null, summary: null, providerStopped: false,
    };
    const pinned = await db.update(heartbeatRuns).set({
      resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({
        pipelineExecution: initial, pipelineCancellation: cancellation,
      })}::jsonb`,
    }).where(and(eq(heartbeatRuns.id, ctx.runId), eq(heartbeatRuns.companyId, ctx.agent.companyId),
      eq(heartbeatRuns.agentId, ctx.agent.id), eq(heartbeatRuns.status, "running"),
      sql`${heartbeatRuns.resultJson}->'pipelineExecution' is null`,
    )).returning({ id: heartbeatRuns.id });
    if (!pinned.length) throw conflict("The pipeline assignment is stopped or has already crossed its dispatch boundary.");
    let execution = initial;
    let cancellationSent = false;
    let stopDeadline = 0;
    try {
      ctx.signal?.throwIfAborted();
      ctx.onDispatch?.();
      execution = await save(await client.submitPipeline(pool.hostedPoolId, ctx.runId, assignment, ctx.signal));
      for (;;) {
        if (terminal(execution)) break;
        if (ctx.signal?.aborted) {
          stopDeadline ||= Date.now() + 120_000;
          if (Date.now() >= stopDeadline) throw new Error("Pipeline cancellation has not been confirmed; the execution is held for reconciliation.");
          if (!cancellationSent) {
            execution = await save(await client.cancelPipeline(pool.hostedPoolId, ctx.runId, cancellation, AbortSignal.timeout(90_000)));
            cancellationSent = true;
            continue;
          }
        } else if (execution.state === "dispatch_unknown") {
          throw new Error(execution.summary ?? "Pipeline dispatch is unconfirmed; automatic replay is blocked.");
        }
        await delay(2_000);
        execution = await save(await client.pipelineExecution(pool.hostedPoolId, ctx.runId, ctx.agent.companyId,
          AbortSignal.timeout(90_000)));
      }
    } catch (error) {
      if (ctx.signal?.aborted && !cancellationSent) {
        execution = await save(await client.cancelPipeline(pool.hostedPoolId, ctx.runId, cancellation, AbortSignal.timeout(90_000)));
        cancellationSent = true;
        while (!execution.providerStopped && Date.now() < (stopDeadline ||= Date.now() + 120_000)) {
          await delay(2_000);
          execution = await save(await client.pipelineExecution(pool.hostedPoolId, ctx.runId, ctx.agent.companyId,
            AbortSignal.timeout(90_000)));
        }
      }
      if (!terminal(execution)) {
        const message = error instanceof Error ? error.message : "Pipeline execution could not be confirmed.";
        await ctx.onLog("stderr", `${message}\nThe provider retains the execution; no replacement job was submitted.\n`);
        return { exitCode: 1, signal: null, timedOut: false, errorCode: "pipeline_execution_unconfirmed", errorMessage: message,
          resultJson: { pipelineExecution: execution, pipelineCancellation: cancellation } };
      }
    }
    await ctx.onProviderStopped?.();
    if (execution.taskUpdate && execution.state !== "cancelled" && !ctx.signal?.aborted) {
      if (!ctx.authToken) throw conflict("The pipeline task result cannot be applied without run authentication.");
      const [run] = await db.select({ issueId: heartbeatRuns.issueId }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, ctx.runId), eq(heartbeatRuns.companyId, ctx.agent.companyId),
        eq(heartbeatRuns.agentId, ctx.agent.id),
      ));
      if (!run?.issueId) throw conflict("The pipeline result has no assigned task to update.");
      const url = new URL(`/api/issues/${run.issueId}`, paperclipApiBaseUrl());
      const response = await guardedRemoteHttpFetch(url.toString(), {
        method: "PATCH", redirect: "error",
        headers: {
          Authorization: `Bearer ${ctx.authToken}`, "X-Paperclip-Run-Id": ctx.runId, "Content-Type": "application/json",
        },
        body: JSON.stringify(execution.taskUpdate),
        signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      }, {
        allowPrivateNetwork: true, error: message => new Error(`Pipeline task result: ${message}`),
      });
      if (!response.ok) {
        const detail = (await readBoundedResponse(response, 16_384)).toString("utf8");
        throw conflict(`Paperclip rejected the pipeline task update (HTTP ${response.status}): ${detail}`);
      }
      await response.body?.cancel();
    }
    if (execution.summary) await ctx.onLog("stdout", `${execution.summary}\n`);
    return {
      exitCode: execution.state === "succeeded" ? 0 : 1, signal: null, timedOut: false,
      summary: execution.summary, provider: "hosted_pipeline", costStatus: "unpriced",
      ...(execution.state === "failed" ? { errorCode: "pipeline_execution_failed", errorMessage: execution.summary } : {}),
      resultJson: {
        pipelineExecution: execution,
        ...(ctx.signal?.aborted ? { executionCancellation: {
          state: "acknowledged", acknowledgedAt: new Date().toISOString(),
        } } : {}),
        ...(execution.state === "cancelled" ? { status: "cancelled" } : {}),
      },
    };
  }

  async function cancelRetained(runId: string, companyId: string) {
    const [run] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId)));
    const execution = hostedPipelineExecutionSchema.safeParse(run?.resultJson?.pipelineExecution);
    if (!execution.success) {
      if (run?.resultJson?.pipelineExecution != null)
        throw conflict("The retained pipeline receipt is invalid; provider termination cannot be confirmed.");
      return null;
    }
    if (execution.data.providerStopped) return execution.data;
    const cancellation = hostedPipelineCancellationSchema.parse(parseObject(run?.resultJson?.pipelineCancellation));
    const { client } = provider();
    return save(await client.cancelPipeline(execution.data.poolId, runId, cancellation, AbortSignal.timeout(90_000)));
  }

  return { execute, acceptResult, cancelRetained };
}
