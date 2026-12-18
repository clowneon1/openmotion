import { Suspense, type ReactNode } from "react";
import { createRoot, type Root, type RootOptions } from "react-dom/client";
import { IconContext } from "@phosphor-icons/react";
import { createShellSdk } from "@opendesignai/shell-sdk";
import { negotiateLocale, type MountContext, type MountHandle } from "@opendesignai/contracts";
import { Outlet, RouterProvider, useLocation, useNavigate } from "react-router";
import { MotionApp } from "./MotionApp";
import { MotionShellProvider } from "./MotionShellProvider";
import { createStudioLoad, StudioLoadContext } from "./pageViews";
import { MotionAppShell } from "./runtime/MotionAppShell";
import { ensureLocaleLoaded, I18nProvider, languages } from "@/shell/i18n";
import { tracker } from "@/shell/tracking";
import { setCampaignsEnabled } from "./campaign";
import { HostedCampaignProvider } from "./campaign/hostedCampaign";
import { connectWorkspaceRouter, createAppRouter } from "./router/createAppRouter";
import { MotionNotFoundPage } from "./navigation/MotionNotFoundPage";
import { connectHostRuntime, motionBasePath, type PreviewHost } from "./hostRuntime";
import { bindMountedPreviewRoot } from "../player/previewReloading";
import type { SessionConfirmationHost } from "./runtime/diagnosticRequests";
import { connectMotionSession } from "./sessionSdk";
import { readIconTokens } from "../styles/iconTokens";
import { bindMountedStudioTheme, StudioThemeRoot } from "../utils/studioTheme";
import { MotionDomScope } from "../utils/motionDom";
import { startMotionStorage } from "./storage";
import { connectSwrCache } from "./swrCache";
import { createStudioPendingEdits } from "../utils/studioPendingEdits";
import { createWorkspaceHistory } from "./runtime/workspaceHistory";
import { ExploreReturnContext, startExploreReturn } from "./exploreReturn";
import { createMagi2ModalSignal } from "./campaign/magi2LaunchModalConfig";

function MotionNotFound() {
  const navigate = useNavigate();
  return (
    <Suspense fallback={null}>
      <MotionNotFoundPage onExplore={() => void navigate("/explore", { replace: true })} />
    </Suspense>
  );
}

function MountedMotion({
  basename,
  load,
}: {
  basename: string;
  load: ReturnType<typeof createStudioLoad>;
}) {
  const { pathname } = useLocation();
  if (
    basename !== "/" &&
    !(pathname === "/" && window.location.pathname === basename) &&
    !window.location.pathname.startsWith(basename + "/")
  ) {
    return <MotionNotFound />;
  }
  return (
    <StudioLoadContext.Provider value={load}>
      <MotionApp mounted />
      <Outlet />
    </StudioLoadContext.Provider>
  );
}

type StandaloneMountOptions = {
  rootOptions: RootOptions;
  wrapRoot: (app: ReactNode) => ReactNode;
  overlay: ReactNode;
  watchStorage?: Parameters<typeof startMotionStorage>[1];
  beforeRender?: () => void;
};

export function mount(
  el: HTMLElement,
  ctx: MountContext & PreviewHost & SessionConfirmationHost,
  standalone?: StandaloneMountOptions,
): MountHandle & { ready: Promise<void> } {
  const basePath = motionBasePath(ctx.env, ctx.basePath);
  if (basePath !== ctx.basePath) ctx = { ...ctx, basePath };
  let rendered: MountHandle | undefined;
  let unmounting: Promise<void> | undefined;
  const storage = startMotionStorage(ctx.bridge, standalone?.watchStorage);
  let disconnectSwrCache: (() => void) | undefined;
  let disconnectSession: ReturnType<typeof connectMotionSession> | undefined;
  let disconnectRuntime: (() => void) | undefined;
  let exploreReturn: ReturnType<typeof startExploreReturn> | undefined;
  function unmount() {
    return (unmounting ??= (async () => {
      try {
        exploreReturn?.release(disconnectSession?.isAnonymous() ?? false);
        rendered?.unmount();
      } finally {
        disconnectSession?.();
        disconnectRuntime?.();
        disconnectSwrCache?.();
        await storage.unmount();
      }
    })());
  }
  try {
    disconnectSwrCache = connectSwrCache(Boolean(standalone));
    const session = connectMotionSession(
      ctx.bridge,
      Boolean(standalone),
      ctx.env.features.diskless,
      true,
    );
    disconnectSession = session;
    session.watchConfirmation?.(ctx);
    disconnectRuntime = connectHostRuntime(ctx.env, !standalone, basePath, ctx);
    const locale = standalone
      ? undefined
      : negotiateLocale(
          ctx.locale,
          languages.map(({ locale }) => locale),
        );
    const localeReady =
      locale &&
      ensureLocaleLoaded(locale).catch(() => {
        // fail-open: The language provider can render English when its dictionary cannot load.
      });
    exploreReturn = !standalone ? startExploreReturn(ctx.basePath, el, locale) : undefined;
    const ready = Promise.all([
      storage.ready,
      localeReady,
      exploreReturn?.prepare?.(session.verifyAnonymous),
    ])
      .then(() => {
        if (unmounting || !storage.isCurrent()) {
          session();
          return;
        }
        session.connect();
        standalone?.beforeRender?.();
        rendered = renderMotion(el, ctx, standalone, exploreReturn);
      })
      .catch(async (error: unknown) => {
        await unmount();
        throw error;
      });
    return { unmount, ready };
  } catch (error) {
    void Promise.allSettled([storage.ready, unmount()]);
    throw error;
  }
}

