import { useEffect, useId, useLayoutEffect, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from '@allrice/ui/workbench';

export interface ScrollToBottomSnapshot {
  action: HTMLButtonElement | null;
  top: number;
  left: number;
  ownerId: string | null;
}

export interface ScrollToBottomStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): ScrollToBottomSnapshot;
  claimOwner(id: string): () => void;
  scrollToBottom(): void;
}

export function ConversationScrollToBottomPortal({
  store,
  anchorClassName,
  iconClassName,
}: {
  store: ScrollToBottomStore;
  anchorClassName: string;
  iconClassName: string;
}) {
  const id = useId();
  useEffect(() => store.claimOwner(id), [store, id]);
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  const action = snapshot.ownerId === id ? snapshot.action : null;
  useLayoutEffect(() => {
    if (!action) return;
    action.dataset.arTailProxied = '';
    return () => {
      delete action.dataset.arTailProxied;
    };
  }, [action]);
  if (
    typeof document === 'undefined' ||
    !document.body ||
    snapshot.ownerId !== id
  ) {
    return null;
  }
  return createPortal(
    <div
      className={anchorClassName}
      hidden={!action}
      style={
        action
          ? { top: `${snapshot.top}px`, left: `${snapshot.left}px` }
          : undefined
      }
    >
      <IconButton
        variant="outline"
        shape="circle"
        aria-label="回到底部"
        title="回到底部"
        data-scroll-to-bottom=""
        onClick={() => store.scrollToBottom()}
      >
        <svg
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={iconClassName}
        >
          <path
            d="M8 3.25v9.5M4.25 9.25 8 12.75l3.75-3.5"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </IconButton>
    </div>,
    document.body,
  );
}
