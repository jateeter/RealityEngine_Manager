import { useState, useEffect, useCallback, useRef } from 'react';
import type { RefObject } from 'react';

export const DOMAIN_TREE_VISIBILITY_KEY = 're-viz-domain-tree-visible';

export interface UseDomainTreeVisibilityOptions {
  /** localStorage key shared across views hosting the domain tree navigator. */
  storageKey?: string;
  /** Default visibility when no persisted preference exists. */
  defaultVisible?: boolean;
  /** Ref to the tree region; used to detect if focus was inside it when hidden. */
  treeRegionRef?: RefObject<HTMLElement | null>;
  /** Ref to the toggle button that receives focus when the tree hides while focused. */
  toggleRef?: RefObject<HTMLButtonElement | null>;
  /** Enable Ctrl/Cmd+B keyboard shortcut (ignored in editable inputs and never clashes with ARIA tree arrows). */
  enableShortcut?: boolean;
}

export interface UseDomainTreeVisibilityResult {
  isTreeVisible: boolean;
  setTreeVisible: (visible: boolean) => void;
  toggleTree: () => void;
  hideTree: () => void;
  showTree: () => void;
}

function readStoredVisibility(storageKey: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === 'false') return false;
    if (raw === 'true') return true;
  } catch {
    // localStorage unavailable (private browsing / restricted context)
  }
  return fallback;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

/**
 * Shared visibility state for the domain tree navigator (Manager#493).
 * Persists the user's hidden/shown choice in localStorage, preserves focus
 * sensibly when the tree is hidden while focused, and is reusable by any view
 * hosting the domain tree (e.g. RealityEnginePanelView, MachineSelectionView,
 * and future Universe view #393).
 */
export function useDomainTreeVisibility(
  options: UseDomainTreeVisibilityOptions = {},
): UseDomainTreeVisibilityResult {
  const {
    storageKey = DOMAIN_TREE_VISIBILITY_KEY,
    defaultVisible = true,
    treeRegionRef,
    toggleRef,
    enableShortcut = true,
  } = options;

  const [isTreeVisible, setIsTreeVisibleState] = useState<boolean>(() =>
    readStoredVisibility(storageKey, defaultVisible),
  );

  const restoreFocusOnHideRef = useRef(false);

  const setTreeVisible = useCallback(
    (next: boolean) => {
      if (!next) {
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        const region = treeRegionRef?.current;
        if (region && active && (region === active || region.contains(active))) {
          restoreFocusOnHideRef.current = true;
        }
      }
      setIsTreeVisibleState(next);
      try {
        window.localStorage.setItem(storageKey, String(next));
      } catch {
        // ignore storage quota/privacy errors
      }
    },
    [storageKey, treeRegionRef],
  );

  const toggleTree = useCallback(() => {
    setIsTreeVisibleState((prev) => {
      const next = !prev;
      if (!next) {
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        const region = treeRegionRef?.current;
        if (region && active && (region === active || region.contains(active))) {
          restoreFocusOnHideRef.current = true;
        }
      }
      try {
        window.localStorage.setItem(storageKey, String(next));
      } catch {
        // ignore storage quota/privacy errors
      }
      return next;
    });
  }, [storageKey, treeRegionRef]);

  const hideTree = useCallback(() => setTreeVisible(false), [setTreeVisible]);
  const showTree = useCallback(() => setTreeVisible(true), [setTreeVisible]);

  // If the tree hid while focus was inside it, move focus to the toggle button.
  useEffect(() => {
    if (!isTreeVisible && restoreFocusOnHideRef.current) {
      restoreFocusOnHideRef.current = false;
      toggleRef?.current?.focus();
    }
  }, [isTreeVisible, toggleRef]);

  // Optional non-clashing shortcut: Ctrl+B / Cmd+B toggles the domain tree.
  useEffect(() => {
    if (!enableShortcut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b') {
        if (isEditableTarget(e.target)) return;
        e.preventDefault();
        toggleTree();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enableShortcut, toggleTree]);

  return { isTreeVisible, setTreeVisible, toggleTree, hideTree, showTree };
}
