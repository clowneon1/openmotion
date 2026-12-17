// @vitest-environment happy-dom
import { hostOk, hostErr } from "@opendesignai/contracts";
import { createFakeHost } from "@opendesignai/contracts/testing";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { registerWorkspaceHistoryBridge } from "./runtime/workspaceHistory";
import { observeStudioSavedAt } from "../utils/studioSaveState";
import { motionApi, useWorkspace } from "./useWorkspace";
import {
  clearPrivateSwrCache,
  readSwrCache,
  setPrivateSwrIdentity,
  setSwrCacheEnabledForTests,
} from "./swrCache";
import { notifyProjectActivity } from "./workspaceRefresh";
import { I18nProvider, useI18n } from "../legacy-shell/i18n/I18n";
import { languages, translate } from "./i18n/messages";
import { connectServiceBase } from "../../../shared/motion-service-url";
import { connectMotionSession, getSessionClient } from "./sessionSdk";
import { connectServiceSession } from "./runtime/diagnosticRequests";
import { preloadMotionProjectEditor } from "./MotionProjectEditor";
import { declareCloudDisklessMode } from "./runtime/cloudRuntime";

vi.mock("./MotionProjectEditor", () => ({ preloadMotionProjectEditor: vi.fn() }));

const first = "11111111-1111-1111-1111-111111111111";
const second = "22222222-2222-2222-2222-222222222222";
const status = {
  revision: "a".repeat(64),
  projectId: first,
  projectTitle: "First",
  exportJob: null,
};
let workspace: ReturnType<typeof useWorkspace>;
let root: Root;
let container: HTMLDivElement;
let fetcher: ReturnType<typeof vi.fn>;
let navigate: ReturnType<typeof vi.fn>;
let replace: ReturnType<typeof vi.fn>;
let disconnect: () => void;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => {
  history.replaceState(null, "", "/");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  navigate = vi.fn();
  replace = vi.fn();
  disconnect = registerWorkspaceHistoryBridge({
    navigate: (to, options) => {
      if (options?.replace && typeof to === "string") {
        replace(to);
        history.replaceState(null, "", to);
      } else navigate(to);
    },
    getLocationState: () => null,
    getIndex: () => null,
  });
  fetcher = vi.fn(
    async (url: string, init?: RequestInit) =>
      new Response(
        JSON.stringify(
          init?.method === "POST"
            ? { ...status, projectId: second }
            : url.endsWith("/projects")
              ? { activeId: first, projects: [{ id: first, title: "First" }] }
              : status,
        ),
      ),
  );
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => {
  act(() => root.unmount());
  disconnect();
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function mount(
  wait: () => Promise<void>,
  projectId?: string,
  sessionId?: string,
  onNavigate?: (url: string, replace?: boolean) => void,
) {
  function Harness() {
    workspace = useWorkspace(wait, projectId, sessionId, onNavigate);
    return null;
  }
  await act(async () => root.render(<Harness />));
}
const writes = () => fetcher.mock.calls.filter((call) => call[1]?.method === "POST");

it("warms editor modules during explicit project activation without authorizing navigation", async () => {
  const restoreMode = declareCloudDisklessMode(true);
  const preload = vi.mocked(preloadMotionProjectEditor);
  preload.mockClear();
  try {
    await mount(async () => {}, undefined, undefined, navigate);
    expect(preload).not.toHaveBeenCalled();
    let refuse!: (response: Response) => void;
    fetcher.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          refuse = resolve;
        }),
    );
    let opening!: Promise<boolean>;
    await act(async () => {
      opening = workspace.open("projects", second);
    });
    expect(writes()).toHaveLength(1);
    expect(preload).toHaveBeenCalledOnce();
    expect(fetcher.mock.invocationCallOrder.at(-1)).toBeLessThan(
      preload.mock.invocationCallOrder[0]!,
    );
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => {
      refuse(Response.json({ error: "Forbidden" }, { status: 403 }));
      expect(await opening).toBe(false);
    });
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    restoreMode();
  }
});

