// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { StrictMode, act } from "react";
import { createRoot } from "react-dom/client";
import { createFakeHost } from "@opendesignai/contracts/testing";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { buildCloudIntegrationInfo } from "../../../../shared/integration";
import { serviceRoutePath } from "../../../../shared/motion-service-url";
import { gameCatalogPath } from "../../../../shared/game-contract";
import { connectLegacyTracking } from "../../legacy-host/tracking";
import { StudioRouterProvider } from "../router/createAppRouter";
import { preloadAllWorkspacePages } from "../router/lazyPages";
import { setCloudFeatureOverridesForTest } from "../runtime/cloudFeatures";
import { setCachedCloudDisklessMode } from "../runtime/cloudRuntime";
import { navigateWorkspaceHistory } from "../runtime/workspaceHistory";
import { mount } from "../App";
import { resetBannerDismissal, setCampaignsEnabled } from "../campaign";
import { LegacyStudioSlots } from "../../legacy-host/LegacyStudioSlots";
import { MotionApp } from "../MotionApp";
import { MotionAppShell } from "../runtime/MotionAppShell";
import { trackMotion } from "../../legacy-shell/tracking/tracking";
import { finishExplorePosterPaint } from "../workspacePageTestHelpers";

vi.mock("../../legacy-shell/tracking/tracking", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../legacy-shell/tracking/tracking")>()),
  trackMotion: vi.fn(async () => "queued"),
}));

vi.mock("../shell/applicationChrome", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shell/applicationChrome")>()),
  WorkspaceUtilityActions: () => null,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => preloadAllWorkspacePages());

beforeEach(() => {
  setCachedCloudDisklessMode(false);
  setCampaignsEnabled(true);
  resetBannerDismissal();
  vi.mocked(trackMotion).mockClear();
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-22T10:00:00+08:00"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: "Sign in required" }, { status: 401 })),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setCampaignsEnabled(false);
  setCloudFeatureOverridesForTest(null);
  history.replaceState(null, "", "/");
});

