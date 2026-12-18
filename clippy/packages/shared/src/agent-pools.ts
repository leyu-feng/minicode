import { z } from "zod";
import { createIssueInputSchema } from "./validators/issue.js";

export const createAgentPoolWorkerInstructionSchema = createIssueInputSchema.pick({
  title: true, description: true, assigneeAgentId: true, idempotencyKey: true,
  projectId: true, goalId: true, parentId: true, priority: true, workMode: true,
}).extend({
  description: z.string().trim().min(1).max(200000),
  assigneeAgentId: z.string().uuid(),
  idempotencyKey: z.string().uuid(),
}).strict();
export type CreateAgentPoolWorkerInstruction = z.input<typeof createAgentPoolWorkerInstructionSchema>;

export const AGENT_POOL_PROTOCOL_VERSION = 1;
export const AGENT_POOL_INLINE_INSTRUCTIONS = "inline_instructions_v1";
export const AGENT_POOL_FRAME_512K = "task_frame_512k_v1";
export const AGENT_POOL_SKILL_BUNDLE = "skill_bundle_v1";
export const AGENT_POOL_HOSTED_REPOSITORIES = "hosted_repositories_v1";
export const AGENT_POOL_HOSTED_WORKSPACE = "hosted_workspace_v2";
export const AGENT_POOL_GITHUB_CREDENTIAL = "github_credential_v1";
export const AGENT_POOL_GIT_IDENTITY = "git_identity_v1";
export const AGENT_POOL_PR_INSPECTOR = "pr_inspector_v1";
export const AGENT_POOL_PR_REVISION = "pr_inspection_revision_v1";
export const agentPoolPrPolicySchema = z.object({
  inspectorAgentId: z.string().uuid().nullable(),
  isInspector: z.boolean(),
}).strict();
export type AgentPoolPrPolicy = z.infer<typeof agentPoolPrPolicySchema>;
export const agentPoolGitIdentitySchema = z.object({
  name: z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f<>]+$/),
  email: z.string().trim().max(254).email().regex(/^[^\x00-\x20\x7f<>]+$/),
}).strict();
export type AgentPoolGitIdentity = z.infer<typeof agentPoolGitIdentitySchema>;
export const AGENT_POOL_CLAUDECODE_DEFAULT_MODEL = "claude-sonnet-5";
export const agentPoolRequiresGitHubLogin = (harness: unknown) =>
  harness === "claudecode" || harness === "copilotcli";
export const agentPoolHarnessModelSchema = z.string().trim().min(1).max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
export const agentPoolGitHubCredentialSchema = z.object({
  accessToken: z.string().min(1).max(8192),
  expiresAt: z.string().datetime(),
  agentId: z.string().min(1),
  companyId: z.string().min(1),
  runId: z.string().min(1),
}).strict();
export type AgentPoolGitHubCredential = z.infer<typeof agentPoolGitHubCredentialSchema>;
export interface AgentGitHubLoginStatus {
  state: "required" | "pending" | "connected" | "expired" | "denied" | "failed";
  message: string;
  userCode?: string;
  verificationUri?: string;
  expiresAt?: string;
  account?: { id: number; login: string };
  signedInAt?: string;
  refreshExpiresAt?: string;
  pollAfterSeconds?: number;
  gitIdentity?: AgentPoolGitIdentity;
}
export const agentPoolHarnessIdSchema = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/);
export const hostedWorkerHarnessesSchema = z.array(z.object({
  id: agentPoolHarnessIdSchema,
  name: z.string().min(1).max(100),
})).min(1).max(24).refine(harnesses =>
  new Set(harnesses.map(harness => harness.id)).size === harnesses.length
  && harnesses.some(harness => harness.id === "default"),
  "The provider must supply unique harness IDs including default.");
export type HostedWorkerHarness = z.infer<typeof hostedWorkerHarnessesSchema>[number];

export const agentPoolHelloSchema = z.object({
  type: z.literal("hello"),
  protocolVersion: z.literal(AGENT_POOL_PROTOCOL_VERSION).default(AGENT_POOL_PROTOCOL_VERSION),
  instanceId: z.string().uuid(),
  runId: z.string().max(100).nullable(),
  capabilities: z.array(z.string().min(1).max(100)).max(32).default([]),
});