it.for([undefined, "/motion/_svc"])(
  "saves the pending intent before reporting a write's 401 exactly once (%s)",
  async (base, { onTestFinished }) => {
    onTestFinished(connectServiceBase(base));
    const fakeHost = createFakeHost({ product: "motion" });
    onTestFinished(connectMotionSession(fakeHost.bridge, false));
    fetcher.mockImplementation(async (url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Response.json(
            { state: "expired", error: "Sign in required", errorCode: "auth_required" },
            { status: 401 },
          )
        : Response.json(url.endsWith("/projects") ? { projects: [] } : status),
    );
    await mount(async () => {});
    for (const [action, write] of [
      ["start_session", () => workspace.startSession("Make a launch video")],
      ["create_project", () => workspace.create("Make a launch video")],
    ] as const) {
      fakeHost.calls.length = 0;
      await act(async () => {
        expect(await write()).toBe(false);
      });
      const recoveryCalls = fakeHost.calls
        .filter(
          (call) =>
            call.kind === "invoke" &&
            call.capability === "session@1" &&
            (call.method === "savePendingIntent" || call.method === "reportAuthFailure"),
        )
        .map((call) => call.method);
      expect(recoveryCalls, action).toEqual(["savePendingIntent", "reportAuthFailure"]);
      expect(fakeHost.state.pendingIntent).toMatchObject({ action });
      const report = fakeHost.calls.find(
        (call) => call.kind === "invoke" && call.method === "reportAuthFailure",
      );
      expect(report).toMatchObject({ params: { code: base ? "expired" : "auth_required" } });
      expect(JSON.stringify(report)).not.toContain(base ? "Sign in required" : "expired");
    }
  },
);

it.for([undefined, "/motion/_svc"])(
  "loads separate project trash and removes restored projects on refresh (%s)",
  async (base, { onTestFinished }) => {
    onTestFinished(connectServiceBase(base));
    const path = `${base ?? ""}/motion-api/projects`;
    const live = { id: first, title: "Live" };
    const restored = { id: second, title: "Draft" };
    const removed = { ...restored, trashedAt: 10 };
    let catalog = { projects: [live], trashedProjects: [removed] };
    fetcher.mockImplementation(async (url: string) =>
      Response.json(url === path ? catalog : status),
    );
    await mount(async () => {});
    expect(workspace.projects).toEqual([live]);
    expect(workspace.trashedProjects).toEqual([removed]);
    catalog = { projects: [live, restored], trashedProjects: [] };
    await act(async () => workspace.retryConnection());
    expect(workspace.projects).toEqual([live, restored]);
    expect(workspace.trashedProjects).toEqual([]);
  },
);

it("keeps drafts and mixed sessions in recent conversations but hides sessions with only trashed projects", async () => {
  const live = { id: first, title: "Live" },
    removed = { id: second, title: "Removed", trashedAt: 10 };
  const other = { id: "third", title: "Also removed", trashedAt: 20 };
  const artifact = ({ id: projectId, title }: typeof live) => ({
    id: projectId,
    projectId,
    title,
    kind: "motion-project",
  });
  const sessions = [
    {
      id: "mixed",
      title: "Mixed",
      mode: "motion",
      artifacts: [artifact(removed), artifact(live)],
      activeArtifactId: second,
    },
    {
      id: "hidden",
      title: "Hidden",
      mode: "motion",
      artifacts: [artifact(other)],
      activeArtifactId: other.id,
    },
    { id: "draft", title: "Draft", mode: "motion", artifacts: [] },
  ];
  let projects = [live, removed, other];
  fetcher.mockImplementation(async (url: string) =>
    Response.json(url.endsWith("/projects") ? { projects, sessions } : status),
  );
  await mount(async () => {}, first, "mixed");
  expect(workspace.sessions.map((session) => session.id)).toEqual(["mixed", "draft"]);
  expect(workspace.session?.artifacts.map((item) => item.projectId)).toEqual([first]);
  expect(workspace.session?.activeArtifactId).toBe(first);
  projects = [live, removed, { id: other.id, title: other.title, trashedAt: undefined }];
  await act(async () => workspace.retryConnection());
  expect(workspace.sessions.map((session) => session.id)).toEqual(["mixed", "hidden", "draft"]);
});

it("preserves the saved catalog order when project metadata changes", async () => {
  let projects = [
    { id: second, title: "Second", createdAt: 200, openedAt: 200 },
    { id: first, title: "First", createdAt: 200, openedAt: 100 },
    { id: "project", title: "Legacy project", openedAt: 9999 },
  ];
  fetcher.mockImplementation(async (url: string) =>
    Response.json(url.endsWith("/projects") ? { projects } : status),
  );
  await mount(async () => {}, first);
  expect(workspace.projects.map((project) => project.id)).toEqual([second, first, "project"]);
  projects = projects.map((project) => ({
    ...project,
    title: "Renamed " + project.title,
    openedAt: project.id === first ? 20000 : 1,
  }));
  await act(async () => workspace.retryConnection());
  expect(workspace.projects.map((project) => project.id)).toEqual([second, first, "project"]);
  projects.unshift({ id: "new", title: "Newest", createdAt: 300, openedAt: 0 });
  await act(async () => workspace.retryConnection());
  expect(workspace.projects.map((project) => project.id)).toEqual([
    "new",
    second,
    first,
    "project",
  ]);
});

it("switches the default project label in all interface languages without saving or translating custom names", async () => {
  let locale: ReturnType<typeof useI18n>;
  let custom = false;
  fetcher.mockImplementation(async (url: string) =>
    Response.json(
      url.endsWith("/projects")
        ? {
            activeId: "project",
            projects: [
              {
                id: "project",
                title: "OpenMotion 示例短片",
                titleKey: custom ? null : "OpenMotion Sample Video",
              },
              { id: second, title: "OpenMotion 示例短片" },
            ],
          }
        : { ...status, projectId: "project" },
    ),
  );
  const wait = async () => {};
  function Harness() {
    locale = useI18n();
    workspace = useWorkspace(wait, "project");
    return null;
  }
  await act(async () =>
    root.render(
      <I18nProvider initialLocale="zh-CN">
        <Harness />
      </I18nProvider>,
    ),
  );
  for (const { locale: language } of languages) {
    act(() => locale.setLocale(language));
    expect(workspace.projects[0].title).toBe(translate(language, "OpenMotion Sample Video"));
    if (language !== "en") expect(workspace.projects[0].title).not.toBe("OpenMotion Sample Video");
    expect(workspace.projects[1].title).toBe("OpenMotion 示例短片");
  }
  custom = true;
  await act(async () => workspace.retryConnection());
  act(() => locale.setLocale("en"));
  expect(workspace.projects[0].title).toBe("OpenMotion 示例短片");
  expect(fetcher.mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
});

it("reconnects with read requests only and clears a recovered polling failure", async () => {
  const original = fetcher.getMockImplementation()!;
  fetcher.mockRejectedValue(new TypeError("Failed to fetch"));
  await mount(async () => {}, first);
  expect(workspace.errorSource).toBe("connection");
  expect(workspace.error).toBe("Failed to fetch");
  fetcher.mockImplementation(original);
  await act(async () => workspace.retryConnection());
  expect(workspace.error).toBe("");
  expect(workspace.checkingConnection).toBe(false);
  expect(writes()).toHaveLength(0);
  expect(navigate).not.toHaveBeenCalled();
});

it("does not erase a failed operation when a later connection check succeeds", async () => {
  await mount(async () => {
    throw new Error("Unsaved edit");
  }, first);
  await act(() => workspace.create());
  await act(async () => workspace.retryConnection());
  expect(workspace.error).toBe("Unsaved edit");
  expect(workspace.errorSource).toBe("operation");
  expect(writes()).toHaveLength(0);
});

it("keeps connection state independent of operation errors and clearing them", async () => {
  vi.useFakeTimers();
  try {
    const original = fetcher.getMockImplementation()!;
    fetcher.mockRejectedValue(new TypeError("Failed to fetch"));
    await mount(async () => {
      throw new Error("Unsaved edit");
    }, first);
    await act(async () => workspace.create());
    expect(workspace.errorSource).toBe("operation");
    expect(workspace.connectionError).toBe("Failed to fetch");
    act(() => workspace.clearError());
    expect(workspace.connectionError).toBe("Failed to fetch");
    await act(async () => workspace.create());
    fetcher.mockImplementation(original);
    await act(async () => vi.advanceTimersByTimeAsync(1800));
    expect(workspace.connectionError).toBe("");
    expect(workspace.error).toBe("Unsaved edit");
    expect(writes()).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it("waits for saves, deduplicates rapid actions and opens the new project through the router", async () => {
  let saved!: () => void;
  const pending = new Promise<void>((resolve) => {
    saved = resolve;
  });
  await mount(() => pending, first);
  let operation!: Promise<boolean>;
  act(() => {
    operation = workspace.create();
  });
  await act(async () => {
    await workspace.open("projects", second);
  });
  expect(writes()).toHaveLength(0);
  await act(async () => {
    saved();
    await operation;
  });
  expect(writes()).toHaveLength(1);
  expect(writes()[0][0]).toBe(`/motion-api/projects?projectId=${first}`);
  expect(JSON.parse(writes()[0][1]!.body as string)).toEqual({
    expectedRevision: status.revision,
    expectedProjectId: first,
  });
  expect(navigate).toHaveBeenCalledWith(`/editor/${second}#project/${second}`);
});
it("save failures prevent creating, switching and leaving for home", async () => {
  await mount(async () => {
    throw new Error("Unsaved edit");
  }, first);
  for (const action of [
    () => workspace.create(),
    () => workspace.open("projects", second),
    () => workspace.home(),
  ]) {
    await act(action);
    expect(workspace.busy).toBe(false);
    expect(workspace.error).toBe("Unsaved edit");
  }
  expect(writes()).toHaveLength(0);
  expect(navigate).not.toHaveBeenCalled();
});
it("a rejected switch stays in the original session and can be retried", async () => {
  await mount(async () => {}, first);
  fetcher.mockImplementation(
    async (_url: string, init?: RequestInit) =>
      new Response(
        JSON.stringify(init?.method === "POST" ? { error: "Revision changed" } : status),
        { status: init?.method === "POST" ? 409 : 200 },
      ),
  );
  await act(() => workspace.open("projects", second));
  expect(workspace.error).toBe("Revision changed");
  expect(workspace.busy).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
});
it("home stays home when another client switches the active project", async () => {
  replace.mockClear();
  await mount(async () => {});
  expect(workspace.status?.projectId).toBe(first);
  expect(replace).not.toHaveBeenCalled();
  await act(() => workspace.home());
  expect(navigate).not.toHaveBeenCalled();
  expect(location.pathname).toBe("/");
  expect(writes()).toHaveLength(0);
});
it("an existing project page polls its own project without following another client", async () => {
  replace.mockClear();
  fetcher.mockImplementation(async (url: string) =>
    Response.json(
      url.endsWith("/projects")
        ? { activeId: second, projects: [{ id: first }, { id: second }] }
        : new URL(url, location.origin).searchParams.get("projectId") === first
          ? status
          : { ...status, projectId: second },
    ),
  );
  await mount(async () => {}, first, first);
  expect(workspace.status?.projectId).toBe(first);
  expect(replace).not.toHaveBeenCalled();
  expect(
    fetcher.mock.calls.some(
      ([url]) => url === `/motion-api/project/status?view=summary&projectId=${first}`,
    ),
  ).toBe(true);
});
it("an empty conversation opens its own first artifact even when another project is globally active", async () => {
  history.replaceState(null, "", "/editor?session=conversation");
  replace.mockClear();
  fetcher.mockImplementation(async (url: string) =>
    Response.json(
      url.endsWith("/projects")
        ? {
            projects: [],
            sessions: [
              {
                id: "conversation",
                artifacts: [{ id: "artifact-a", projectId: first }],
                activeArtifactId: "artifact-a",
              },
            ],
          }
        : { ...status, projectId: second },
    ),
  );
  await mount(async () => {}, undefined, "conversation");
  expect(replace).toHaveBeenCalledWith(
    `/editor/${first}?session=conversation&openArtifact=1#project/${first}`,
  );
});
it("keeps a home request after failure and clears it only once the project was created with that request", async () => {
  await mount(async () => {});
  localStorage.setItem("motion.home.draft.v1", "Make a launch video");
  const original = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url: string, init?: RequestInit) =>
    init?.method === "POST"
      ? new Response(JSON.stringify({ error: "Creation failed" }), { status: 503 })
      : original(url, init),
  );
  await act(() => workspace.create("Make a launch video"));
  expect(localStorage.getItem("motion.home.draft.v1")).toBe("Make a launch video");
  expect(navigate).not.toHaveBeenCalled();
  fetcher.mockImplementation(original);
  await act(() => workspace.create("Make a launch video"));
  expect(JSON.parse(writes()[1][1]!.body as string).instruction).toBe("Make a launch video");
  expect(localStorage.getItem("motion.home.draft.v1")).toBeNull();
  expect(navigate).toHaveBeenCalledWith(`/editor/${second}#project/${second}`);
});
it("creates the conversation before generating an artifact and retains it when generation fails", async () => {
  await mount(async () => {});
  localStorage.setItem("motion.home.draft.v1", "New film");
  const original = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/motion-api/sessions" && init?.method === "POST")
      return new Response(JSON.stringify({ sessionId: "new-session" }));
    if (url.endsWith("/artifacts"))
      return new Response(JSON.stringify({ error: "Generation failed" }), { status: 503 });
    return original(url, init);
  });
  await act(() => workspace.startSession("New film", "product-promo"));
  expect(writes().map((call) => call[0])).toEqual([
    "/motion-api/sessions",
    "/motion-api/sessions/new-session/artifacts",
  ]);
  expect(navigate).toHaveBeenCalledWith("/editor?session=new-session");
  expect(localStorage.getItem("motion.home.draft.v1")).toBeNull();
  expect(sessionStorage.getItem("opendesign.session-error:new-session")).toBe("Generation failed");
});
it("activates the viewer when an external Agent produces an artifact for an open empty conversation", async () => {
  history.replaceState(null, "", "/editor?session=conversation");
  replace.mockClear();
  const original = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url: string, init?: RequestInit) =>
    url.endsWith("/projects")
      ? new Response(
          JSON.stringify({
            projects: [],
            sessions: [{ id: "conversation", artifacts: [{ id: "artifact", projectId: first }] }],
          }),
        )
      : original(url, init),
  );
  await mount(async () => {}, undefined, "conversation");
  expect(replace).toHaveBeenCalledWith(
    `/editor/${first}?session=conversation&openArtifact=1#project/${first}`,
  );
});