function renderMotion(
  el: HTMLElement,
  ctx: MountContext,
  standalone?: StandaloneMountOptions,
  exploreReturn?: ReturnType<typeof startExploreReturn>,
): MountHandle {
  const product = !standalone;
  setCampaignsEnabled(!product);
  const router = createAppRouter(
    <MountedMotion basename={ctx.basePath} load={createStudioLoad()} />,
    {
      basename: ctx.basePath,
      product,
      notFound: <MotionNotFound />,
    },
  );
  const mountRoot = standalone ? el : el.ownerDocument.createElement("div");
  let unbindMountRoot: (() => void) | undefined;
  if (!standalone) {
    mountRoot.className = "om-root";
    mountRoot.dataset.odProduct = "motion";
    mountRoot.style.height = "100%";
    mountRoot.dataset.motionUi = "";
    mountRoot.dataset.motionStudio = "";
    const unbindTheme = bindMountedStudioTheme(mountRoot);
    const unbindPreviewRoot = bindMountedPreviewRoot(mountRoot);
    unbindMountRoot = () => {
      unbindTheme();
      unbindPreviewRoot();
      mountRoot.remove();
    };
  }
  const scope = {
    edits: createStudioPendingEdits(mountRoot),
    history: createWorkspaceHistory(),
    modal: createMagi2ModalSignal(),
  };
  let disconnect = () => router.dispose();
  let disconnectTracker: (() => void) | undefined;
  let root: Root | undefined;
  function unmount() {
    try {
      root?.unmount();
    } finally {
      scope.edits.dispose();
      unbindMountRoot?.();
      disconnectTracker?.();
      disconnect();
    }
  }

  try {
    disconnect = connectWorkspaceRouter(
      router,
      { product, nativeHistoryFallback: false, chrome: createShellSdk(ctx.bridge, []).chrome },
      scope.history,
    );
    disconnectTracker = tracker.connect(ctx);
    if (standalone) {
      root = createRoot(el, standalone.rootOptions);
      root.render(
        standalone.wrapRoot(
          <MotionShellProvider context={ctx} scope={scope}>
            <I18nProvider>
              <IconContext.Provider value={readIconTokens()}>
                <MotionDomScope>
                  <MotionAppShell>
                    <RouterProvider router={router} />
                    {standalone.overlay}
                  </MotionAppShell>
                </MotionDomScope>
              </IconContext.Provider>
            </I18nProvider>
          </MotionShellProvider>,
        ),
      );
      return { unmount };
    }
    el.append(mountRoot);
    root = createRoot(mountRoot);
    root.render(
      <MotionShellProvider context={ctx} scope={scope}>
        <I18nProvider>
          <StudioThemeRoot.Provider value={mountRoot}>
            <IconContext.Provider value={readIconTokens(mountRoot)}>
              <MotionDomScope
                hosted
                siteSidebar={
                  ctx.basePath === "/studio/motion" && el.dataset.odSiteSidebar === "true"
                }
              >
                <MotionAppShell languageRoot={mountRoot}>
                  <HostedCampaignProvider>
                    <ExploreReturnContext.Provider value={exploreReturn}>
                      <RouterProvider router={router} />
                    </ExploreReturnContext.Provider>
                  </HostedCampaignProvider>
                </MotionAppShell>
              </MotionDomScope>
            </IconContext.Provider>
          </StudioThemeRoot.Provider>
        </I18nProvider>
      </MotionShellProvider>,
    );
    return { unmount };
  } catch (error) {
    unmount();
    throw error;
  }
}
