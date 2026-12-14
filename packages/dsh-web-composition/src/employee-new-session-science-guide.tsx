import { Button } from '@allrice/ui/workbench';
import { IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import { useMemo, useRef } from 'react';
import type { IndustryPackGuide } from './employee-new-session-guide-catalog';
import { NewSessionGuideDetailArt } from './employee-new-session-guide-detail-art';
import {
  scienceGuideGroups,
  type ScienceGuideEntry,
  type ScienceGuideGroup,
} from './employee-vocational-industry';
import css from './employee-new-session-guide.module.css';

export function ScienceGuidePanel({
  packs,
  open,
}: {
  packs: readonly IndustryPackGuide[];
  open(
    pack: IndustryPackGuide,
    entry: ScienceGuideEntry,
    launcher: HTMLElement,
  ): void;
}) {
  const headings = useRef(new Map<ScienceGuideGroup, HTMLHeadingElement>());
  const groups = useMemo(() => {
    const entries = packs.flatMap((pack) =>
      pack.entries().map((entry) => ({ pack, entry })),
    );
    return (Object.keys(scienceGuideGroups) as ScienceGuideGroup[])
      .map((kind) => ({
        kind,
        ...scienceGuideGroups[kind],
        items: entries.filter(({ entry }) => entry.kind === kind),
      }))
      .filter(({ items }) => items.length > 0);
  }, [packs]);
  return (
    <>
      <p className={css.intro}>
        浏览并引用当前员工可用的科研资源、技能和示例。
      </p>
      {!groups.length ? (
        <p className={css.intro} role="status">
          当前员工暂无可带入对话的科研条目。
        </p>
      ) : (
        <>
          <div className={css.list}>
            {groups.map(({ kind, title, description, items }) => (
              <Button
                key={kind}
                variant="outline"
                size="tile"
                className={css.row}
                onClick={() => {
                  const heading = headings.current.get(kind);
                  heading?.scrollIntoView({ block: 'start' });
                  heading?.focus({ preventScroll: true });
                }}
              >
                <NewSessionGuideDetailArt kind={kind} />
                <span className={css.rowCopy}>
                  <span className={css.rowTitle}>
                    <strong>
                      {title} <small>{items.length} 项</small>
                    </strong>
                    <IconChevronRightOutlineRegular size={14} />
                  </span>
                  <span>{description}</span>
                </span>
              </Button>
            ))}
          </div>
          {groups.map(({ kind, title, items }) => (
            <section
              className={css.scienceSection}
              key={kind}
              aria-label={title}
            >
              <h3
                tabIndex={-1}
                ref={(element) => {
                  if (element) headings.current.set(kind, element);
                  else headings.current.delete(kind);
                }}
              >
                {title} <small>{items.length} 项</small>
              </h3>
              <div className={css.list}>
                {items.map(({ pack, entry }) => (
                  <Button
                    key={pack.id + ':' + entry.id}
                    variant="outline"
                    size="tile"
                    className={css.row}
                    aria-haspopup="dialog"
                    onClick={(event) => open(pack, entry, event.currentTarget)}
                  >
                    <span className={css.rowCopy}>
                      <span className={css.rowTitle}>
                        <strong>{entry.title}</strong>
                        <IconChevronRightOutlineRegular size={14} />
                      </span>
                      <span>{entry.description}</span>
                      {entry.meta && <small>{entry.meta}</small>}
                    </span>
                  </Button>
                ))}
              </div>
            </section>
          ))}
        </>
      )}
    </>
  );
}