it.each([
  "/explore?session=conversation",
  "/motion?session=conversation",
  "/settings/providers?session=conversation",
  "/settings/mcp?session=conversation",
  "/model-hub/gemini-4?session=conversation",
  "/models/custom%3Aprovider%2Fmodel?session=conversation",
  "/mcp-setup?session=conversation&host=codex",
  "/brand-kit/mine?session=conversation",
  "/skills/manim?session=conversation",
  "/studios/3d?session=conversation",
  "/studios/3d/text-to-video?session=conversation",
  "/studios/game?session=conversation&game=done",
  "/scenarios?session=conversation",
  "/scenarios/black-friday?session=conversation",
  "/assets?session=conversation",
  "/assets/asset-1?session=conversation",
  "/design/prototype?session=conversation",
  "/design/projects/d-1?session=conversation",
  "/cinema?session=conversation",
  "/cinema/text-to-video?session=conversation",
  "/sound?session=conversation",
  "/sound/sfx?session=conversation",
  "/audio/music?session=conversation",
  "/create/text-to-image?session=conversation",
])(
  "keeps migrated standalone path %s open when a retained session gains an artifact",
  async (standaloneHref) => {
    history.replaceState(null, "", standaloneHref);
    replace.mockClear();
    const onNavigate = vi.fn();
    const original = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (url: string, init?: RequestInit) =>
      url.endsWith("/projects")
        ? new Response(
            JSON.stringify({
              projects: [],
              sessions: [{ id: "conversation", artifacts: [{ id: "artifact", projectId: first }] }],
            }),
          )
        : original(url, init),
    );
    await mount(async () => {}, undefined, "conversation", onNavigate);
    expect(replace).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
  },
);

