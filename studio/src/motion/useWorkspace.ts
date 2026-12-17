import {
  mountedServiceSession,
  retryServiceRead,
  serviceReadsPaused,
} from "./runtime/diagnosticRequests";
export type * from "./workspaceTypes";
import {
  type SavedProject,
  type WorkspaceStatus,
  type ProjectCatalog,
  type MotionApiRequestInit,
} from "./workspaceTypes";
import { motionApiError, pendingAuthFailure } from "./motionApiError";
import { useSessionClient } from "./sessionSdk";
import { preloadStudioEditor } from "./editorPreload";
import { useStudioHost } from "./StudioHost";
import { motionLocalStorage, motionSessionStorage } from "./storage";
import { HOME_DRAFT_STORAGE_KEY, sessionErrorKey } from "./storageKeys";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/shell/i18n";
import {
  confirmedRoute,
  projectHref,
  requestedProject,
  sessionHref,
  type OpenedPreview,
  type WorkspaceRoute,
} from "./workspaceRouting";
import { availableSession, type CreativeSession, type CreationMode } from "../../../shared/session";
import { preservePresentation } from "../../../shared/workspace-url";
import { isNotFoundSpaPath, isStandaloneSpaPath } from "../../../shared/spa-routes";
import {
  activeWorkspaceInterval,
  idleWorkspaceRead,
  subscribeProjectActivity,
  watchWorkspaceRead,
  workspaceConnection,
} from "./workspaceRefresh";
import { getStudioSaveSnapshot, subscribeStudioSaves } from "../utils/studioSaveState";
import { diagnosticFetch } from "./runtime/diagnosticFetch";
import { useWorkspaceHistory, type WorkspaceHistory } from "./runtime/workspaceHistory";
import { readWorkspacePage } from "./navigation/workspacePageRouting";
import { hasCloudShellSignal } from "./runtime/cloudRuntime";
import {
  clearPendingDraft,
  readPendingIntent,
  reportAuthFailure,
  savePendingDraft,
} from "./sessionIntents";
import {
  captureSwrCache,
  clearPrivateSwrCache,
  getPrivateCacheEpoch,
  getPrivateSwrIdentity,
  readSwrCache,
  subscribePrivateCacheInvalidation,
  writeSwrCache,
} from "./swrCache";

const WORKSPACE_CATALOG_CACHE_KEY = "workspace-catalog";
const catalogProjects = (catalog: ProjectCatalog) =>
  catalog.projects.concat(catalog.trashedProjects ?? []);
const trashedIds = (projects: SavedProject[]) =>
  new Set(projects.filter((project) => project.trashedAt).map((project) => project.id));
const workspaceStatusPath = "/project/status?view=summary";
const pendingDraftRequest = { suppressAuthRecovery: true, deferUnauthorized: true };

