import {
  Component,
  createContext,
  createRef,
  forwardRef,
  useContext,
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

export const PdfSlots = createContext<{
  heading: RefCallback<HTMLDivElement>;
  pending: RefCallback<HTMLDivElement>;
  footer: RefCallback<HTMLDivElement>;
} | null>(null);
export const ImageHeadingSlot = createContext<
  ((port: HTMLElement | null) => void) | null
>(null);

const PreviewLoaderRef = createContext<RefCallback<HTMLDivElement> | null>(
  null,
);

type ReadingAnchor = {
  scroll: HTMLElement;
  clipped?: { alert: Element; bottom: number };
} & ({ top: number; height: number } | { surface: Element; y: number });

type ReadingSlots = {
  slot: HTMLDivElement | null;
  image: HTMLElement | null;
  pending: HTMLDivElement | null;
  footer: HTMLDivElement | null;
};

export class DocumentReadingArea extends Component<
  { heading: ReactNode; footer: ReactNode; pdf: boolean; children: ReactNode },
  ReadingSlots,
  ReadingAnchor | null
> {
  override state: ReadingSlots = {
    slot: null,
    image: null,
    pending: null,
    footer: null,
  };
  private stopFit?: () => void;
  private offscreenAction: Element | null = null;
  // The next layout can push even a visible action out of view before the
  // slots attach. Measure while the outgoing loader is still in the DOM.
  private readonly loaderRef = (node: HTMLDivElement | null) => {
    if (node) return;
    this.offscreenAction = null;
    const action = document.activeElement;
    const area = this.area.current;
    if (!area || !action || !this.footerHost?.contains(action)) return;
    const rect = action.getBoundingClientRect();
    // A sliver can still be visible after the user scrolled the action's
    // center out of either the reading area or the nested loader.
    const center = rect.top + rect.height / 2;
    for (const port of [area, this.state.pending]) {
      if (!port) continue;
      const top = port.getBoundingClientRect().top + port.clientTop;
      if (center >= top + port.clientHeight || center < top) {
        this.offscreenAction = action;
        break;
      }
    }
  };
  private readonly area = createRef<HTMLDivElement>();
  private readonly host =
    typeof document === 'undefined' ? null : document.createElement('div');
  private readonly footerHost =
    typeof document === 'undefined' ? null : document.createElement('div');
  private readonly slots = {
    heading: (slot: HTMLDivElement | null) => this.setState({ slot }),
    pending: (pending: HTMLDivElement | null) => this.setState({ pending }),
    footer: (footer: HTMLDivElement | null) => this.setState({ footer }),
  };
  private readonly setImage = (image: HTMLElement | null) =>
    this.setState({ image });

  override componentDidMount() {
    if (!this.host) return;
    this.host.className = detail.deliveryHeading!;
    this.area.current?.prepend(this.host);
    this.moveFooter();
  }

  override componentWillUnmount() {
    this.stopFit?.();
  }

  private lastAlertAbove(edge: number) {
    const alert = Array.from(
      this.host?.querySelectorAll(':scope > [role="alert"]') ?? [],
    ).findLast((node) => node.getBoundingClientRect().top < edge);
    return alert && { alert, bottom: alert.getBoundingClientRect().bottom };
  }

  // Read before React changes the heading. At the last page the browser
  // already clamps scrollTop when an alert disappears.
  override getSnapshotBeforeUpdate(): ReadingAnchor | null {
    const { slot, image } = this.state;
    if (image && this.host?.parentElement === image && image.scrollTop > 0) {
      const area = this.area.current;
      if (!area) return null;
      // The outer footer can remain in view while the image scrolls back up.
      const edge = Math.max(
        image.getBoundingClientRect().top + image.clientTop,
        area.getBoundingClientRect().top + area.clientTop,
      );
      let clipped;
      if (this.host.getBoundingClientRect().bottom > edge) {
        // Keep the toolbar or a fully visible retry in the normal flow.
        clipped = this.lastAlertAbove(edge);
        // Even a fully hidden upper notice can move a visible one below it.
        if (!clipped) return null;
      }
      const surface = image.querySelector('[data-image-preview] img');
      if (!surface) return null;
      return {
        scroll: image,
        surface,
        y: surface.getBoundingClientRect().top,
        clipped,
      };
    }
    const scroll = slot?.closest<HTMLElement>(
      '[data-document-zoom-scrollport]',
    );
    if (!slot || !scroll || !scroll.scrollTop) return null;
    const height = slot.getBoundingClientRect().height;
    const top = scroll.scrollTop;
    if (!height) return null;
    if (top < height) {
      // Track the last alert crossing the top edge. A second alert can
      // appear above it or disappear below it without replacing this node.
      const clipped = this.lastAlertAbove(scroll.getBoundingClientRect().top);
      if (!clipped) return null;
      return { scroll, top, height, clipped };
    }
    return { scroll, top, height };
  }

  override componentDidUpdate(
    _props: unknown,
    _state: unknown,
    before: ReadingAnchor | null,
  ) {
    this.moveHeading(before);
    this.moveFooter();
  }

  // One portal keeps every footer action bound to the original file. Only
  // reveal a moved action when the keyboard user was actually on that action.
  private moveFooter() {
    const parent = this.state.footer ?? this.state.pending ?? this.area.current;
    const host = this.footerHost;
    if (!host || !parent || host.parentElement === parent) return;
    this.stopFit?.();
    const focused = document.activeElement;
    host.className = detail.footerHost!;
    parent.append(host);
    const revealAction = focused !== this.offscreenAction;
    this.offscreenAction = null;
    if (this.restore(host, focused) && revealAction) {
      const reveal = () => {
        if (document.activeElement === focused && host.contains(focused))
          focused.scrollIntoView({
            block: 'center',
            inline: 'nearest',
            behavior: 'instant',
          });
      };
      reveal();
      // Native fit-width updates the page heights after the viewport mounts.
      const pages = this.state.footer?.previousElementSibling;
      if (pages) {
        const fit = new ResizeObserver(reveal);
        // Stop following the fit on the first independent navigation gesture.
        const events = new AbortController();
        const stop = () => {
          fit.disconnect();
          events.abort();
          this.stopFit = undefined;
        };
        this.stopFit = stop;
        fit.observe(pages);
        focused.addEventListener('blur', stop, { signal: events.signal });
        for (const type of ['pointerdown', 'wheel', 'keydown'])
          this.area.current?.addEventListener(type, stop, {
            capture: true,
            passive: true,
            signal: events.signal,
          });
      }
    }
  }

  private moveHeading(before: ReadingAnchor | null) {
    const { slot, image } = this.state;
    const parent = slot ?? image ?? this.area.current;
    const host = this.host;
    if (!host || !parent) return;
    if (host.parentElement === parent) {
      if (before && 'surface' in before) {
        // Include alert margins and account for any clamping at the image bottom.
        if (image === before.scroll && image.contains(before.surface)) {
          // A surviving tail wins when a second, complete alert is dismissed below it.
          const { clipped } = before;
          const delta =
            clipped && host.contains(clipped.alert)
              ? clipped.alert.getBoundingClientRect().bottom - clipped.bottom
              : before.surface.getBoundingClientRect().top - before.y;
          if (delta) {
            const top = image.scrollTop + delta;
            image.scrollTop = top;
            // At zero the heading moves back out. The outer reader can
            // absorb only the part the image couldn't scroll back.
            if (top < 0 && this.area.current)
              this.area.current.scrollTop += top;
          }
        }
        return;
      }
      // Use the pre-update geometry even when a new alert makes the heading taller.
      if (before && slot && before.scroll.contains(slot)) {
        const { clipped } = before;
        if (clipped && slot.contains(clipped.alert)) {
          before.scroll.scrollTop +=
            clipped.alert.getBoundingClientRect().bottom - clipped.bottom;
          return;
        }
        const height = slot.getBoundingClientRect().height;
        if (height && height !== before.height)
          before.scroll.scrollTop = before.top + height - before.height;
      }
      return;
    }

    // The same portal survives the preview response and the PDF module load.
    // Moving its host can blur a toolbar button, but never reclaim outside focus.
    const focused = document.activeElement;
    // The user can already be reading a long purpose in the outer area.
    // Keep the heading at its screen position when the PDF takes over.
    const area = this.area.current;
    const scroll =
      area && host.parentElement === area && area.scrollTop > 0
        ? (image ??
          slot?.closest<HTMLElement>('[data-document-zoom-scrollport]'))
        : null;
    // For images, preserve the frame position after the first wheel or swipe.
    const anchor = image?.querySelector('[data-image-preview]') ?? host;
    const top = scroll ? anchor.getBoundingClientRect().top : 0;
    parent.prepend(host);
    if (scroll) {
      // Moving the footer next will collapse the loader's scroll range. Take
      // its final origin now so the PDF inherits the whole reading offset.
      if (slot && this.state.pending) this.state.pending.scrollTop = 0;
      scroll.scrollTop += anchor.getBoundingClientRect().top - top;
    }
    this.restore(host, focused);
  }

  private restore(
    host: HTMLElement,
    focused: Element | null,
  ): focused is HTMLElement {
    if (
      focused instanceof HTMLElement &&
      host.contains(focused) &&
      (document.activeElement === document.body ||
        document.activeElement === focused) &&
      focused.getClientRects().length &&
      !focused.closest('[inert], [hidden]') &&
      !focused.matches(':disabled') &&
      getComputedStyle(focused).visibility === 'visible'
    ) {
      if (document.activeElement !== focused)
        focused.focus({ preventScroll: true });
      return true;
    }
    return false;
  }

  override render() {
    const { heading, pdf, children } = this.props;
    return (
      <div ref={this.area} className={detail.deliveryReadingArea}>
        {this.host && createPortal(heading, this.host)}
        {this.footerHost && createPortal(this.props.footer, this.footerHost)}
        <PdfSlots.Provider value={pdf ? this.slots : null}>
          <ImageHeadingSlot.Provider value={this.setImage}>
            <PreviewLoaderRef.Provider value={this.loaderRef}>
              {children}
            </PreviewLoaderRef.Provider>
          </ImageHeadingSlot.Provider>
        </PdfSlots.Provider>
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
  const ref = useContext(PreviewLoaderRef);
  return (
    <div
      ref={ref}
      className={styles.previewLoading}
      data-document-preview-loading
    >
      <LoadingIndicator label={label} />
    </div>
  );
}