it("unlocks actions after an in-page switch and scopes subsequent polling to the next project", async () => {
  const onNavigate = vi.fn();
  await mount(async () => {}, first, first, onNavigate);
  await act(() => workspace.open("projects", second));
  expect(onNavigate).toHaveBeenCalledWith(`/editor/${second}#project/${second}`);
  expect(navigate).not.toHaveBeenCalled();
  expect(workspace.busy).toBe(false);
  fetcher.mockImplementation(async (url: string) =>
    Response.json(url.endsWith("/projects") ? { projects: [] } : { ...status, projectId: second }),
  );
  await mount(async () => {}, second, second, onNavigate);
  expect(workspace.status?.projectId).toBe(second);
  expect(workspace.error).toBe("");
});

it.each([false, true])(
  "guards browser history navigation before replacing the project (save failure=%s)",
  async (failure) => {
    const originalUrl = `/editor/${first}?session=${first}#project/${first}`;
    const targetUrl = `/editor/${second}?session=${second}#project/${second}`;
    history.replaceState(null, "", originalUrl);
    let finishSave!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    const onNavigate = vi.fn();
    await mount(
      async () => {
        await pending;
        if (failure) throw new Error("Unsaved edit");
      },
      first,
      first,
      onNavigate,
    );
    await act(async () => {
      history.replaceState(null, "", targetUrl);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(onNavigate).not.toHaveBeenCalled();
    await act(async () => finishSave());
    if (failure) {
      expect(onNavigate).not.toHaveBeenCalled();
      expect(location.href).toBe(new URL(originalUrl, location.origin).href);
      expect(workspace.navigationError?.message).toBe("Unsaved edit");
    } else expect(onNavigate).toHaveBeenCalledWith(new URL(targetUrl, location.origin).href, true);
  },
);

const countReads = () => ({
  status: fetcher.mock.calls.filter(([url]) => url.includes("/project/status?")).length,
  catalog: fetcher.mock.calls.filter(([url]) => url.endsWith("/projects")).length,
});
const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

it("discovers external projects within one minute without polling idle editor status", async () => {
  vi.useFakeTimers();
  try {
    await mount(async () => {}, first);
    const original = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (url: string, init?: RequestInit) =>
      url.endsWith("/projects")
        ? Response.json({
            projects: [
              { id: first, title: "First" },
              { id: second, title: "Created via MCP" },
            ],
          })
        : original(url, init),
    );
    await advance(60_000);
    expect(workspace.projects.map((project) => project.id)).toEqual([first, second]);
    await advance(5000);
    expect(countReads()).toEqual({ status: 1, catalog: 2 });
    act(() => {
      observeStudioSavedAt(second, Date.now());
      observeStudioSavedAt(first, Date.now());
      observeStudioSavedAt(first, Date.now() + 1);
    });
    await advance(1800);
    expect(countReads()).toEqual({ status: 2, catalog: 2 });
  } finally {
    vi.useRealTimers();
  }
});

it("pauses while hidden and coalesces foreground and online checks", async () => {
  vi.useFakeTimers();
  try {
    await mount(async () => {}, first);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(500);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(0);
    expect(countReads()).toEqual({ status: 1, catalog: 1 });
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(120_000);
    expect(countReads()).toEqual({ status: 1, catalog: 1 });
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    await advance(0);
    expect(countReads()).toEqual({ status: 2, catalog: 2 });
  } finally {
    vi.useRealTimers();
  }
});

it("refreshes only status for an active export and only the catalog for an empty session", async () => {
  vi.useFakeTimers();
  try {
    const original = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (url: string, init?: RequestInit) =>
      url.includes("/project/status?")
        ? Response.json({ ...status, exportJob: { id: "render", state: "running" } })
        : original(url, init),
    );
    await mount(async () => {}, first);
    await advance(5400);
    expect(countReads()).toEqual({ status: 4, catalog: 1 });
    fetcher.mockImplementation(original);
    fetcher.mockClear();
    history.replaceState(null, "", "/editor?session=waiting-session");
    await mount(async () => {}, undefined, "waiting-session");
    await advance(5400);
    expect(countReads()).toEqual({ status: 1, catalog: 4 });
  } finally {
    vi.useRealTimers();
  }
});

