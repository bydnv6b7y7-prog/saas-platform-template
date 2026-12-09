import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2";
import { useEffect, useLayoutEffect, useRef } from "react";

import { resolveAssistantSurfaceState } from "@/lib/assistant-surface-state";

import {
  COMPACT_ASSISTANT_QUERY,
  SIDEBAR_ID,
  focusHistoryTrigger,
  visibleFocusableElements,
} from "./context";

export function useAssistantSurface({
  open,
  onOpenChange,
  historyOpen,
  setHistoryOpen,
  label,
  closeOnUnmount = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  historyOpen: boolean;
  setHistoryOpen: (open: boolean) => void;
  label: string;
  closeOnUnmount?: boolean;
}) {
  const configuration = useCopilotChatConfiguration();
  const isModalOpen = configuration?.isModalOpen;
  const setModalOpen = configuration?.setModalOpen;

  const setModalOpenRef = useRef(setModalOpen);
  setModalOpenRef.current = setModalOpen;

  useLayoutEffect(() => {
    if (!setModalOpen || isModalOpen === open) return;
    setModalOpen(open);
  }, [isModalOpen, open, setModalOpen]);

  useEffect(() => {
    if (!closeOnUnmount) return;
    return () => setModalOpenRef.current?.(false);
  }, [closeOnUnmount]);

  useLayoutEffect(() => {
    if (typeof window === "undefined") return;

    const media = window.matchMedia(COMPACT_ASSISTANT_QUERY);
    const appShell = document.querySelector<HTMLElement>("[data-app-shell]");
    const sidebar = document.querySelector<HTMLElement>(
      "[data-testid='copilot-sidebar']",
    );
    const previousAppShellInert = appShell?.inert ?? false;
    const previousSidebarInert = sidebar?.inert ?? false;
    const previousRole = sidebar?.getAttribute("role");
    const previousAriaLabel = sidebar?.getAttribute("aria-label");
    const viewport = window.visualViewport;

    if (sidebar) {
      sidebar.id = SIDEBAR_ID;
      sidebar.setAttribute("aria-label", label);
    }

    const clearViewport = () => {
      if (!sidebar) return;
      sidebar.style.removeProperty("--assistant-viewport-top");
      sidebar.style.removeProperty("--assistant-viewport-height");
      delete sidebar.dataset.assistantVisualViewport;
    };

    // On iOS the keyboard can both shrink and pan the visual viewport. Fit the
    // whole conversation so the scroll view and its composer share one bottom.
    const updateViewport = () => {
      if (!sidebar) return;
      if (open && media.matches && viewport?.scale === 1 && viewport.height > 0) {
        sidebar.style.setProperty("--assistant-viewport-top", `${viewport.offsetTop}px`);
        sidebar.style.setProperty("--assistant-viewport-height", `${viewport.height}px`);
        sidebar.dataset.assistantVisualViewport = "";
      } else {
        clearViewport();
      }
    };

    const updateMode = () => {
      updateViewport();
      const state = resolveAssistantSurfaceState({
        appShellWasInert: previousAppShellInert,
        compact: media.matches,
        open,
      });
      document.body.classList.toggle(
        "assistant-modal-open",
        state.compactModalOpen,
      );
      if (appShell) appShell.inert = state.appShellInert;
      if (!sidebar) return;
      sidebar.inert = state.sidebarInert;

      if (state.compactModalOpen) {
        sidebar.setAttribute("role", "dialog");
        sidebar.setAttribute("aria-modal", "true");
      } else {
        sidebar.setAttribute("role", previousRole ?? "complementary");
        sidebar.removeAttribute("aria-modal");
      }
    };

    updateMode();
    media.addEventListener("change", updateMode);
    if (open) {
      viewport?.addEventListener("resize", updateViewport);
      viewport?.addEventListener("scroll", updateViewport);
    }
    return () => {
      media.removeEventListener("change", updateMode);
      viewport?.removeEventListener("resize", updateViewport);
      viewport?.removeEventListener("scroll", updateViewport);
      clearViewport();
      document.body.classList.remove("assistant-modal-open");
      if (appShell) appShell.inert = previousAppShellInert;
      if (sidebar) {
        sidebar.inert = previousSidebarInert;
        sidebar.setAttribute("role", previousRole ?? "complementary");
        sidebar.removeAttribute("aria-modal");
        if (previousAriaLabel) {
          sidebar.setAttribute("aria-label", previousAriaLabel);
        } else {
          sidebar.removeAttribute("aria-label");
        }
      }
    };
  }, [label, open]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;

    const focusAssistant = () => {
      const sidebar = document.getElementById(SIDEBAR_ID);
      if (!sidebar) return;
      const isFinePointer = window.matchMedia("(pointer: fine)").matches;
      const preferred =
        (isFinePointer ? sidebar.querySelector<HTMLElement>("textarea:not([disabled])") : null) ??
        sidebar.querySelector<HTMLElement>("[data-assistant-close]");
      preferred?.focus({ preventScroll: true });
    };
    const focusFrame = requestAnimationFrame(focusAssistant);
    return () => cancelAnimationFrame(focusFrame);
  }, [open]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const sidebar = document.getElementById(SIDEBAR_ID);
      if (!sidebar) return;

      if (event.key === "Escape") {
        if (
          event.defaultPrevented ||
          document.body.dataset.productDrawerOpen === "true"
        ) {
          return;
        }
        event.preventDefault();
        if (historyOpen) {
          setHistoryOpen(false);
          focusHistoryTrigger();
          return;
        }
        setModalOpen?.(false);
        onOpenChange(false);
        return;
      }

      if (
        event.key !== "Tab" ||
        !window.matchMedia(COMPACT_ASSISTANT_QUERY).matches ||
        document.body.dataset.productDrawerOpen === "true" ||
        Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).some(
          (el) => el !== sidebar && !sidebar.contains(el),
        )
      ) {
        return;
      }

      const focusable = visibleFocusableElements(sidebar);
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable.at(-1)!;
      const active = document.activeElement;

      if (event.shiftKey && (active === first || !sidebar.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (active === last || !sidebar.contains(active))
      ) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [historyOpen, onOpenChange, open, setHistoryOpen, setModalOpen]);
}
