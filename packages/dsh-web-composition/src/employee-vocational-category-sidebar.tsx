import {
  CapabilityGrid,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@allrice/ui/workbench';
import { useSyncExternalStore, type ReactNode } from 'react';
import css from './employee-vocational-catalog.module.css';

export type VocationalCategory = Readonly<{
  id: string;
  label: string;
  count: number;
  startsGroup?: boolean;
}>;

function narrowLayout() {
  return window.matchMedia('(max-width: 767px)');
}
function subscribeLayout(onChange: () => void) {
  const media = narrowLayout();
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

export function VocationalCategorySidebar({
  label,
  categories,
  active,
  onSelect,
  children,
}: {
  label: string;
  categories: readonly VocationalCategory[];
  active: string;
  onSelect(id: string): void;
  children(active: string): ReactNode;
}) {
  const narrow = useSyncExternalStore(
    subscribeLayout,
    () => narrowLayout().matches,
    () => false,
  );
  const value = categories.some(({ id }) => id === active)
    ? active
    : categories[0]?.id;
  if (!value) return null;
  return (
    <Tabs
      value={value}
      onValueChange={onSelect}
      orientation={narrow ? 'horizontal' : 'vertical'}
      className={css.directory}
    >
      <TabsList
        aria-label={label}
        className={css.categorySidebar}
        activateOnFocus
      >
        {categories.map(({ id, label, count, startsGroup }) => (
          <TabsTrigger
            key={id}
            value={id}
            className={css.categoryTab}
            data-starts-group={startsGroup || undefined}
          >
            <span>{label}</span> <span className={css.count}>{count}</span>
          </TabsTrigger>
        ))}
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