it("waits for in-flight reads before reconciling a foreground event", async () => {
  vi.useFakeTimers();
  try {
    const original = fetcher.getMockImplementation()!;
    let finish!: () => void;
    fetcher.mockImplementation((url: string, init?: RequestInit) =>
      url.includes("/project/status?")
        ? new Promise<Response>((resolve) => {
            finish = () => resolve(Response.json(status));
          })
        : original(url, init),
    );
    await mount(async () => {}, first);
    window.dispatchEvent(new Event("online"));
    await advance(1000);
    expect(countReads()).toEqual({ status: 1, catalog: 2 });
    fetcher.mockImplementation(original);
    await act(async () => finish());
    await advance(0);
    expect(countReads()).toEqual({ status: 2, catalog: 2 });
  } finally {
    vi.useRealTimers();
  }
});

it("backs off only the failing endpoint and restores its idle cadence after recovery", async () => {
  vi.useFakeTimers();
  try {
    const original = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes("/project/status?")) throw new TypeError("Disconnected");
      return original(url, init);
    });
    await mount(async () => {}, first);
    await advance(1800);
    await advance(3599);
    expect(countReads()).toEqual({ status: 2, catalog: 1 });
    expect(workspace.connectionError).toBe("Disconnected");
    fetcher.mockImplementation(original);
    await advance(1);
    expect(workspace.connectionError).toBe("");
    await advance(7200);
    expect(countReads()).toEqual({ status: 3, catalog: 1 });
  } finally {
    vi.useRealTimers();
  }
});

