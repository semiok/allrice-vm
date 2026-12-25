import {
  CapabilityGrid,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@allrice/ui/workbench';
import {
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import css from './employee-vocational-catalog.module.css';

export type VocationalCategory = Readonly<{
  id: string;
  label: string;
  count: number | string;
  startsGroup?: boolean;
  media?: ReactNode;
  disabled?: boolean;
}>;

function narrowLayout() {
  return window.matchMedia('(width < 768px)');
}
function subscribeLayout(onChange: () => void) {
  const media = narrowLayout();
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

export function useRevealVocationalTab(value: string | undefined) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = ref.current;
    if (!list) return;
    const tab = list.querySelector('[role="tab"][aria-selected="true"]');
    if (!tab) return;
    const reveal = () => {
      if (!narrowLayout().matches || list.scrollWidth <= list.clientWidth)
        return;
      const left = list.getBoundingClientRect().left + list.clientLeft;
      const right = left + list.clientWidth;
      const bounds = tab.getBoundingClientRect();
      const offset =
        bounds.left < left
          ? bounds.left - left
          : Math.max(0, bounds.right - right);
      if (offset) list.scrollBy({ left: offset, behavior: 'instant' });
    };
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(list);
    resize.observe(tab);
    return () => resize.disconnect();
  }, [value]);
  return ref;
}

export function VocationalCategorySidebar({
  label,
  categories,
  active,
  fallback,
  onSelect,
  children,
}: {
  label: string;
  categories: readonly VocationalCategory[];
  active: string;
  fallback?: string;
  onSelect(id: string): void;
  children(active: string): ReactNode;
}) {
  const directoryRef = useRef<HTMLDivElement>(null);
  const narrow = useSyncExternalStore(
    subscribeLayout,
    () => narrowLayout().matches,
    () => false,
  );
  const value =
    categories.find(({ id }) => id === active)?.id ??
    categories.find(({ id }) => id === fallback)?.id ??
    categories[0]?.id;
  const list = useRevealVocationalTab(value);
  if (!value) return null;
  function selectCategory(next: string) {
    onSelect(next);
    if (narrow) return;
    const directory = directoryRef.current;
    const scroller = directory?.closest('[data-allrice-vocational-catalog]');
    if (!directory || !scroller) return;
    const sidebar = directory.querySelector('[role="tablist"]');
    const stickyTop = sidebar
      ? Number.parseFloat(getComputedStyle(sidebar).insetBlockStart)
      : Number.NaN;
    const offset = Number.isFinite(stickyTop) ? stickyTop : 12;
    const delta =
      directory.getBoundingClientRect().top -
      (scroller.getBoundingClientRect().top + offset);
    if (delta < -1) {
      scroller.scrollTo({
        top: Math.max(0, scroller.scrollTop + delta),
        behavior: 'instant',
      });
    }
  }
  return (
    <Tabs
      ref={directoryRef}
      value={value}
      onValueChange={selectCategory}
      orientation={narrow ? 'horizontal' : 'vertical'}
      className={css.directory}
    >
      <TabsList
        ref={list}
        aria-label={label}
        className={css.categorySidebar}
        activateOnFocus
      >
        {categories.map(
          ({ id, label, count, startsGroup, media, disabled }) => (
            <TabsTrigger
              key={id}
              value={id}
              disabled={disabled}
              className={css.categoryTab}
              data-starts-group={startsGroup || undefined}
              data-has-media={media ? 'true' : undefined}
            >
              {media ? (
                <span className={css.categoryLead}>
                  {media}
                  <span className={css.categoryLabel} title={label}>
                    {label}
                  </span>
                </span>
              ) : (
                <span>{label}</span>
              )}{' '}
              <span className={css.count}>{count}</span>
            </TabsTrigger>
          ),
        )}
      </TabsList>
      <TabsContent key={value} value={value} className={css.categoryContent}>
        {children(value)}
      </TabsContent>
    </Tabs>
  );
}

export function groupVocationalEntries<T>(
  items: readonly T[],
  category: (item: T) => string,
) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const title = category(item);
    const group = groups.get(title);
    if (group) group.push(item);
    else groups.set(title, [item]);
  }
  return Array.from(groups, ([title, entries]) => ({ title, entries }));
}

export function vocationalDirectoryFacets<T>(
  entries: readonly T[],
  allLabel: string,
  isInstalled: (item: T) => boolean,
  category: (item: T) => string,
  mine?: readonly T[],
) {
  return [
    { id: 'installed', label: '已安装', entries: entries.filter(isInstalled) },
    ...(mine ? [{ id: 'mine', label: '我的添加', entries: mine }] : []),
    { id: 'all', label: allLabel, entries, startsGroup: true },
    ...groupVocationalEntries(entries, category).map(({ title, entries }) => ({
      id: `category:${title}`,
      label: title,
      entries,
    })),
  ];
}

export function VocationalCatalogGroups<T>({
  groups,
  render,
}: {
  groups: readonly { title: string; entries: readonly T[] }[];
  render(entry: T): ReactNode;
}) {
  return (
    <div className={css.catalogGroups}>
      {groups.map(({ title, entries }) => (
        <section key={title} aria-label={title}>
          <h2 className={css.groupHeading}>
            {title} <span className={css.count}>{entries.length}</span>
          </h2>
          <CapabilityGrid className={css.catalogGrid}>
            {entries.map(render)}
          </CapabilityGrid>
        </section>
      ))}
    </div>
  );
}
