// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentPoolSettings } from "./AgentPoolSettings";
import { agentPoolsApi } from "../api/agent-pools";
import { agentPoolUIAdapter } from "../adapters/agent-pool";
import { defaultCreateValues } from "./agent-config-defaults";
import { HostedRepositorySelect } from "./HostedRepositorySelect";
import { CompanyAgentPools } from "../pages/CompanyAgentPools";
import { HostedHarnessSelect } from "./HostedHarnessSelect";
import { AgentPoolSelect, useAgentPoolSelection } from "./AgentPoolSelect";

let root: Root | undefined;
let client: QueryClient | undefined;
let container: HTMLDivElement;
let selectedCompanyId: string | null = "company";
const setBreadcrumbs = vi.fn();
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId, selectedCompany: { name: "Example" } }),
}));
vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs }),
}));
const devbox = { type: "devbox" as const, hostedApiUrl: null, hostedAudience: null, hostedPoolId: null };
const hosted = { ...devbox, type: "hosted" as const, id: "default-pool", companyId: "company", name: "default" };
beforeEach(() => {
  selectedCompanyId = "company";
  setBreadcrumbs.mockClear();
  vi.spyOn(agentPoolsApi, "status").mockResolvedValue({ activeWorkers: 1, provisioningWorkers: 1, isMock: false });
  vi.spyOn(agentPoolsApi, "repositories").mockResolvedValue([]);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  client?.clear();
  container?.remove();
  vi.restoreAllMocks();
});

async function mount(content: ReactNode = <AgentPoolSettings companyId="company" />) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => root!.render(
    <QueryClientProvider client={client!}>{content}</QueryClientProvider>,
  ));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}