it.each([
  { name: "standalone", basePath: "/", mounted: false },
  { name: "mounted at /", basePath: "/", mounted: true },
  { name: "mounted at /motion", basePath: "/motion", mounted: true },
])("renders and tracks Motion navigation in $name", async ({ basePath, mounted }) => {
  const href = (path: string) => (basePath === "/" ? path : basePath + path);
  history.replaceState(null, "", basePath === "/" ? "/motion" : basePath);
  const host = document.createElement("section");
  if (mounted) host.dataset.feedbackModal = "";
  const container = document.createElement("div");
  container.dataset.odProduct = "motion";
  host.append(container);
  document.body.append(host);
  const shell = mounted ? createFakeHost({ product: "motion", basePath }) : null;
  const disconnect = shell ? undefined : connectLegacyTracking();
  const trackingCalls = () =>
    shell
      ? shell.state.tracked.map(({ event, properties }) => [event, properties ?? {}] as const)
      : vi.mocked(trackMotion).mock.calls;
  let unmount: (() => void) | undefined;
  try {
    await act(async () => {
      if (shell) {
        unmount = mount(container, shell.context()).unmount;
      } else {
        const root = createRoot(container);
        unmount = () => root.unmount();
        root.render(
          <StrictMode>
            <MotionAppShell>
              <StudioRouterProvider>
                <LegacyStudioSlots>
                  <MotionApp />
                </LegacyStudioSlots>
              </StudioRouterProvider>
            </MotionAppShell>
          </StrictMode>,
        );
      }
    });

    const navigation = container.querySelector<HTMLElement>('nav[aria-label="Creative studio"]');
    expect(navigation).not.toBeNull();
    const header = container.querySelector(".om-app-header")!;
    expect(header.getAttribute("data-od-header-variant")).toBe(mounted ? "account-menu" : null);
    expect(header.querySelectorAll(".om-app-brand")).toHaveLength(1);
    expect(header.querySelector('[aria-label="Join OpenMotion on Discord"]')).not.toBeNull();
    expect(header.querySelector('[aria-label="OpenMotion on GitHub"]')).not.toBeNull();
    expect(
      [...container.querySelectorAll("header [data-od-header-slot]")].map((slot) =>
        slot.getAttribute("data-od-header-slot"),
      ),
    ).toEqual(mounted ? ["brand", "actions"] : []);
    expect(container.querySelector(".om-account-trigger") !== null).toBe(!mounted);
    expect(container.querySelector('[aria-label="Black Friday campaign banner"]') !== null).toBe(
      !mounted,
    );
    const motionViews = () =>
      trackingCalls().filter(
        ([event, properties]) =>
          event === "page_view" && "studio_id" in properties && properties.studio_id === "motion",
      );
    expect(motionViews()).toEqual([
      [
        "page_view",
        expect.objectContaining({
          page_name: "creative_studio",
          landing: true,
          nav_layout: "top",
          has_project: false,
        }),
      ],
    ]);

    const mcpMenu = navigation?.querySelector<HTMLButtonElement>(
      'button[aria-label="Generate with Open Design MCP"]',
    );
    expect(mcpMenu).toBeDefined();
    await act(async () => mcpMenu?.click());
    const popup = document.querySelector(
      '[role="dialog"][aria-label="Generate with Open Design MCP"]',
    );
    expect(popup).not.toBeNull();
    expect(container.contains(popup)).toBe(mounted);

    const explore = navigation?.querySelector<HTMLButtonElement>('button[aria-label="Explore"]');
    expect(explore).toBeDefined();
    await act(async () => explore?.click());
    expect(location.pathname).toBe(href("/explore"));
    const exploreClicks = trackingCalls().filter(
      ([event, properties]) =>
        event === "ui_click" && "element" in properties && properties.element === "nav_explore",
    );
    expect(exploreClicks).toEqual([
      [
        "ui_click",
        expect.objectContaining({
          page_name: "creative_studio",
          area: "creative_nav",
          nav_target: "explore",
          nav_layout: "top",
        }),
      ],
    ]);

    await act(async () => navigateWorkspaceHistory(href("/explore?medium=video")));
    const exploreViews = trackingCalls().filter(
      ([event, properties]) =>
        event === "page_view" && "page_name" in properties && properties.page_name === "explore",
    );
    expect(exploreViews).toHaveLength(1);
    await act(async () => navigateWorkspaceHistory(href("/motion")));
    expect(motionViews()).toHaveLength(2);
  } finally {
    await act(async () => unmount?.());
    disconnect?.();
    host.remove();
  }
});

async function withMountedEditor(
  check: (target: HTMLDivElement, shell: ReturnType<typeof createFakeHost>) => Promise<void>,
  options?: { serviceBase: string; home: boolean; basePath?: string; siteSidebar?: string },
) {
  const projectId = "11111111-1111-1111-1111-111111111111";
  const artifact = { id: projectId, projectId, kind: "motion-project", title: "First project" };
  const session = { id: projectId, artifacts: [artifact] };
  const fallback = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const { pathname } = new URL(String(input), location.origin);
    const [, prefix, resource, id, action] = serviceRoutePath(pathname).split("/");
    if (prefix !== "motion-api") return fallback(input, init);
    if (resource === "projects" && !id) {
      return Response.json({ activeId: projectId, projects: [artifact], sessions: [session] });
    }
    if (resource === "sessions" && id === projectId && !action) return Response.json(session);
    if (resource === "projects" && id === projectId && action === "open") {
      return Response.json({ projectId, revision: "r" });
    }
    return fallback(input, init);
  });
  const basePath = options?.basePath ?? "/motion";
  history.replaceState(null, "", options?.home ? basePath : `${basePath}/editor/${projectId}`);
  const target = document.createElement("div");
  target.dataset.odProduct = "motion";
  if (options?.siteSidebar !== undefined) target.dataset.odSiteSidebar = options.siteSidebar;
  document.body.append(target);
  let unmount: (() => void) | undefined;
  const shell = createFakeHost({
    product: "motion",
    basePath,
    locale: "en",
    env: { features: { diskless: false } },
  });
  try {
    await act(async () => {
      const ctx = shell.context();
      const env = options ? { ...ctx.env, serviceBase: options.serviceBase } : ctx.env;
      unmount = mount(target, { ...ctx, env }).unmount;
    });
    await check(target, shell);
  } finally {
    await act(async () => unmount?.());
    target.remove();
  }
}

