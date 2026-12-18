import { createContext, useCallback, useContext, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { bindMotionPortalContainer, motionPortalContainer } from "./motionDomTarget";

const MotionDomContext = createContext<{ container: HTMLDivElement; hosted: boolean; siteSidebar: boolean } | null>(null);
export const OverlayPortalContext = createContext<RefObject<HTMLDivElement | null> | null>(null);

export function MotionDomScope({
  hosted = false,
  siteSidebar = false,
  children,
}: {
  hosted?: boolean;
  siteSidebar?: boolean;
  children: ReactNode;
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const bind = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    setContainer(node);
    return bindMotionPortalContainer(node);
  }, []);
  return (
    <>
      {container && (
        <MotionDomContext.Provider value={{ container, hosted, siteSidebar }}>
          {children}
        </MotionDomContext.Provider>
      )}
      <div data-motion-portals="" ref={bind} />
    </>
  );
}

export function useMotionPortalContainer(): HTMLElement {
  return useContext(MotionDomContext)?.container ?? motionPortalContainer();
}

export function useHostedMotion(): boolean {
  return useContext(MotionDomContext)?.hosted ?? false;
}

export function useSiteSidebar(): boolean {
  return useContext(MotionDomContext)?.siteSidebar ?? false;
}

export function useOverlayPortalContainer() {
  const overlay = useContext(OverlayPortalContext);
  const container = useMotionPortalContainer();
  return overlay ?? container;
}

export function createMotionPortal(children: ReactNode, doc?: Document) {
  return createPortal(children, motionPortalContainer(doc));
}
