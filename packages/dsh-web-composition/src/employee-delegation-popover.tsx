import type { ReactNode, Ref, RefObject } from 'react';
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@allrice/ui/workbench';

export type DelegationTeamPopoverOpenDetails = {
  reason?: string;
  fromFocusGuard: boolean;
  cancel(): void;
};

export function DelegationTeamPopover({
  open,
  compact,
  sideOffset,
  rootRef,
  rootClassName,
  panelRef,
  panelClassName,
  ariaLabel,
  triggerRef,
  triggerClassName,
  triggerContent,
  onTriggerMouseEnter,
  onTriggerClick,
  shouldFocusOnOpen,
  onOpenChange,
  onRootMouseLeave,
  onPanelMouseEnter,
  onPanelMouseLeave,
  children,
}: {
  open: boolean;
  compact: boolean;
  sideOffset: number;
  rootRef: Ref<HTMLDivElement>;
  rootClassName?: string;
  panelRef: RefObject<HTMLDivElement | null>;
  panelClassName?: string;
  ariaLabel: string;
  triggerRef: Ref<HTMLButtonElement>;
  triggerClassName?: string;
  triggerContent: ReactNode;
  onTriggerMouseEnter(): void;
  onTriggerClick(): void;
  shouldFocusOnOpen(): boolean;
  onOpenChange(open: boolean, details: DelegationTeamPopoverOpenDetails): void;
  onRootMouseLeave(): void;
  onPanelMouseEnter(): void;
  onPanelMouseLeave(): void;
  children: ReactNode;
}) {
  return (
    <div
      className={rootClassName}
      ref={rootRef}
      onMouseLeave={onRootMouseLeave}
    >
      <Popover
        open={open}
        onOpenChange={(nextOpen, details) => {
          const fromFocusGuard =
            details?.trigger?.hasAttribute('data-base-ui-focus-guard') ===
              true ||
            (details?.event?.target instanceof Element &&
              details.event.target.hasAttribute('data-base-ui-focus-guard'));
          onOpenChange(nextOpen, {
            reason: details?.reason,
            fromFocusGuard,
            cancel: () => details?.cancel?.(),
          });
        }}
      >
        <PopoverTrigger
          render={
            <Button
              ref={triggerRef}
              className={triggerClassName}
              variant="ghost"
              size="xs"
              aria-label={ariaLabel}
              aria-haspopup="dialog"
              aria-expanded={open}
              onMouseEnter={onTriggerMouseEnter}
              onClick={onTriggerClick}
            >
              {triggerContent}
            </Button>
          }
        />
        <PopoverContent
          side="bottom"
          align="start"
          sideOffset={sideOffset}
          size={compact ? 'compact' : 'wide'}
          ref={panelRef}
          className={panelClassName}
          initialFocus={() => (shouldFocusOnOpen() ? panelRef.current : false)}
          finalFocus={false}
          role="dialog"
          tabIndex={-1}
          aria-label={ariaLabel}
          onMouseEnter={onPanelMouseEnter}
          onMouseLeave={onPanelMouseLeave}
        >
          {children}
        </PopoverContent>
      </Popover>
    </div>
  );
}