it("reconciles matching render events and catches up both reads after project stream reconnection", async () => {
  vi.useFakeTimers();
  try {
    await mount(async () => {}, first);
    notifyProjectActivity(second, "render-updated");
    await advance(1800);
    expect(countReads()).toEqual({ status: 1, catalog: 1 });
    notifyProjectActivity(first, "render-updated");
    notifyProjectActivity(first, "render-updated");
    await advance(1800);
    expect(countReads()).toEqual({ status: 2, catalog: 1 });
    notifyProjectActivity(first, "reconnected");
    await advance(0);
    expect(countReads()).toEqual({ status: 3, catalog: 2 });
  } finally {
    vi.useRealTimers();
  }
});

it("refreshes only the catalog when the server reports a workspace change", async () => {
  vi.useFakeTimers();
  try {
    await mount(async () => {}, first);
    notifyProjectActivity(first, "catalog-changed");
    notifyProjectActivity(first, "catalog-changed");
    await advance(0);
    expect(countReads()).toEqual({ status: 1, catalog: 2 });
  } finally {
    vi.useRealTimers();
  }
});

it("reuses the workspace list across known projects and refreshes it on a catalog event", async () => {
  vi.useFakeTimers();
  try {
    const projects = [
      { id: first, title: "First" },
      { id: second, title: "Second" },
    ];
    fetcher.mockImplementation(async (url: string) =>
      Response.json(
        url.endsWith("/projects")
          ? { activeId: first, projects }
          : { ...status, projectId: new URL(url, location.origin).searchParams.get("projectId") },
      ),
    );
    const wait = async () => {};
    function Editor({ id }: { id: string }) {
      workspace = useWorkspace(wait, id);
      return null;
    }
    for (const id of [first, second, first]) {
      await act(async () => root.render(<Editor id={id} />));
      expect(workspace.status?.projectId).toBe(id);
    }
    expect(countReads()).toEqual({ status: 3, catalog: 1 });
    notifyProjectActivity(first, "catalog-changed");
    await advance(0);
    expect(countReads()).toEqual({ status: 3, catalog: 2 });
  } finally {
    vi.useRealTimers();
  }
});

it("reconciles idle status even without a project stream and pauses reads while offline", async () => {
  vi.useFakeTimers();
  try {
    await mount(async () => {}, first);
    await advance(120_000);
    expect(countReads()).toEqual({ status: 2, catalog: 3 });
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await advance(120_000);
    expect(countReads()).toEqual({ status: 2, catalog: 3 });
    online.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await advance(0);
    expect(countReads()).toEqual({ status: 3, catalog: 4 });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps finding artifacts for a long-idle empty conversation at a bounded slower cadence", async () => {
  vi.useFakeTimers();
  try {
    history.replaceState(null, "", "/editor?session=conversation");
    let artifacts: { id: string; projectId: string }[] = [];
    fetcher.mockImplementation(async (url: string) =>
      Response.json(
        url.endsWith("/projects")
          ? { projects: [], sessions: [{ id: "conversation", artifacts }] }
          : status,
      ),
    );
    replace.mockClear();
    await mount(async () => {}, undefined, "conversation");
    await advance(31_000);
    const reads = countReads().catalog;
    await advance(14_000);
    expect(countReads().catalog).toBe(reads);
    artifacts = [{ id: "artifact", projectId: first }];
    await advance(1000);
    expect(replace).toHaveBeenCalledWith(
      `/editor/${first}?session=conversation&openArtifact=1#project/${first}`,
    );
  } finally {
    vi.useRealTimers();
  }
});

it("falls back to unscoped status and reports a stale projectId on 404/400 when fallback is enabled", async () => {
  const staleId = "2b22bcca-8aca-45c4-808b-f7920af66a48";
  const onStaleProjectId = vi.fn();
  const seenUrls: string[] = [];
  fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
    seenUrls.push(url);
    const parsed = new URL(url, location.origin);
    if (parsed.pathname.endsWith("/projects") && !init?.method) {
      return Response.json({ activeId: first, projects: [{ id: first, title: "First" }] });
    }
    if (
      parsed.pathname.endsWith("/project/status") &&
      parsed.searchParams.get("projectId") === staleId
    ) {
      return Response.json(
        { code: "PROJECT_NOT_FOUND", error: "Project was not found in this workspace." },
        { status: 404 },
      );
    }
    if (init?.method === "POST") return Response.json({ ...status, projectId: first });
    return Response.json(status);
  });
  function Harness() {
    workspace = useWorkspace(async () => {}, staleId, undefined, undefined, {
      allowUnscopedStatusFallback: true,
      onStaleProjectId,
    });
    return null;
  }
  await act(async () => root.render(<Harness />));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(onStaleProjectId).toHaveBeenCalledWith(staleId);
  expect(workspace.status?.projectId).toBe(first);
  expect(workspace.connectionError).toBe("");
  expect(seenUrls).toContain(`/motion-api/project/status?view=summary&projectId=${staleId}`);
  expect(seenUrls).toContain("/motion-api/project/status?view=summary");

  seenUrls.length = 0;
  await act(() => workspace.open("projects", first));
  expect(seenUrls.some((url) => url.includes(staleId))).toBe(false);
  expect(navigate).toHaveBeenCalledWith(`/editor/${first}#project/${first}`);
});

