import type { SavedProject as SharedSavedProject } from "../../../shared/project-validation";
import { type CreativeSession } from "../../../shared/session";

export type SavedProject = {
  id: string;
  title: string;
  titleKey?: SharedSavedProject["titleKey"];
  templateId?: string;
  createdAt?: number;
  openedAt?: number;
  trashedAt?: number;
};
type Job = { id: string; state: "pending" | "running" | "completed" | "failed"; error?: string };
export type WorkspaceStatus = {
  revision: string;
  projectId: string;
  projectTitle: string;
  exportJob: Job | null;
  sessionId?: string;
  historyRestoreError?: { requestId: string; message: string } | null;
};
export type ProjectCatalog = {
  activeId: string;
  projects: SavedProject[];
  trashedProjects?: SavedProject[];
  sessions?: CreativeSession[];
  activeSessionId?: string;
};

export type MotionApiRequestInit = RequestInit & {
  suppressAuthRecovery?: boolean;
  /** Project transitions must persist the pending intent before notifying the host. */
  deferUnauthorized?: boolean;
};
