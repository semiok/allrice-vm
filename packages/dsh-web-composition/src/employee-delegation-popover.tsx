import type { ReactElement, ReactNode, Ref } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@allrice/ui/workbench';

export function DelegationTeamPopover({
  open,
  compact,
  sideOffset,
  rootRef,
  rootClassName,
  panelRef,
  panelClassName,
  ariaLabel,
  trigger,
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
  panelRef: Ref<HTMLDivElement>;
  panelClassName?: string;
  ariaLabel: string;
  trigger: ReactElement;
  onOpenChange(open: boolean, reason?: string): void;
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
        onOpenChange={(nextOpen, details) =>
          onOpenChange(nextOpen, details?.reason)
        }
      >
        <PopoverTrigger render={trigger} />
        <PopoverContent
          side="bottom"
          align="start"
          sideOffset={sideOffset}
          size={compact ? 'compact' : 'wide'}
          ref={panelRef}
          className={panelClassName}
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