it("does not fall back on 404 status when editing an active project route", async () => {
  const staleId = "2b22bcca-8aca-45c4-808b-f7920af66a48";
  const onStaleProjectId = vi.fn();
  fetcher.mockImplementation(async (url: string) => {
    const parsed = new URL(url, location.origin);
    if (parsed.pathname.endsWith("/projects")) {
      return Response.json({ activeId: first, projects: [{ id: first, title: "First" }] });
    }
    return Response.json(
      { code: "PROJECT_NOT_FOUND", error: "Project was not found in this workspace." },
      { status: 404 },
    );
  });
  function Harness() {
    workspace = useWorkspace(async () => {}, staleId, undefined, undefined, {
      allowUnscopedStatusFallback: false,
      onStaleProjectId,
    });
    return null;
  }
  await act(async () => root.render(<Harness />));
  expect(onStaleProjectId).not.toHaveBeenCalled();
  expect(workspace.status).toBeNull();
  expect(workspace.connectionError).toContain("not found");
});

it("discards a retired rename receipt instead of publishing it to the new workspace catalog", async () => {
  setSwrCacheEnabledForTests(true);
  setPrivateSwrIdentity({ userId: "fixture-a", workspaceId: "workspace" });
  const receipt = Promise.withResolvers<Response>();
  let catalog = { activeId: first, projects: [{ id: first, title: "First" }] };
  fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return receipt.promise;
    return Response.json(
      url.endsWith("/projects") ? catalog : { ...status, projectId: catalog.activeId },
    );
  });
  try {
    await mount(async () => {});
    let renamed!: Promise<boolean>;
    await act(async () => {
      renamed = workspace.rename(first, "Renamed");
    });
    catalog = { activeId: second, projects: [{ id: second, title: "Second" }] };
    await act(async () => {
      setPrivateSwrIdentity({ userId: "fixture-b", workspaceId: "workspace" });
    });
    await act(async () => {
      await workspace.retryConnection();
    });
    expect(workspace.projects.map((project) => project.title)).toEqual(["Second"]);
    await act(async () => {
      receipt.resolve(
        Response.json({ activeId: first, projects: [{ id: first, title: "Renamed" }] }),
      );
      expect(await renamed).toBe(false);
    });
    expect(workspace.projects.map((project) => project.title)).toEqual(["Second"]);
    expect(readSwrCache("private", "workspace-catalog")).toMatchObject({
      activeId: second,
      projects: [{ id: second, title: "Second" }],
    });
  } finally {
    act(() => clearPrivateSwrCache());
    setSwrCacheEnabledForTests(null);
  }
});

it("keeps public catalog reads available during first account hydration", async () => {
  clearPrivateSwrCache();
  const response = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(response.promise);
  const pending = motionApi<{ items: string[] }>("/template-catalog");
  try {
    setPrivateSwrIdentity({ userId: "fixture", workspaceId: "workspace" });
    response.resolve(Response.json({ items: ["public template"] }));
    expect(await pending).toEqual({ items: ["public template"] });
  } finally {
    clearPrivateSwrCache();
  }
});

it("preserves a mutation authentication failure when a concurrent read detects session loss first", async () => {
  setPrivateSwrIdentity({ userId: "fixture", workspaceId: "workspace" });
  const response = Promise.withResolvers<Response>();
  fetcher.mockReturnValueOnce(response.promise);
  const pending = motionApi("/sessions", { method: "POST" });
  const failure = expect(pending).rejects.toMatchObject({
    status: 401,
    errorCode: "auth_required",
    authRecovery: { kind: "auth_required" },
  });
  const unauthorized = () =>
    Response.json(
      { error: "Sign in required", errorCode: "auth_required", sessionExpired: true },
      { status: 401 },
    );
  try {
    fetcher.mockResolvedValueOnce(unauthorized());
    await expect(motionApi("/projects")).rejects.toMatchObject({ status: 401 });
    response.resolve(unauthorized());
    await failure;
  } finally {
    clearPrivateSwrCache();
  }
});