async function input(label: string, text: string) {
  const field = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(text: string) {
  const button = [...container.querySelectorAll("button")].find((item) => item.textContent === text)!;
  await act(async () => button.click());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}

describe("AgentPool settings", () => {
  it("creates a pipeline pool from a provider-owned binding without worker pairing", async () => {
    const binding = { id: "fixed-binding", name: "Repository pipeline", repository: "repo", branch: "main" };
    const pipeline = { ...hosted, id: "pipeline-pool", name: "pipeline", type: "pipeline" as const, hostedPoolId: binding.id };
    vi.spyOn(agentPoolsApi, "list").mockResolvedValue([hosted]);
    vi.spyOn(agentPoolsApi, "workers").mockResolvedValue([]);
    vi.spyOn(agentPoolsApi, "pipelineBindings").mockResolvedValue([binding]);
    const create = vi.spyOn(agentPoolsApi, "create").mockResolvedValue(pipeline);
    await mount();
    const type = container.querySelector<HTMLSelectElement>('[aria-label="New pool type"]')!;
    await act(async () => { type.value = "pipeline"; type.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    const select = container.querySelector<HTMLSelectElement>('[aria-label="Pipeline binding"]')!;
    await act(async () => { select.value = binding.id; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await input("New pool name", "pipeline");
    vi.mocked(agentPoolsApi.list).mockResolvedValue([hosted, pipeline]);
    await click("Create pool");
    expect(create).toHaveBeenCalledWith("company", "pipeline", { type: "pipeline", hostedPoolId: binding.id });
    expect(container.querySelector('[aria-label="Worker name"]')).toBeNull();
    expect(container.textContent).toContain("The pipeline owns checkout and Git permissions");
  });

  it("uses provider labels and persists the harness in new agent setup without adding pools", async () => {
    vi.spyOn(agentPoolsApi, "list").mockResolvedValue([hosted]);
    const catalog = vi.spyOn(agentPoolsApi, "harnesses").mockResolvedValue([
      { id: "default", name: "default" }, { id: "provider-custom", name: "Provider supplied harness" },
    ]);
    let config: Record<string, unknown> = {};
    function Setup() {
      const selection = useAgentPoolSelection({
        companyId: "company", name: "default", onNameChange: vi.fn(), enabled: true,
      });
      config = selection.repositoryConfig;
      return <AgentPoolSelect selection={selection} />;
    }
    await mount(<Setup />);
    expect(catalog).toHaveBeenCalledWith("company", "default-pool");
    const field = container.querySelector<HTMLSelectElement>('[aria-label="Harness"]')!;
    expect([...field.options].map(option => option.text)).toEqual(["default", "Provider supplied harness"]);
    await act(async () => {
      field.value = "provider-custom";
      field.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(config.harness).toBe("provider-custom");
    expect(agentPoolUIAdapter.buildAdapterConfig({
      ...defaultCreateValues, adapterSchemaValues: { name: "default", harness: "provider-custom" },
    })).toMatchObject({ name: "default", harness: "provider-custom" });
  });

  it("keeps an unavailable saved harness visible and surfaces provider failures", async () => {
    vi.spyOn(agentPoolsApi, "list").mockResolvedValue([hosted]);
    vi.spyOn(agentPoolsApi, "harnesses").mockResolvedValue([{ id: "default", name: "default" }]);
    const change = vi.fn();
    await mount(<HostedHarnessSelect companyId="company" poolName="default" value="removed" onChange={change} />);
    expect(container.querySelector<HTMLSelectElement>('[aria-label="Harness"]')?.value).toBe("removed");
    expect(container.textContent).toContain("no longer available");
    expect(change).not.toHaveBeenCalled();
    vi.mocked(agentPoolsApi.harnesses).mockRejectedValue(new Error("Provider unavailable"));
    await act(async () => { await client!.invalidateQueries({ queryKey: ["agent-pools", "company", hosted.id, "harnesses"] }); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(container.textContent).toContain("Provider unavailable");
  });
  it("opens pool management on its own page and clears drafts when switching organizations", async () => {
    const list = vi.spyOn(agentPoolsApi, "list").mockResolvedValue([]);
    await mount(<CompanyAgentPools />);
    expect(container.querySelector("h1")?.textContent).toBe("Agent Pools");
    expect(list).toHaveBeenCalledWith("company");
    expect(setBreadcrumbs).toHaveBeenCalledWith([
      { label: "Example", href: "/dashboard" },
      { label: "Settings", href: "/company/settings" },
      { label: "Agent Pools" },
    ]);
    await input("New pool name", "unsaved-company-pool");
    selectedCompanyId = "other-company";
    await act(async () => root!.render(
      <QueryClientProvider client={client!}><CompanyAgentPools /></QueryClientProvider>,
    ));
    expect(list).toHaveBeenCalledWith("other-company");
    expect(container.querySelector<HTMLInputElement>('[aria-label="New pool name"]')?.value).toBe("");
  });

  it("requires an organization before loading the Agent Pools page", async () => {
    selectedCompanyId = null;
    const list = vi.spyOn(agentPoolsApi, "list").mockResolvedValue([]);
    await mount(<CompanyAgentPools />);
    expect(container.textContent).toContain("No organization selected.");
    expect(container.querySelector('[aria-label="New pool name"]')).toBeNull();
    expect(list).not.toHaveBeenCalled();
  });

  it("defaults the Hosted primary and lets every catalog repository be primary without duplicating references", async () => {
    vi.spyOn(agentPoolsApi, "list").mockResolvedValue([{
      ...hosted,
    }]);
    vi.spyOn(agentPoolsApi, "repositories").mockResolvedValue([
      { id: "main", name: "Main", branch: "main", isDefault: true },
      { id: "other", name: "Other", branch: "release", isDefault: false },
    ]);
    const onChange = vi.fn();
    await mount(<HostedRepositorySelect companyId="company" poolName="default" referenceIds={["other"]} onChange={onChange} />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    const primary = container.querySelector<HTMLSelectElement>('select[aria-label="Primary repository"]')!;
    expect(primary.value).toBe("main");
    expect(primary.options).toHaveLength(2);
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    await act(async () => {
      primary.value = "other";
      primary.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith("other", []);
  });

  it("creates a pool, pairs a worker, and dismisses the one-time token without persisting it in adapter config", async () => {
    const list = vi.spyOn(agentPoolsApi, "list").mockResolvedValue([hosted]);
    vi.spyOn(agentPoolsApi, "workers").mockResolvedValue([]);
    const newPool = { ...devbox, id: "new-pool", companyId: "company", name: "coding" };
    const create = vi.spyOn(agentPoolsApi, "create").mockImplementation(async () => {
      list.mockResolvedValue([hosted, newPool]);
      return newPool;
    });
    const pair = vi.spyOn(agentPoolsApi, "pair").mockResolvedValue({
      workerId: "worker-id", serverToken: "one-time-fixture", expiresAt: "2026-10-17T12:00:00Z",
    });
    await mount();
    await input("New pool name", "coding");
    await click("Create pool");
    expect(create).toHaveBeenCalledWith("company", "coding");
    expect(container.textContent).toContain("coding (Devbox)");
    await input("Worker name", "dev-machine");
    await click("Pair worker");
    expect(pair).toHaveBeenCalledWith("company", "new-pool", "dev-machine");
    expect(container.querySelector<HTMLInputElement>('[aria-label="Pairing token"]')?.value).toBe("one-time-fixture");
    expect(container.textContent).toContain("--worker-id worker-id");
    await click("Dismiss token");
    expect(container.querySelector('[aria-label="Pairing token"]')).toBeNull();
    expect(agentPoolUIAdapter.buildAdapterConfig({
      ...defaultCreateValues, adapterSchemaValues: { name: "coding" },
    })).toEqual({ name: "coding" });
  });

  it("shows Hosted capacity without type switching, provider fields, manual pairing, or backlog controls", async () => {
    vi.spyOn(agentPoolsApi, "list").mockResolvedValue([hosted]);
    vi.spyOn(agentPoolsApi, "workers").mockResolvedValue([]);
    await mount();
    expect(container.textContent).toContain("default (Hosted)");
    expect(container.textContent).toContain("built-in agent host");
    expect(container.textContent).toContain("1 active, 1 provisioning");
    expect(container.textContent).toContain("No active workers connected.");
    for (const label of ["Pool type", "Provider API URL", "Provider token audience", "Worker name", "Tasks waiting"]) {
      expect(container.querySelector(`[aria-label="${label}"]`)).toBeNull();
    }
    expect(container.textContent).not.toContain("Clear all existing worker pairings");
  });

  it("only offers worker revocation for the selected Devbox pool", async () => {
    const pool = { ...devbox, id: "devbox-pool", companyId: "company", name: "coding" };
    vi.spyOn(agentPoolsApi, "list").mockResolvedValue([hosted, pool]);
    vi.spyOn(agentPoolsApi, "workers").mockImplementation(async (_companyId, poolId) => [{
      id: `${poolId}-worker`, poolId, name: poolId === hosted.id ? "W01" : "devbox-worker",
      paired: true, revoked: false, status: "idle",
    }]);
    const revoke = vi.spyOn(agentPoolsApi, "revoke").mockResolvedValue(undefined);
    await mount();
    expect(container.textContent).toContain("W01: idle");
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Revoke")).toBe(false);
    const selected = container.querySelector<HTMLSelectElement>('[aria-label="Agent pool"]')!;
    await act(async () => {
      selected.value = pool.id;
      selected.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(container.textContent).toContain("devbox-worker: idle");
    await click("Revoke");
    expect(revoke).toHaveBeenCalledWith("company", pool.id, `${pool.id}-worker`);
    await act(async () => {
      selected.value = hosted.id;
      selected.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(container.textContent).toContain("W01: idle");
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Revoke")).toBe(false);
  });

  it("confirms pool deletion, supports cancel, clears pairing data and returns to the default pool", async () => {
    const pool = { ...devbox, id: "devbox-pool", companyId: "company", name: "coding" };
    const list = vi.spyOn(agentPoolsApi, "list").mockResolvedValue([hosted, pool]);
    vi.spyOn(agentPoolsApi, "workers").mockResolvedValue([]);
    vi.spyOn(agentPoolsApi, "pair").mockResolvedValue({
      workerId: "worker", serverToken: "private-pairing", expiresAt: "2026-10-17T12:00:00Z",
    });
    const remove = vi.spyOn(agentPoolsApi, "remove").mockImplementation(async () => {
      list.mockResolvedValue([hosted]);
    });
    await mount();
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Delete pool")).toBe(false);
    const selected = container.querySelector<HTMLSelectElement>('[aria-label="Agent pool"]')!;
    await act(async () => {
      selected.value = pool.id;
      selected.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await input("Worker name", "worker");
    await click("Pair worker");
    await click("Delete pool");
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Delete pool "coding"?');
    expect(remove).not.toHaveBeenCalled();
    const dialogButton = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')]
      .find(button => button.textContent === text)!;
    await act(async () => dialogButton("Cancel").click());
    expect(remove).not.toHaveBeenCalled();
    await click("Delete pool");
    await act(async () => dialogButton("Delete pool permanently").click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    expect(remove).toHaveBeenCalledExactlyOnceWith("company", pool.id);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.querySelector<HTMLSelectElement>('[aria-label="Agent pool"]')?.value).toBe(hosted.id);
    expect(container.querySelector('[aria-label="Pairing token"]')).toBeNull();
    expect(container.textContent).not.toContain("coding (Devbox)");
  });

  it("keeps the deletion dialog and pool visible on failure, disabling duplicate requests while pending", async () => {
    const pool = { ...devbox, id: "devbox-pool", companyId: "company", name: "coding" };
    vi.spyOn(agentPoolsApi, "list").mockResolvedValue([pool]);
    vi.spyOn(agentPoolsApi, "workers").mockResolvedValue([]);
    let reject: (error: Error) => void = () => { throw new Error("Deletion was not started"); };
    const remove = vi.spyOn(agentPoolsApi, "remove").mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    await mount();
    const selected = container.querySelector<HTMLSelectElement>('[aria-label="Agent pool"]')!;
    await act(async () => {
      selected.value = pool.id;
      selected.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click("Delete pool");
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')]
      .find(button => button.textContent === "Delete pool permanently")!;
    await act(async () => confirm.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(confirm.disabled).toBe(true);
    await act(async () => confirm.click());
    expect(remove).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error("Agents still use this pool. Move them first.")));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(document.querySelector('[role="alertdialog"] [role="alert"]')?.textContent).toContain("Agents still use");
    expect(confirm.disabled).toBe(false);
    expect(selected.value).toBe(pool.id);
  });

  it("defaults to active workers and filters disconnected, reconnecting, unpaired, and revoked workers", async () => {
    vi.spyOn(agentPoolsApi, "list").mockResolvedValue([hosted]);
    const worker = { poolId: hosted.id, paired: true, revoked: false };
    vi.spyOn(agentPoolsApi, "workers").mockResolvedValue([
      { ...worker, id: "idle", name: "connected-idle", status: "idle" },
      { ...worker, id: "busy", name: "connected-busy", status: "busy" },
      { ...worker, id: "offline", name: "disconnected-offline", status: "offline" },
      { ...worker, id: "reconnecting", name: "disconnected-reconnecting", status: "reconnecting" },
      { ...worker, id: "pending", name: "unpaired-worker", status: "offline", paired: false },
      { ...worker, id: "revoked", name: "revoked-worker", status: "busy", revoked: true },
    ]);
    await mount();
    const filter = container.querySelector<HTMLSelectElement>('[aria-label="Worker filter"]')!;
    expect(filter.value).toBe("active");
    expect(container.textContent).toContain("connected-idle:");
    expect(container.textContent).toContain("connected-busy:");
    expect(container.textContent).not.toContain("disconnected-offline:");
    expect(container.textContent).not.toContain("disconnected-reconnecting:");
    expect(container.textContent).not.toContain("unpaired-worker:");
    expect(container.textContent).not.toContain("revoked-worker:");
    for (const value of ["disconnected", "revoked", "all"]) {
      await act(async () => {
        filter.value = value;
        filter.dispatchEvent(new Event("change", { bubbles: true }));
      });
      if (value !== "revoked") {
        expect(container.textContent).toContain("disconnected-offline:");
        expect(container.textContent).toContain("disconnected-reconnecting:");
        expect(container.textContent).toContain("unpaired-worker:");
      } else {
        expect(container.textContent).not.toContain("disconnected-offline:");
      }
      if (value !== "disconnected") expect(container.textContent).toContain("revoked-worker:");
      else expect(container.textContent).not.toContain("revoked-worker:");
      if (value === "all") expect(container.textContent).toContain("connected-idle:");
      else expect(container.textContent).not.toContain("connected-idle:");
      expect([...container.querySelectorAll("button")].some(button => button.textContent === "Revoke")).toBe(false);
    }
  });

  it("surfaces a built-in host failure and retries without a settings form", async () => {
    vi.spyOn(agentPoolsApi, "list").mockResolvedValue([hosted]);
    vi.spyOn(agentPoolsApi, "workers").mockResolvedValue([]);
    vi.mocked(agentPoolsApi.status).mockRejectedValueOnce(new Error("Built-in agent host unavailable"));
    await mount();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Built-in agent host unavailable");
    await click("Retry Hosted connection");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain("1 active, 1 provisioning");
  });

  it("shows failed pool loading rather than implying an empty successful inventory", async () => {
    vi.spyOn(agentPoolsApi, "list").mockRejectedValue(new Error("Company access denied"));
    await mount();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Company access denied");
  });
});
