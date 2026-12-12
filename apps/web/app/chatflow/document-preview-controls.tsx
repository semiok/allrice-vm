import {
  Component,
  createContext,
  createRef,
  forwardRef,
  type ComponentProps,
  type ReactNode,
  type RefCallback,
} from 'react';
import { createPortal } from 'react-dom';
import { Button, IconButton } from '@allrice/ui/workbench';
import { IconChevronLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import { LoadingIndicator } from './dsh-upstream/document/LoadingIndicator';
import styles from './document-reader.module.css';
import detail from './workbench-files-panel.module.css';

export const PdfHeadingSlot = createContext<RefCallback<HTMLDivElement> | null>(
  null,
);

type PdfAnchor = { scroll: HTMLElement; top: number; height: number };

export class DocumentReadingArea extends Component<
  { heading: ReactNode; pdf: boolean; children: ReactNode },
  { slot: HTMLDivElement | null },
  PdfAnchor | null
> {
  override state = { slot: null as HTMLDivElement | null };
  private readonly area = createRef<HTMLDivElement>();
  private readonly host =
    typeof document === 'undefined' ? null : document.createElement('div');
  private readonly setSlot = (slot: HTMLDivElement | null) =>
    this.setState({ slot });

  override componentDidMount() {
    if (!this.host) return;
    this.host.className = detail.deliveryHeading!;
    this.area.current?.prepend(this.host);
  }

  // Read before React changes the heading. At the last page the browser
  // already clamps scrollTop when an alert disappears.
  override getSnapshotBeforeUpdate(): PdfAnchor | null {
    const { slot } = this.state;
    const scroll = slot?.closest<HTMLElement>(
      '[data-document-zoom-scrollport]',
    );
    if (!slot || !scroll || !scroll.scrollTop) return null;
    const height = slot.getBoundingClientRect().height;
    const top = scroll.scrollTop;
    return height && top >= height ? { scroll, top, height } : null;
  }

  override componentDidUpdate(
    _props: unknown,
    _state: unknown,
    before: PdfAnchor | null,
  ) {
    const { slot } = this.state;
    const parent = slot ?? this.area.current;
    const host = this.host;
    if (!host || !parent) return;
    if (host.parentElement === parent) {
      // Only the pre-update heading determines whether the reader was past it.
      if (before && slot && before.scroll.contains(slot)) {
        const height = slot.getBoundingClientRect().height;
        if (height && height !== before.height)
          before.scroll.scrollTop = before.top + height - before.height;
      }
      return;
    }

    // The same portal survives the preview response and the PDF module load.
    // Moving its host can blur a toolbar button, but never reclaim outside focus.
    const focused = document.activeElement;
    const restore = focused instanceof HTMLElement && host.contains(focused);
    // The user can already be reading a long purpose in the outer area.
    // Keep the heading at its screen position when the PDF takes over.
    const area = this.area.current;
    const scroll =
      slot && area && host.parentElement === area && area.scrollTop > 0
        ? slot.closest<HTMLElement>('[data-document-zoom-scrollport]')
        : null;
    const top = scroll ? host.getBoundingClientRect().top : 0;
    parent.prepend(host);
    if (scroll) scroll.scrollTop += host.getBoundingClientRect().top - top;
    if (
      restore &&
      document.activeElement === document.body &&
      focused.getClientRects().length &&
      !focused.closest('[inert], [hidden]') &&
      !focused.matches(':disabled') &&
      getComputedStyle(focused).visibility === 'visible'
    )
      focused.focus({ preventScroll: true });
  }

  override render() {
    const { heading, pdf, children } = this.props;
    return (
      <div ref={this.area} className={detail.deliveryReadingArea}>
        {this.host && createPortal(heading, this.host)}
        <PdfHeadingSlot.Provider value={pdf ? this.setSlot : null}>
          {children}
        </PdfHeadingSlot.Provider>
      </div>
    );
  }
}

export function DocumentBackButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <div className={styles.backBar}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className={styles.back}
        aria-label={`‹ ${label}`}
        startIcon={<IconChevronLeftOutlineRegular size={16} />}
        onClick={onClick}
      >
        {label}
      </Button>
    </div>
  );
}

export const DocumentToolbarButton = forwardRef<
  HTMLElement,
  Omit<ComponentProps<typeof IconButton>, 'size' | 'variant' | 'ref'>
>(function DocumentToolbarButton({ className, style, ...props }, ref) {
  void style;
  return (
    <IconButton
      {...props}
      ref={ref}
      type="button"
      variant="ghost"
      size="xs"
      className={
        className ? `${styles.iconButton} ${className}` : styles.iconButton
      }
    />
  );
});

export function DocumentPreviewLoading({
  label = '正在加载文件预览…',
}: {
  label?: string;
}) {
  return (
    <div className={styles.previewLoading} data-document-preview-loading>
      <LoadingIndicator label={label} />
    </div>
  );
}