export const agentPoolInstructionsSchema = z.object({
  version: z.literal(1),
  format: z.literal("markdown"),
  content: z.string(),
  revisionId: z.string().min(1).max(200),
  contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export type AgentPoolInstructions = z.infer<typeof agentPoolInstructionsSchema>;

export const agentPoolSkillsSchema = z.object({
  version: z.literal(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  url: z.string().regex(/^\/api\/agent-pool\/skills\/[a-f0-9]{64}\.zip$/),
  files: z.array(z.object({
    path: z.string().min(1).max(240).refine(value =>
      !/[\\:\x00-\x1f]/.test(value) && value.split("/").every(part => part && part !== "." && part !== "..")),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })).min(1).max(256),
});

export type AgentPoolSkills = z.infer<typeof agentPoolSkillsSchema>;

export const agentPoolTaskSchema = z.object({
  type: z.literal("task"),
  protocolVersion: z.literal(AGENT_POOL_PROTOCOL_VERSION),
  runId: z.string(),
  harness: agentPoolHarnessIdSchema.default("default"),
  agent: z.object({ id: z.string(), name: z.string(), companyId: z.string().min(1) }),
  instructions: agentPoolInstructionsSchema.nullable(),
  skills: agentPoolSkillsSchema,
  context: z.record(z.string(), z.unknown()),
  continuation: z.unknown().nullable(),
  runtimeTools: z.unknown().nullable(),
  authToken: z.string().nullable(),
  githubCredential: agentPoolGitHubCredentialSchema.optional(),
  gitIdentity: agentPoolGitIdentitySchema.optional(),
  prPolicy: agentPoolPrPolicySchema.optional(),
  harnessModel: agentPoolHarnessModelSchema.optional(),
  repositories: z.union([z.object({
    primary: z.object({ id: z.string(), name: z.string(), branch: z.string() }),
    references: z.array(z.object({ id: z.string(), name: z.string(), branch: z.string() })),
  }), z.object({
    mode: z.literal("all_repositories"),
    repositories: z.array(z.object({
      id: z.string(), name: z.string(), branch: z.string(), readOnly: z.boolean(), supervisory: z.boolean().optional(),
    })).min(1).max(101),
  })]).optional(),
});

export type AgentPoolTask = z.infer<typeof agentPoolTaskSchema>;

export const agentPoolNameSchema = z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/);
export const createAgentPoolSchema = z.object({
  name: agentPoolNameSchema,
  type: z.enum(["devbox", "pipeline"]).default("devbox"),
  hostedPoolId: z.string().uuid().optional(),
}).strict().refine(value => (value.type === "pipeline") === Boolean(value.hostedPoolId),
  "Pipeline pools require a fixed provider binding; Devbox pools do not accept one.");
export const hostedPipelineBindingsSchema = z.array(z.object({
  id: z.string().uuid(), name: z.string().min(1), repository: z.string().min(1), branch: z.string().min(1),
})).max(1000);
export type HostedPipelineBinding = z.infer<typeof hostedPipelineBindingsSchema>[number];
export const hostedPipelineExecutionSchema = z.object({
  runId: z.string().uuid(), poolId: z.string().uuid(), companyId: z.string().uuid(), agentId: z.string().uuid(),
  state: z.enum(["dispatching", "dispatch_unknown", "running", "cancelling", "awaiting_result", "succeeded", "failed", "cancelled"]),
  jobId: z.string().uuid().nullable(), summary: z.string().max(64000).nullable(), providerStopped: z.boolean(),
  taskUpdate: z.object({
    status: z.enum(["done", "in_review", "blocked"]), comment: z.string().trim().min(1).max(64000),
  }).strict().nullable().optional(),
}).strict().refine(value => !["succeeded", "failed", "cancelled"].includes(value.state) || value.providerStopped,
  "A terminal pipeline result requires confirmed provider termination.");
export type HostedPipelineExecution = z.infer<typeof hostedPipelineExecutionSchema>;
export const hostedPipelineAssignmentSchema = z.object({
  companyId: z.string().uuid(), agentId: z.string().uuid(), prompt: z.string().trim().min(1).max(250000),
}).strict();
export type HostedPipelineAssignment = z.infer<typeof hostedPipelineAssignmentSchema>;
export const hostedPipelineCancellationSchema = z.object({
  companyId: z.string().uuid(), agentId: z.string().uuid(), promptHash: z.string().regex(/^[A-F0-9]{64}$/),
}).strict();
export type HostedPipelineCancellation = z.infer<typeof hostedPipelineCancellationSchema>;
export const hostedWorkerConfigSchema = z.object({
  apiUrl: z.string().url().refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
      && url.pathname.replace(/\/+$/, "").endsWith("/v1/hosted-worker");
  }, "Use an HTTPS URL ending in /v1/hosted-worker, without credentials, a query or a fragment."),
  audience: z.string().trim().min(1).max(500).regex(/^\S+$/),
});
export const hostedWorkerStatusSchema = z.object({
  activeWorkers: z.number().int().nonnegative(),
  provisioningWorkers: z.number().int().nonnegative(),
  isMock: z.boolean(),
  sharedFleet: z.boolean().optional(),
});
export const hostedWorkerRepositorySchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  branch: z.string().min(1).max(200),
  isDefault: z.boolean(),
  readOnly: z.boolean().optional(),
  supervisory: z.boolean().optional(),
  workspaceMode: z.literal("all_repositories").optional(),
});
export const hostedWorkerRepositoriesSchema = z.array(hostedWorkerRepositorySchema).min(1).max(1000)
  .refine((repos) => new Set(repos.map((repo) => repo.id)).size === repos.length
    && (repos.every(repo => repo.workspaceMode === "all_repositories")
      ? repos.every(repo => typeof repo.readOnly === "boolean" && (!repo.supervisory || repo.readOnly))
        && repos.filter(repo => repo.supervisory === true).length === 1
      : repos.every(repo => repo.workspaceMode === undefined) && repos.filter(repo => repo.isDefault).length === 1),
  "The provider must return a consistent all-repository workspace with exactly one read-only supervisory repository, or a legacy catalog with exactly one default.");
