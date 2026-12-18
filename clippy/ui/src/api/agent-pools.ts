import type { AgentPool, AgentPoolWorker, AgentPoolPairing, HostedWorkerRepository,
  HostedWorkerStatus, HostedWorkerHarness, AgentGitHubLoginStatus, AgentPoolGitIdentity,
  AgentPoolWorkerDetails, CreateAgentPoolWorkerInstruction, Issue, HostedPipelineBinding } from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${companyId}/agent-pools`;
export const agentPoolsApi = {
  githubLogin: (companyId: string, agentId: string) =>
    api.get<AgentGitHubLoginStatus>(`/companies/${companyId}/agents/${agentId}/github-login`),
  startGitHubLogin: (companyId: string, agentId: string) =>
    api.post<AgentGitHubLoginStatus>(`/companies/${companyId}/agents/${agentId}/github-login`, {}),
  pollGitHubLogin: (companyId: string, agentId: string) =>
    api.post<AgentGitHubLoginStatus>(`/companies/${companyId}/agents/${agentId}/github-login/poll`, {}),
  updateGitIdentity: (companyId: string, agentId: string, identity: AgentPoolGitIdentity) =>
    api.put<AgentGitHubLoginStatus>(`/companies/${companyId}/agents/${agentId}/github-login/git-identity`, identity),
  list: (companyId: string) => api.get<AgentPool[]>(base(companyId)),
  create: (companyId: string, name: string, options?: { type: "pipeline"; hostedPoolId: string }) =>
    api.post<AgentPool>(base(companyId), { name, ...options }),
  pipelineBindings: (companyId: string) => api.get<HostedPipelineBinding[]>(`${base(companyId)}/pipeline-bindings`),
  remove: (companyId: string, poolId: string) => api.delete<void>(`${base(companyId)}/${poolId}`),
  status: (companyId: string, poolId: string) =>
    api.get<HostedWorkerStatus>(`${base(companyId)}/${poolId}/status`),
  repositories: (companyId: string, poolId: string) =>
    api.get<HostedWorkerRepository[]>(`${base(companyId)}/${poolId}/repos`),
  harnesses: (companyId: string, poolId: string) =>
    api.get<HostedWorkerHarness[]>(`${base(companyId)}/${poolId}/harnesses`),
  workers: (companyId: string, poolId: string) =>
    api.get<AgentPoolWorker[]>(`${base(companyId)}/${poolId}/workers`),
  worker: (companyId: string, poolId: string, workerId: string) =>
    api.get<AgentPoolWorkerDetails>(`${base(companyId)}/${poolId}/workers/${workerId}`),
  instruct: (companyId: string, poolId: string, workerId: string, instruction: CreateAgentPoolWorkerInstruction) =>
    api.post<Issue>(`${base(companyId)}/${poolId}/workers/${workerId}/instructions`, instruction),
  pair: (companyId: string, poolId: string, name: string) =>
    api.post<AgentPoolPairing>(`${base(companyId)}/${poolId}/workers`, { name }),
  revoke: (companyId: string, poolId: string, workerId: string) =>
    api.delete<void>(`${base(companyId)}/${poolId}/workers/${workerId}`),
};