it("sends mounted settings to the shell and opens Brand Kit within Motion", async () => {
  setCloudFeatureOverridesForTest({ brandKit: true, localAgents: true });
  await withMountedEditor(async (target, shell) => {
    const settingsCalls = () =>
      shell.state.chrome.filter(({ method }) => method === "openSettings");
    const editor = location.pathname;
    for (const [label, section] of [
      ["Settings", "general"],
      ["Model gateway", "providers"],
      ["Help", "help"],
    ]) {
      await act(async () => navigateWorkspaceHistory(editor));
      const button = target.querySelector<HTMLButtonElement>(
        `.motion-sidebar button[aria-label="${label}"]`,
      );
      expect(button, label).not.toBeNull();
      await act(async () => button!.click());
      expect.soft(settingsCalls().at(-1)?.params).toEqual({ section });
      expect.soft(location.pathname).toBe(editor);
    }

    await act(async () => {
      shell.state.account = { state: "signed-out" };
      shell.emit("session@1", "accountChanged", shell.state.account);
      await navigateWorkspaceHistory("/model-hub/gemini-4");
    });
    const modelSignIn = target.querySelector<HTMLButtonElement>(
      ".om-model-hub-hero button[data-primary]",
    );
    expect(modelSignIn).not.toBeNull();
    await act(async () => modelSignIn!.click());
    expect.soft(settingsCalls().at(-1)?.params).toEqual({ section: "account" });
    expect.soft(location.pathname).toBe("/motion/model-hub/gemini-4");

    await act(async () => navigateWorkspaceHistory("/explore"));
    await act(async () => {
      await shell.bridge.invoke("events@1", "publish", { topic: "motion:agents-open" });
    });
    expect.soft(settingsCalls().at(-1)?.params).toEqual({ section: "local" });
    expect.soft(location.pathname).toBe("/motion/explore");

    await act(async () => navigateWorkspaceHistory("/explore"));
    const callsBeforeBrandKit = settingsCalls().length;
    const brandKit = target.querySelector<HTMLButtonElement>(
      '.om-app-header button[aria-label="Brand Kit"]',
    );
    expect(brandKit).not.toBeNull();
    await act(async () => brandKit!.click());
    expect.soft(settingsCalls()).toHaveLength(callsBeforeBrandKit);
    expect.soft(location.pathname).toBe("/motion/brand-kit");
  });
});

it("opens the project row actions inside the Motion mount", async () => {
  await withMountedEditor(async (target) => {
    const actions = target.querySelector<HTMLButtonElement>(
      '.motion-sidebar button[aria-label="Actions for First project"]',
    );
    expect(actions).not.toBeNull();
    await act(async () => actions!.click());
    const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find(
      (element) => element.textContent === "Export project",
    );
    expect(item).toBeDefined();
    expect(target.contains(item!)).toBe(true);
  });
});

it("opens the header resource and search tooltips inside the Motion mount", async () => {
  await withMountedEditor(async (target) => {
    for (const label of ["Workspace assets", "Search workspace"]) {
      const trigger = target.querySelector<HTMLButtonElement>(
        `.om-app-header button[aria-label="${label}"]`,
      );
      expect(trigger).not.toBeNull();
      await act(async () => trigger!.focus());
      const tooltip = Array.from(document.querySelectorAll('[role="tooltip"]')).find(
        (element) => element.textContent === label,
      );
      expect(tooltip, label).toBeDefined();
      expect.soft(target.contains(tooltip!), label).toBe(true);
      await act(async () => trigger!.blur());
    }
  });
});