export const hostedWorkerDemandSchema = z.object({ itemsWaiting: z.number().int().min(0).max(2147483646) });
export const hostedAgentRepositoriesSchema = z.object({
  primaryRepositoryId: z.string().min(1).max(200).optional(),
  referenceRepositoryIds: z.array(z.string().min(1).max(200)).max(100).default([]),
}).refine((value) => new Set(value.referenceRepositoryIds).size === value.referenceRepositoryIds.length
  && !value.referenceRepositoryIds.includes(value.primaryRepositoryId ?? ""),
"Primary and reference repositories must be distinct.");
export type HostedWorkerConfig = z.infer<typeof hostedWorkerConfigSchema>;
export type HostedWorkerStatus = z.infer<typeof hostedWorkerStatusSchema>;
export type HostedWorkerRepository = z.infer<typeof hostedWorkerRepositorySchema>;
export const createAgentPoolWorkerSchema = z.object({ name: z.string().trim().min(1).max(100) });
export const pairAgentPoolWorkerSchema = z.object({
  workerId: z.string().uuid(),
  serverToken: z.string().min(32).max(128),
  clientToken: z.string().regex(/^[a-f0-9]{64}$/),
});

export const hostedAgentPoolWorkerSchema = z.object({
  companyId: z.string().uuid(),
  poolId: z.string().uuid(),
  poolName: agentPoolNameSchema,
  workerId: z.string().uuid(),
  clientToken: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  executionId: z.string().uuid().optional(),
  generation: z.string().uuid().optional(),
  activationVersion: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict().refine(input => Boolean(input.executionId) === Boolean(input.generation),
  "Shared Hosted workers require both executionId and generation.");

export const hostedAgentPoolSlotsSchema = z.object({
  companyId: z.string().uuid(),
  poolId: z.string().uuid(),
  poolName: agentPoolNameSchema,
  slots: z.array(z.object({ workerId: z.string().uuid(), name: z.string().trim().min(1).max(200) }).strict())
    .min(1).max(1000).refine(slots => new Set(slots.map(slot => slot.workerId)).size === slots.length
      && new Set(slots.map(slot => slot.name)).size === slots.length, "Worker slot IDs and names must be unique."),
}).strict();

export interface AgentPool {
  id: string;
  companyId: string;
  name: string;
  type: "devbox" | "hosted" | "pipeline";
  hostedApiUrl: string | null;
  hostedAudience: string | null;
  hostedPoolId: string | null;
}

export interface AgentPoolWorker {
  id: string;
  poolId: string;
  name: string;
  paired: boolean;
  revoked: boolean;
  status: "offline" | "idle" | "busy" | "reconnecting";
}

export interface AgentPoolWorkerDetails extends AgentPoolWorker {
  connection: {
    instanceId: string;
    capabilities: string[];
  } | null;
}

export interface AgentPoolPairing {
  workerId: string;
  serverToken: string;
  expiresAt: string;
}
