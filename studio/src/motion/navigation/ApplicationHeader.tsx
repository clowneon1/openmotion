import { useContext, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { ExploreCommunity } from "../../../../shared/studio-catalog";
import { useSiteSidebar } from "../../utils/motionDom";
import { StandaloneSlotsContext } from "../StandaloneSlotsContext";
import { useWorkspaceChrome } from "../runtime/WorkspaceChromeContext";
import { useDesktopChrome } from "@/shell/host";
import { WorkspaceResourceActions } from "../WorkspaceResourceActions";
import { GitHubLink } from "../billing/GitHubLink";
import { CommunityLink } from "../runtime/CommunityLink";
import { CreativeNavigation, type CreativeNavigationProps } from "./CreativeNavigation";
import { WorkspaceSearch } from "./WorkspaceSearch";
import { WorkspaceHeaderBrand } from "./WorkspaceHeaderBrand";
import type { SettingsSection } from "./workspacePageRouting";

type ApplicationHeaderProps = CreativeNavigationProps & {
  onSkill: (id: string) => void;
  atExploreHome: boolean;
  shellSlots: boolean;
  portalContainer?: RefObject<HTMLDivElement | null>;
  settings: SettingsSection | null;
  openSettings: (section: SettingsSection) => void;
  onBrandKit?: () => void;
  openAsset: (assetId: string, version: string) => void;
  onCommunity: (community: ExploreCommunity) => void;
};

export function ApplicationHeader(props: ApplicationHeaderProps) {
  return useSiteSidebar() ? null : <WorkspaceHeader {...props} />;
}

function WorkspaceHeader({
  portalContainer,
  shellSlots,
  settings,
  atExploreHome,
  onSkill,
  openAsset,
  onCommunity,
  openSettings,
  onBrandKit,
  ...navigation
}: ApplicationHeaderProps) {
  const { openAssets, openHome } = useWorkspaceChrome();
  const header = useRef<HTMLElement>(null);
  const { headerBrand: HeaderBrand, headerActions: HeaderActions } =
    useContext(StandaloneSlotsContext);
  const hosted = shellSlots && !HeaderBrand && !HeaderActions;
  const desktopChrome = useDesktopChrome(Boolean(HeaderActions));
  const [compactActions, setCompactActions] = useState(false);
  const desktopInsetTotal = desktopChrome ? desktopChrome.insetLeft + desktopChrome.insetRight : 0;
  const compactActionThreshold = desktopInsetTotal > 0 ? 640 : 560;
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) =>
      setCompactActions(entry.contentRect.width <= compactActionThreshold),
    );
    observer.observe(header.current!);
    return () => observer.disconnect();
  }, [compactActionThreshold]);

  function workspaceActions(closeMenu?: () => void) {
    return (
      <>
        <WorkspaceSearch
          container={portalContainer}
          onChoose={closeMenu}
          onSkill={onSkill}
          destination={navigation.destination}
          onLibrary={openAssets}
          onAccount={() => openSettings("account")}
          onAsset={openAsset}
          onScene={navigation.onNavigate}
          onStudio={navigation.onChooseStudio}
          onCommunity={onCommunity}
        />
        <WorkspaceResourceActions
          portalContainer={portalContainer}
          onBrandKit={onBrandKit}
          brandKitOpen={settings === "brand-kit"}
          closeMenu={closeMenu}
        />
      </>
    );
  }

  return (
    <header
      ref={header}
      className="om-app-header"
      data-od-header-variant={hosted ? "account-menu" : undefined}
    >
      {hosted && <WorkspaceHeaderBrand atExploreHome={atExploreHome} openHome={openHome} />}
      {hosted && <div data-od-header-slot="brand" />}
      {HeaderBrand && <HeaderBrand atExploreHome={atExploreHome} openHome={openHome} />}
      <CreativeNavigation
        {...navigation}
        portalContainer={portalContainer}
        overflowActions={compactActions ? workspaceActions : undefined}
      />
      <div className="om-app-header-actions">
        {!compactActions && workspaceActions()}
        {hosted && (
          <div className="om-app-header-links">
            <CommunityLink />
            <GitHubLink />
          </div>
        )}
        {hosted && <div data-od-header-slot="actions" />}
        {HeaderActions && (
          <HeaderActions
            settings={settings}
            openSettings={openSettings}
            trackingPage={navigation.trackingPage}
          />
        )}
      </div>
    </header>
  );
}