async function withMountedPage(
  path: string,
  check: (element: HTMLDivElement, shell: ReturnType<typeof createFakeHost>) => Promise<void>,
) {
  history.replaceState(null, "", "/motion" + path);
  const element = document.createElement("div");
  document.body.append(element);
  const shell = createFakeHost({ product: "motion", basePath: "/motion" });
  const app = mount(element, shell.context());
  try {
    await act(async () => app.ready);
    await check(element, shell);
  } finally {
    await act(async () => app.unmount());
    element.remove();
  }
}

it.each(["/studios/game", "/game", "/?page=game&tracking_context=legacy"])(
  "opens Game Studio from %s and tracks its arrival once",
  async (path) => {
    await withMountedPage(path, async (element, shell) => {
      expect(element.querySelector('section[aria-label="Game Studio"]')).not.toBeNull();
      expect(location.pathname).toBe("/motion/studios/game");
      if (path.includes("tracking_context"))
        expect(location.search).toBe("?tracking_context=legacy");
      expect(
        shell.state.tracked.filter(
          ({ event, properties }) => event === "page_view" && properties?.studio_id === "game",
        ),
      ).toEqual([
        expect.objectContaining({
          properties: expect.objectContaining({
            page_name: "creative_studio",
            product_surface: "opengame",
            landing: true,
            nav_layout: "top",
            has_project: false,
          }),
        }),
      ]);
    });
  },
);

it("links to Game Studio from creative navigation, Explore and Assets", async () => {
  setCloudFeatureOverridesForTest({ cloudHostedGames: true });
  const fallback = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) =>
    new URL(String(input), location.origin).pathname === gameCatalogPath
      ? Response.json({ games: [] })
      : fallback(input, init),
  );
  await withMountedPage("/explore", async (element) => {
    await finishExplorePosterPaint();
    const click = async (selector: string) => {
      const button = element.querySelector<HTMLButtonElement>(selector);
      expect(button, selector).not.toBeNull();
      await act(async () => button!.click());
    };
    expect
      .soft(
        element.querySelector('nav[aria-label="Creative studio"] button[aria-label="Game Studio"]'),
      )
      .not.toBeNull();
    expect
      .soft(
        [...element.querySelectorAll("main button")].some((button) =>
          button.textContent?.includes("Game Studio"),
        ),
      )
      .toBe(true);
    await act(async () => navigateWorkspaceHistory("/assets"));
    const games = [...element.querySelectorAll("button")].find(
      (button) => button.textContent === "Games",
    );
    expect(games).toBeDefined();
    await act(async () => games!.click());
    await click(".om-asset-empty button");
    expect(location.pathname).toBe("/motion/studios/game");
  });
});

it("lets the Fable model hub open a curated game in mounted Game Studio", async () => {
  await withMountedPage("/model-hub/fable-5-2", async (element) => {
    const play = element.querySelector<HTMLButtonElement>(
      'section[aria-label="Curated Fable 5.2 games"] button[aria-label^="Try game:"]',
    );
    expect(play).not.toBeNull();
    await act(async () => play!.click());
    expect(location.pathname).toBe("/motion/studios/game");
    expect(element.querySelector("iframe")).not.toBeNull();
  });
});