export async function motionApi<T>(
  path: string,
  init?: MotionApiRequestInit,
  projectId?: string,
): Promise<T> {
  const epoch = getPrivateCacheEpoch();
  const { suppressAuthRecovery, deferUnauthorized, ...fetchInit } = init ?? {};
  const isCurrentCache = captureSwrCache();
  const response = await diagnosticFetch(
    "/motion-api" +
      path +
      (projectId
        ? (path.includes("?") ? "&" : "?") + "projectId=" + encodeURIComponent(projectId)
        : ""),
    fetchInit,
    deferUnauthorized,
  );
  let data: Record<string, unknown> = {};
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    // Non-JSON error body.
  }
  if (!response.ok) {
    if (
      response.status === 401 &&
      isCurrentCache() &&
      epoch === getPrivateCacheEpoch() &&
      getPrivateSwrIdentity()
    )
      clearPrivateSwrCache("unauthorized");
    const error = motionApiError(response.status, data);
    const { authRecovery } = error;
    const method = (fetchInit.method ?? "GET").toUpperCase();
    const isMutating = method !== "GET" && method !== "HEAD";
    if (
      !mountedServiceSession() &&
      authRecovery &&
      (authRecovery.kind === "auth_unavailable" || (!suppressAuthRecovery && isMutating))
    ) {
      void reportAuthFailure(authRecovery);
    }
    throw error;
  }
  return data as T;
}
export function navigateWorkspace(nav: WorkspaceHistory, url: string, replace = false) {
  void nav.navigateWorkspaceHistory(preservePresentation(url, location.search), replace);
}
const jsonBody = (body: unknown) => ({
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

type Navigate = (url: string, replace?: boolean, opened?: WorkspaceRoute) => void;
type OpenTarget = { projectId?: string; sessionId?: string };

export function useWorkspace(
  waitForSaves: () => Promise<void>,
  projectId?: string,
  sessionId?: string,
  onNavigate?: Navigate,
  options?: {
    externalHistoryGuard?: boolean;
    allowUnscopedStatusFallback?: boolean;
    onStaleProjectId?: (projectId: string) => void;
  },
) {
  const nav = useWorkspaceHistory();
  const host = useStudioHost();
  const navigateWithinWorkspace = useCallback<Navigate>(
    (url, replace) => navigateWorkspace(nav, url, replace),
    [nav],
  );
  const navigate = onNavigate ?? navigateWithinWorkspace;
  const externalHistoryGuard = Boolean(options?.externalHistoryGuard);
  const allowUnscopedStatusFallbackRef = useRef(Boolean(options?.allowUnscopedStatusFallback));
  allowUnscopedStatusFallbackRef.current = Boolean(options?.allowUnscopedStatusFallback);
  const onStaleProjectIdRef = useRef(options?.onStaleProjectId);
  onStaleProjectIdRef.current = options?.onStaleProjectId;
  const { t } = useI18n();
  const [staleProjectId, setStaleProjectId] = useState<string | null>(null);
  useEffect(() => {
    setStaleProjectId((previous) => (previous && previous !== projectId ? null : previous));
  }, [projectId]);
  const effectiveProjectId = projectId && projectId !== staleProjectId ? projectId : undefined;
  const initialCachedCatalog = useRef<ProjectCatalog | null | undefined>(undefined);
  if (initialCachedCatalog.current === undefined) {
    const cached = readSwrCache<ProjectCatalog>("private", WORKSPACE_CATALOG_CACHE_KEY);
    initialCachedCatalog.current = cached && Array.isArray(cached.projects) ? cached : null;
  }
  const [projects, setProjects] = useState<SavedProject[]>(
    () => initialCachedCatalog.current?.projects ?? [],
  );
  const [activeProjectId, setActiveProjectId] = useState<string | null>(
    () => initialCachedCatalog.current?.activeId ?? null,
  );
  const displayedProjects = useMemo(
    () =>
      projects.map((project) =>
        project.id === "project" && project.titleKey === "OpenMotion Sample Video"
          ? { ...project, title: t(project.titleKey) }
          : project,
      ),
    [projects, t],
  );
  const [sessions, setSessions] = useState<CreativeSession[]>(() =>
    [...(initialCachedCatalog.current?.sessions ?? [])].sort(
      (a, b) => (b.openedAt ?? b.createdAt ?? 0) - (a.openedAt ?? a.createdAt ?? 0),
    ),
  );
  const visibleSessions = useMemo(() => {
    const trashed = trashedIds(projects);
    return sessions.flatMap((session) => availableSession(session, trashed) ?? []);
  }, [projects, sessions]);
  const [status, setStatus] = useState<WorkspaceStatus | null>(null);
  const session = useSessionClient();
  const [authRequired, setAuthRequired] = useState(false);
  const [catalogLoaded, setCatalogLoaded] = useState(() => Boolean(initialCachedCatalog.current));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [navigationError, setNavigationError] = useState<{ message: string } | null>(null);
  const [connectionCheck, setConnectionCheck] = useState(0);
  const [statusRead, setStatusRead] = useState(idleWorkspaceRead);
  const [catalogRead, setCatalogRead] = useState(idleWorkspaceRead);
  const connection = workspaceConnection([statusRead, catalogRead], connectionCheck);
  const retryConnection = useCallback(
    () => retryServiceRead(() => setConnectionCheck((value) => value + 1)),
    [],
  );
  const refreshWorkspaceCatalog = useRef<((delay: number) => void) | null>(null);
  const knownCatalog = useRef<readonly SavedProject[] | null>(null);
  const acting = useRef(false);
  const pendingSession = useRef<{ key: string; id: string } | null>(null);
  // Once a project is known, resolving its session does not change the read scope.
  const sessionWithoutProject = effectiveProjectId ? undefined : sessionId;
  useEffect(() => {
    acting.current = false;
    setBusy(false);
    setStatus(null);
    setError("");
    setNavigationError(null);
    setStatusRead((previous) => (previous.error ? { ...previous, error: "" } : previous));
    if (
      effectiveProjectId &&
      knownCatalog.current &&
      !knownCatalog.current.some((project) => project.id === effectiveProjectId)
    ) {
      refreshWorkspaceCatalog.current?.(0);
    }
  }, [effectiveProjectId, sessionWithoutProject]);
  const request = useCallback(
    <T>(path: string, init?: MotionApiRequestInit) => motionApi<T>(path, init, effectiveProjectId),
    [effectiveProjectId],
  );
  const [isCurrentCache] = useState(captureSwrCache);
  const updateCatalog = useCallback(
    (catalog: ProjectCatalog) => {
      if (!isCurrentCache()) return;
      // The catalog keeps project order; opening a project must not move its sidebar row.
      const ordered = catalogProjects(catalog);
      knownCatalog.current = catalog.projects;
      setActiveProjectId(catalog.activeId);
      setProjects((previous) =>
        JSON.stringify(previous) === JSON.stringify(ordered) ? previous : ordered,
      );
      const nextSessions = [...(catalog.sessions ?? [])].sort(
        (a, b) => (b.openedAt ?? b.createdAt ?? 0) - (a.openedAt ?? a.createdAt ?? 0),
      );
      setSessions((previous) =>
        JSON.stringify(previous) === JSON.stringify(nextSessions) ? previous : nextSessions,
      );
      writeSwrCache("private", WORKSPACE_CATALOG_CACHE_KEY, {
        activeId: catalog.activeId,
        projects: ordered,
        sessions: nextSessions,
        activeSessionId: catalog.activeSessionId,
      });
    },
    [isCurrentCache],
  );
  useEffect(() => {
    if (!onNavigate || externalHistoryGuard) return;
    nav.initializeWorkspaceHistory();
    let previousUrl = location.href,
      previousIndex = nav.workspaceHistoryIndex(),
      previousSession = nav.workspaceHistorySession();
    let cancelled = false,
      generation = 0;
    let restoringUrl: string | null = null;
    const accepted = () => {
      previousUrl = location.href;
      previousIndex = nav.workspaceHistoryIndex();
      previousSession = nav.workspaceHistorySession();
      generation++;
    };
    const restore = async () => {
      const target = location.href,
        targetIndex = nav.workspaceHistoryIndex(),
        attempt = ++generation;
      if (target === restoringUrl) {
        restoringUrl = null;
        nav.writeWorkspaceHistory(target, true);
        return;
      }
      const previous = new URL(previousUrl),
        next = new URL(target);
      const sameProject =
        requestedProject(next.search, next.hash, next.pathname) ===
          requestedProject(previous.search, previous.hash, previous.pathname) &&
        next.searchParams.get("session") === previous.searchParams.get("session");
      try {
        if (acting.current) throw new Error(t("Switching projects. Please try again shortly."));
        // Page switches preserve the mounted editor. Leaving a busy template
        // library or replacing the project still uses the existing save guard.
        if (
          !sameProject ||
          (readWorkspacePage(previous.search, previous.hash, previous.pathname).templates &&
            !readWorkspacePage(next.search, next.hash, next.pathname).templates)
        )
          await waitForSaves();
        if (cancelled || attempt !== generation || location.href !== target) return;
        setNavigationError(null);
        if (sameProject) nav.writeWorkspaceHistory(target, true);
        else navigate(target, true);
      } catch (err) {
        if (cancelled || attempt !== generation || location.href !== target) return;
        // Restore our entry without truncating Forward history. Older/external
        // entries have no index, so replace only that unknown entry as a fallback.
        if (
          previousSession === nav.workspaceHistorySession() &&
          previousIndex !== null &&
          targetIndex !== null &&
          previousIndex !== targetIndex
        ) {
          restoringUrl = previousUrl;
          nav.moveWorkspaceHistory(previousIndex - targetIndex);
        } else nav.writeWorkspaceHistory(previousUrl, true);
        setNavigationError({ message: (err as Error).message });
      }
    };
    const unsubscribeLocation = nav.subscribeWorkspaceLocation(accepted);
    window.addEventListener("popstate", restore);
    return () => {
      cancelled = true;
      unsubscribeLocation();
      window.removeEventListener("popstate", restore);
    };
  }, [nav, navigate, onNavigate, projectId, sessionId, waitForSaves, externalHistoryGuard]);
  // The project list belongs to the workspace. Keep its in-flight read and refresh
  // schedule when switching between projects in the same mounted workspace.
  const editingProject = Boolean(effectiveProjectId);
  useEffect(() => {
    const controller = new AbortController();
    const openedAt = Date.now();
    const refreshCatalog = watchWorkspaceRead(
      controller.signal,
      async () => {
        const epoch = getPrivateCacheEpoch();
        let catalog: ProjectCatalog;
        try {
          catalog = await motionApi<ProjectCatalog>("/projects", {
            signal: controller.signal,
            priority: editingProject ? "low" : "auto",
          });
        } catch (err) {
          if (epoch !== getPrivateCacheEpoch()) return 0;
          const status = (err as { status?: number } | null)?.status;
          if (status === 401) {
            if (!controller.signal.aborted) {
              setAuthRequired(true);
              setCatalogLoaded(false);
              setCatalogRead({ attempt: connectionCheck, error: "" });
            }
            return Infinity;
          }
          throw err;
        }
        if (controller.signal.aborted || serviceReadsPaused()) return Infinity;
        if (epoch !== getPrivateCacheEpoch()) return 0;
        setAuthRequired(false);
        setCatalogLoaded(true);
        updateCatalog(catalog);
        const awaitingArtifact =
          sessionWithoutProject &&
          !isStandaloneSpaPath(nav.workspacePathname(), location.search, location.hash) &&
          !isNotFoundSpaPath(nav.workspacePathname(), location.search, location.hash);
        if (awaitingArtifact) {
          const saved = catalog.sessions?.find((item) => item.id === sessionWithoutProject);
          const session = saved && availableSession(saved, trashedIds(catalogProjects(catalog)));
          const generated =
            session?.artifacts.find((item) => item.id === session.activeArtifactId) ??
            session?.artifacts.at(-1);
          if (generated && !acting.current) {
            navigate(sessionHref(sessionWithoutProject!, generated.projectId, true), true);
            return Infinity;
          }
          // Poll quickly for the first result, then cap the cost of an empty draft.
          return Date.now() - openedAt < 30_000 ? activeWorkspaceInterval : 15_000;
        }
        return 60_000;
      },
      (read) => setCatalogRead({ attempt: connectionCheck, ...read }),
    );

    refreshWorkspaceCatalog.current = refreshCatalog;
    return () => {
      controller.abort();
      refreshWorkspaceCatalog.current = null;
    };
  }, [nav, editingProject, sessionWithoutProject, updateCatalog, connectionCheck, navigate]);

  useEffect(() => {
    const controller = new AbortController();
    const refreshStatus = watchWorkspaceRead(
      controller.signal,
      async () => {
        const epoch = getPrivateCacheEpoch();
        let data: WorkspaceStatus;
        try {
          data = await request<WorkspaceStatus>(workspaceStatusPath, { signal: controller.signal });
        } catch (err) {
          if (epoch !== getPrivateCacheEpoch()) return 0;
          const error = err as ReturnType<typeof motionApiError>;
          if (error?.gatewayPause) throw err;
          const statusCode = error?.status;
          if (statusCode === 401) {
            if (!controller.signal.aborted) {
              setAuthRequired(true);
              setStatus(null);
              setStatusRead({ attempt: connectionCheck, error: "" });
            }
            return Infinity;
          }
          if (
            effectiveProjectId &&
            allowUnscopedStatusFallbackRef.current &&
            (statusCode === 404 || statusCode === 400 || statusCode === 403)
          ) {
            if (!controller.signal.aborted) {
              setStaleProjectId(effectiveProjectId);
              setStatusRead({ attempt: connectionCheck, error: "" });
              onStaleProjectIdRef.current?.(effectiveProjectId);
            }
            return Infinity;
          }
          throw err;
        }
        if (controller.signal.aborted || serviceReadsPaused()) return Infinity;
        if (epoch !== getPrivateCacheEpoch()) return 0;
        if (
          effectiveProjectId &&
          data.projectId !== effectiveProjectId &&
          !acting.current &&
          !allowUnscopedStatusFallbackRef.current
        ) {
          throw new Error("项目状态与当前页面不匹配，请重新打开对应项目。");
        }
        setAuthRequired(false);
        setStatus(data);
        const exporting =
          data.exportJob?.state === "pending" || data.exportJob?.state === "running";
        // Save notifications and render events handle changes in the active editor.
        // Keep a bounded reconciliation for missed events and non-editor views.
        return exporting ? activeWorkspaceInterval : 120_000;
      },
      (read) => setStatusRead({ attempt: connectionCheck, ...read }),
    );

    // Local writes and server-backed history both update the project save store.
    let savedAt = getStudioSaveSnapshot(effectiveProjectId ?? null).savedAt;
    const unsubscribeSaves = subscribeStudioSaves(() => {
      const next = getStudioSaveSnapshot(effectiveProjectId ?? null).savedAt;
      if (next === savedAt) return;
      savedAt = next;
      refreshStatus(activeWorkspaceInterval);
    });
    const unsubscribeActivity = subscribeProjectActivity((id, event) => {
      if (id !== effectiveProjectId) return;
      if (event === "catalog-changed") {
        refreshWorkspaceCatalog.current?.(0);
        return;
      }
      if (event === "reconnected") {
        refreshStatus(0);
        refreshWorkspaceCatalog.current?.(0);
      } else if (event === "render-updated") refreshStatus(activeWorkspaceInterval);
    });
    const handleAccountChanged = () => {
      knownCatalog.current = null;
      setStatus(null);
      setProjects([]);
      setActiveProjectId(null);
      setSessions([]);
      setAuthRequired(false);
      setCatalogLoaded(false);
      if (serviceReadsPaused()) return;
      refreshStatus(0);
      refreshWorkspaceCatalog.current?.(0);
    };
    const unsubscribe = session?.on("accountChanged", handleAccountChanged);
    const unsubscribeInvalidation = subscribePrivateCacheInvalidation(handleAccountChanged);
    return () => {
      controller.abort();
      unsubscribeSaves();
      unsubscribeActivity();
      unsubscribe?.();
      unsubscribeInvalidation();
    };
  }, [effectiveProjectId, request, connectionCheck, sessionWithoutProject, session]);

  const transition = useCallback(
    async (
      path?: string,
      options?: {
        instruction?: string;
        mode?: string;
        templateId?: string;
        projectId?: string;
        requestId?: string;
      },
      route: { session?: boolean; revealArtifact?: boolean; existing?: OpenTarget } = {},
    ) => {
      if (acting.current) return false;
      acting.current = true;
      setBusy(true);
      setError("");
      try {
        await waitForSaves();
        if (!path) {
          navigate("/");
          return true;
        }
        // A supporting cloud server checks the source and activates the target in one request.
        if (route.existing && onNavigate && hasCloudShellSignal("editorOpen")) {
          const opening = request<OpenedPreview>(path + "?view=editor", {
            method: "POST",
            ...pendingDraftRequest,
            ...jsonBody(options ?? {}),
          });
          const target = route.existing;
          if (target.projectId) preloadStudioEditor(host);
          const opened = await opening;
          if (
            (target.projectId && target.projectId !== opened.projectId) ||
            (target.sessionId && target.sessionId !== opened.sessionId)
          ) {
            throw new Error("项目状态与当前页面不匹配，请重新打开对应项目。");
          }
          const resolved = opened.projectId
            ? confirmedRoute(opened, opened.projectId, target.sessionId ?? null)
            : target.sessionId && opened.artifact === null
              ? { sessionId: target.sessionId }
              : null;
          if (!opened.sessionId && !opened.projectId) throw new Error("项目链接无效");
          const href = opened.sessionId
            ? sessionHref(
                opened.sessionId,
                opened.projectId,
                Boolean(route.session && opened.projectId && (route.revealArtifact ?? true)),
              )
            : projectHref(opened.projectId!);
          await clearPendingDraft();
          if (opened.projectId) setActiveProjectId(opened.projectId);
          navigate(href, false, resolved ?? undefined);
          return true;
        }
        const current = await request<WorkspaceStatus>(workspaceStatusPath, {
          deferUnauthorized: true,
        });
        if (effectiveProjectId && current.projectId !== effectiveProjectId)
          throw new Error("当前项目已切换，请刷新后重试。");
        const next = await request<WorkspaceStatus>(path, {
          method: "POST",
          ...pendingDraftRequest,
          ...jsonBody({
            expectedRevision: current.revision,
            expectedProjectId: current.projectId,
            ...options,
          }),
        });
        if (options?.instruction) {
          void motionLocalStorage.removeItem(HOME_DRAFT_STORAGE_KEY);
        }
        await clearPendingDraft();
        navigate(
          route.session && next.sessionId
            ? sessionHref(next.sessionId, next.projectId, route.revealArtifact ?? true)
            : projectHref(next.projectId),
        );
        return true;
      } catch (err) {
        const failure = pendingAuthFailure(err);
        if (failure) {
          await savePendingDraft({
            action: options?.templateId ? "use_template" : "create_project",
            templateId: options?.templateId,
            instruction: options?.instruction,
            projectId: options?.projectId ?? effectiveProjectId,
          });
          await reportAuthFailure(failure);
        }
        setError((err as Error).message);
        return false;
      } finally {
        acting.current = false;
        setBusy(false);
      }
    },
    [waitForSaves, effectiveProjectId, request, navigate, onNavigate, host],
  );
  const open = useCallback(
    (kind: "templates" | "projects", id: string) =>
      transition(`/${kind}/${encodeURIComponent(id)}/open`, undefined, {
        existing: kind === "projects" ? { projectId: id } : undefined,
      }),
    [transition],
  );
  const followActiveProject = useCallback(
    (id: string) => navigate(projectHref(id), true),
    [navigate],
  );
  const create = useCallback(
    (instruction?: string, requestId?: string) => {
      const payload: { instruction?: string; requestId?: string } = {};
      if (instruction?.trim()) payload.instruction = instruction.trim();
      if (requestId) payload.requestId = requestId;
      return transition("/projects", Object.keys(payload).length > 0 ? payload : undefined);
    },
    [transition],
  );
  const home = useCallback(() => transition(), [transition]);
  const startSession = useCallback(
    async (
      instruction?: string,
      templateId?: string,
      mode: CreationMode = "motion",
      requestId?: string,
    ) => {
      if (acting.current) return false;
      acting.current = true;
      setBusy(true);
      setError("");
      let createdId: string | undefined;
      const options = {
        mode,
        ...(instruction?.trim() ? { instruction: instruction.trim() } : {}),
        ...(templateId ? { templateId } : {}),
      };
      const key = JSON.stringify(options);
      const preserved = await readPendingIntent();
      const preservedId =
        requestId ??
        (preserved &&
        preserved.data?.templateId === templateId &&
        preserved.data?.instruction === (instruction?.trim() || undefined)
          ? preserved.idempotencyKey
          : undefined);
      if (
        pendingSession.current?.key !== key ||
        (requestId && pendingSession.current.id !== requestId)
      ) {
        pendingSession.current = { key, id: preservedId ?? crypto.randomUUID() };
      }
      try {
        await waitForSaves();
        const created = await motionApi<{ sessionId: string; session: CreativeSession }>(
          "/sessions",
          {
            method: "POST",
            ...pendingDraftRequest,
            ...jsonBody({ ...options, id: pendingSession.current.id }),
          },
        );
        createdId = created.sessionId;
        void motionLocalStorage.removeItem(HOME_DRAFT_STORAGE_KEY);
        await clearPendingDraft();
        const existing =
          created.session?.artifacts.find((item) => item.id === created.session.activeArtifactId) ??
          created.session?.artifacts[0];
        if (existing) {
          navigate(sessionHref(createdId, existing.projectId, true));
          return true;
        }
        const current = await request<WorkspaceStatus>(workspaceStatusPath, {
          deferUnauthorized: true,
        });
        const next = await request<WorkspaceStatus>(`/sessions/${createdId}/artifacts`, {
          method: "POST",
          ...pendingDraftRequest,
          ...jsonBody({
            expectedRevision: current.revision,
            expectedProjectId: current.projectId,
            requestId: pendingSession.current.id,
            ...(templateId ? { templateId, projectType: "template" } : {}),
          }),
        });
        navigate(sessionHref(createdId, next.projectId, true));
        return true;
      } catch (err) {
        const failure = pendingAuthFailure(err);
        if (failure) {
          await savePendingDraft({
            action: templateId ? "use_template" : "start_session",
            idempotencyKey: pendingSession.current?.id,
            templateId,
            instruction: instruction?.trim() || undefined,
          });
          await reportAuthFailure(failure);
        }
        if (createdId) {
          void motionSessionStorage.setItem(sessionErrorKey(createdId), (err as Error).message);
          navigate(sessionHref(createdId));
          return true;
        }
        setError((err as Error).message);
        return false;
      } finally {
        acting.current = false;
        setBusy(false);
      }
    },
    [waitForSaves, request, navigate],
  );
  const openSession = useCallback(
    (id: string, artifactProjectId?: string) =>
      transition(
        `/sessions/${encodeURIComponent(id)}/open`,
        artifactProjectId ? { projectId: artifactProjectId } : undefined,
        {
          session: true,
          revealArtifact: Boolean(artifactProjectId),
          existing: { sessionId: id, projectId: artifactProjectId },
        },
      ),
    [transition],
  );
  const createArtifact = useCallback(
    (id: string, templateId?: string, requestId?: string) => {
      const payload: { templateId?: string; requestId?: string } = {};
      if (templateId) payload.templateId = templateId;
      if (requestId) payload.requestId = requestId;
      return transition(
        `/sessions/${encodeURIComponent(id)}/artifacts`,
        Object.keys(payload).length > 0 ? payload : undefined,
        { session: true },
      );
    },
    [transition],
  );
  const renameItem = useCallback(
    async (id: string, title: string, kind: "projects" | "sessions") => {
      if (acting.current) return false;
      acting.current = true;
      setBusy(true);
      setError("");
      const epoch = getPrivateCacheEpoch();
      try {
        const catalog = await motionApi<ProjectCatalog>(`/${kind}/${encodeURIComponent(id)}`, {
          method: "PATCH",
          ...jsonBody({ title }),
        });
        if (epoch !== getPrivateCacheEpoch()) return false;
        updateCatalog(catalog);
        return true;
      } catch (err) {
        if (epoch === getPrivateCacheEpoch()) setError((err as Error).message);
        return false;
      } finally {
        acting.current = false;
        setBusy(false);
      }
    },
    [updateCatalog],
  );
  const rename = useCallback(
    (id: string, title: string) => renameItem(id, title, "projects"),
    [renameItem],
  );
  const renameSession = useCallback(
    (id: string, title: string) => renameItem(id, title, "sessions"),
    [renameItem],
  );
  const clearError = useCallback(() => {
    setError("");
  }, []);
  const activeProjects = useMemo(
    () => displayedProjects.filter((project) => !project.trashedAt),
    [displayedProjects],
  );
  const trashedProjects = useMemo(
    () => displayedProjects.filter((project) => Boolean(project.trashedAt)),
    [displayedProjects],
  );
  const currentSession = useMemo(
    () => visibleSessions.find((item) => item.id === sessionId),
    [visibleSessions, sessionId],
  );
  return {
    projects: activeProjects,
    activeProjectId,
    trashedProjects,
    sessions: visibleSessions,
    session: currentSession,
    status,
    authRequired,
    catalogLoaded,
    catalogError: catalogRead.error,
    busy,
    actingRef: acting,
    navigationError,
    ...connection,
    error: error || connection.connectionError,
    errorSource: error ? ("operation" as const) : ("connection" as const),
    retryConnection,
    open,
    followActiveProject,
    create,
    home,
    rename,
    startSession,
    openSession,
    createArtifact,
    renameSession,
    clearError,
  };
}
