import { api } from "@/lib/api/client";

export type DashboardAssistantFolder = {
  id: string;
  name: string;
  assistantCount: number;
  createdAt: string;
  updatedAt: string;
};

export async function listAssistantFolders(signal?: AbortSignal): Promise<DashboardAssistantFolder[]> {
  return api.get<DashboardAssistantFolder[]>("/assistant-folders", signal ? { signal } : {});
}

export async function createAssistantFolder(name: string): Promise<DashboardAssistantFolder> {
  return api.post<DashboardAssistantFolder>("/assistant-folders", { name });
}

export async function renameAssistantFolder(id: string, name: string): Promise<DashboardAssistantFolder> {
  return api.patch<DashboardAssistantFolder>(`/assistant-folders/${encodeURIComponent(id)}`, { name });
}

export async function deleteAssistantFolder(id: string): Promise<void> {
  await api.delete<void>(`/assistant-folders/${encodeURIComponent(id)}`);
}