it("opens Super Agent and the MCP catalogue link within the Motion mount", async () => {
  const integration = buildCloudIntegrationInfo({
    publicOrigin: "https://studio.example.test",
    version: "1",
    workspaceId: "fixture",
    authMode: "oidc",
    oauth2Enabled: true,
    patEnabled: true,
    tools: [],
  });
  const fallback = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) =>
    new URL(String(input), location.origin).pathname.endsWith("/integration")
      ? Response.json(integration)
      : fallback(input, init),
  );
  await withMountedPage("/?page=agent&embed=1", async (element, shell) => {
    expect(location.pathname).toBe("/motion/agent");
    expect(location.search).toBe("?embed=1");
    expect(shell.state.title).toContain("Super Agent");

    const workbuddy = element.querySelector<HTMLButtonElement>(
      '[data-testid="superagent-client-chip-workbuddy"]',
    );
    expect(workbuddy).not.toBeNull();
    await act(async () => workbuddy!.click());
    const patSettings = element.querySelector<HTMLButtonElement>(
      '[data-testid="workbuddy-pat-settings-link"]',
    );
    expect(patSettings).not.toBeNull();
    await act(async () => patSettings!.click());
    expect(shell.state.chrome).toContainEqual({
      method: "openSettings",
      params: { section: "account" },
    });
    expect(location.pathname).toBe("/motion/agent");

    await act(async () => navigateWorkspaceHistory("/mcp-setup"));
    const gameStudioLink = [...element.querySelectorAll("button")].find(
      (button) => button.textContent === "Explore 375+ OpenGame templates",
    );
    expect(gameStudioLink).toBeDefined();
    await act(async () => gameStudioLink!.click());
    expect(location.pathname).toBe("/motion/studios/game");
  });
});

it.each([false, true])(
  "hands off mounted Explore, brand and Game Studio clicks without committing a local route (home: %s)",
  async (home) => {
    await withMountedEditor(
      async (target, shell) => {
        const before = location.href;
        const push = vi.spyOn(history, "pushState");
        const replace = vi.spyOn(history, "replaceState");
        for (const [label, path] of [
          ["Explore", "/motion/explore"],
          ["OpenDesign · Back to Explore", "/motion/explore"],
          ["Game Studio", "/motion/studios/game"],
        ] as const) {
          const button = target.querySelector<HTMLButtonElement>(
            'button[aria-label="' + label + '"]',
          );
          expect(button, label).toBeTruthy();
          shell.state.chrome.length = 0;
          await act(async () => button!.click());
          const exits = shell.state.chrome.filter(({ method }) => method === "navigate");
          expect(exits, label).toHaveLength(1);
          const to = (exits[0].params as { to: string }).to;
          expect(new URL(to, location.href).pathname).toBe(path);
          expect(location.href).toBe(before);
          expect(push).not.toHaveBeenCalled();
          expect(replace).not.toHaveBeenCalled();
        }
      },
      { serviceBase: "/motion/_svc", home },
    );
  },
);

const merged = { basePath: "/studio/motion", serviceBase: "/studio/_api/motion" };

it.each([
  { ...merged, siteSidebar: "true", header: false },
  { ...merged, siteSidebar: undefined, header: true },
  { ...merged, siteSidebar: "false", header: true },
  { basePath: "/motion", serviceBase: "/motion/_svc", siteSidebar: "true", header: true },
])(
  "selects site navigation at $basePath with sidebar=$siteSidebar",
  async ({ header, ...options }) => {
    await withMountedEditor(
      async (target) => {
        expect(target.querySelector("h1")?.textContent).toContain("Motion Studio");
        for (const selector of [
          ".om-app-header",
          ".om-app-brand",
          'nav[aria-label="Creative studio"]',
          ".om-workspace-search-trigger",
          '[data-od-header-slot="actions"]',
        ]) {
          expect(target.querySelectorAll(selector), selector).toHaveLength(header ? 1 : 0);
        }
      },
      { ...options, home: true },
    );
  },
);

it("keeps the project panel and its tools under the site sidebar", async () => {
  await withMountedEditor(
    async (target) => {
      expect(target.querySelector(".om-app-header")).toBeNull();
      const panel = target.querySelector("#om-project-navigation");
      expect(panel?.textContent).toContain("First project");
      expect(panel?.querySelector('[aria-label="Settings"]')).toBeTruthy();
    },
    { ...merged, home: false, siteSidebar: "true" },
  );
});