it.for([
  { base: "/motion/_svc", status: 403, data: { state: "account_mismatch" }, paused: true },
  { base: "/motion/_svc", status: 403, data: { state: "workspace_mismatch" }, paused: true },
  { base: "/motion/_svc", status: 403, data: { state: "mismatch" }, paused: false },
  { base: "/motion/_svc", status: 503, data: { state: "unavailable" }, paused: true },
  { base: "/motion/_svc", status: 403, data: { code: "WORKSPACE_FORBIDDEN" }, paused: false },
  { base: "", status: 403, data: { state: "account_mismatch" }, paused: false },
  { base: "", status: 503, data: { state: "unavailable" }, paused: false },
])(
  "limits polling only for mounted gateway account failures %j",
  async (failure, { onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const host = createFakeHost({
      product: "motion",
      handlers: { "session@1": { reportAuthFailure: () => hostOk({ handled: true }) } },
    });
    onTestFinished(connectServiceBase(failure.base));
    onTestFinished(connectMotionSession(host.bridge, false));
    fetcher.mockImplementation(async () => Response.json(failure.data, { status: failure.status }));
    await mount(async () => {});
    await advance(65_000);
    if (failure.paused) {
      expect(fetcher).toHaveBeenCalledTimes(2);
      const reports = host.calls.filter(
        (call) => call.kind === "invoke" && call.method === "reportAuthFailure",
      );
      expect(reports).toMatchObject([
        { params: { status: failure.status, code: failure.data.state } },
      ]);
    } else {
      expect(fetcher.mock.calls.length).toBeGreaterThan(2);
    }
    fetcher
      .mockClear()
      .mockImplementation(async (url: string) =>
        Response.json(url.endsWith("/projects") ? { projects: [] } : status),
      );
    await act(async () => host.emit("session@1", "accountChanged", { state: "signed-out" }));
    await advance(65_000);
    if (failure.base) expect(fetcher).not.toHaveBeenCalled();
    else expect(fetcher).toHaveBeenCalled();
    fetcher.mockClear();
    await act(async () =>
      host.emit("session@1", "accountChanged", { state: "signed-in", user: { id: "next" } }),
    );
    await advance(0);
    expect(fetcher).toHaveBeenCalled();
  },
);

const unavailable = async () => Response.json({ state: "unavailable" }, { status: 503 });

it.for(["", "/motion/_svc"])(
  "retries a transient 503 after a fresh signed-in account check only when mounted (%s)",
  async (base, { onTestFinished }) => {
    const host = createFakeHost({
      product: "motion",
      state: { account: { state: "unavailable" } },
    });
    onTestFinished(connectServiceBase(base));
    onTestFinished(connectMotionSession(host.bridge, false));
    fetcher.mockImplementationOnce(unavailable).mockImplementationOnce(unavailable);
    await mount(async () => {});
    expect(workspace.serviceUnavailable).toBe(true);
    await act(async () => workspace.retryConnection());
    if (base) {
      expect(host.calls).toContainEqual(
        expect.objectContaining({ method: "getAccount", params: { refresh: true } }),
      );
      expect(countReads()).toEqual({ status: 1, catalog: 1 });
      host.state.account = { state: "signed-in", user: { id: "same" } };
      await act(async () => workspace.retryConnection());
    } else {
      expect(
        host.calls.some((call) => call.kind === "invoke" && call.method === "getAccount"),
      ).toBe(false);
    }
    expect(countReads()).toEqual({ status: 2, catalog: 2 });
    expect(workspace.serviceUnavailable).toBe(false);
    expect(workspace.status?.projectId).toBe(first);
  },
);

it.for(["unhandled", "failed", "rejected", "success"])(
  "resumes suspended polling after %s without an account change",
  async (mode, { onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const host = createFakeHost({
      product: "motion",
      handlers: {
        "session@1": {
          reportAuthFailure: () => {
            if (mode === "failed") return hostErr("INVALID_PARAMS", "Unsupported");
            return hostOk({ handled: mode === "success" });
          },
        },
      },
    });
    onTestFinished(connectServiceBase("/motion/_svc"));
    onTestFinished(connectMotionSession(host.bridge, false));
    if (mode === "rejected") {
      onTestFinished(
        connectServiceSession({
          ...getSessionClient()!,
          reportAuthFailure: async () => {
            throw new Error("Host unavailable");
          },
        }),
      );
      vi.spyOn(console, "warn").mockImplementation(() => {});
    }
    fetcher.mockImplementationOnce(unavailable).mockImplementationOnce(unavailable);
    await mount(async () => {});
    if (mode === "success") {
      await advance(65_000);
      expect(countReads()).toEqual({ status: 1, catalog: 1 });
      await motionApi("/integration");
    }
    await advance(5_000);
    expect(countReads()).toEqual({ status: 2, catalog: 2 });
    expect(workspace.serviceUnavailable).toBe(false);
  },
);
