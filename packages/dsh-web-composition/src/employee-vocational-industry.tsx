import { StatusNotice } from '@allrice/ui/workbench';
import {
  IconChecklistOutlineRegular,
  IconSkillOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { useRef, useState, type ReactNode } from 'react';
import { EmployeeVocationalCatalogCard } from './employee-vocational-catalog-card';
import {
  groupVocationalEntries,
  VocationalCatalogGroups,
  VocationalCategorySidebar,
} from './employee-vocational-category-sidebar';
import { VocationalEmployeePicker } from './employee-vocational-controls';
import { EmployeeVocationalDialog } from './employee-vocational-dialog';
import css from './employee-vocational-catalog.module.css';

const kinds = {
  skills: '通用技能',
  workflows: '工作流程',
  plugins: '应用插件',
} as const;
type IndustryMember = Readonly<{
  id: string;
  kind: keyof typeof kinds;
  title: string;
  description: string;
  details?: ReactNode;
  action?: ReactNode;
}>;

// View data for the future industry feed. The directory owns authorization,
// atomic writes and actions that use the selected capability.
export type VocationalIndustryPackage = Readonly<{
  id: string;
  title: string;
  description: string;
  environment: readonly string[];
  enabledEmployeeIds: readonly string[];
  members: readonly IndustryMember[];
}>;

export function independentVocationalEntries<T extends { id: string }>(
  items: readonly T[],
  packages: readonly VocationalIndustryPackage[],
  kind: IndustryMember['kind'],
) {
  const bundled = new Set(
    packages.flatMap(({ members }) =>
      members.filter((member) => member.kind === kind).map(({ id }) => id),
    ),
  );
  return items.filter(({ id }) => !bundled.has(id));
}

export function EmployeeVocationalIndustry({
  packages,
  employees,
  setEmployees,
}: {
  packages: readonly VocationalIndustryPackage[];
  employees: readonly { id: string; name: string }[];
  setEmployees?(
    packageId: string,
    employeeIds: readonly string[],
    enabled: boolean,
  ): Promise<void>;
}) {
  const [active, setActive] = useState('');
  const [opened, setOpened] = useState<{
    packageId: string;
    id: string;
    kind: IndustryMember['kind'];
  }>();
  const [pending, setPending] = useState<string>();
  const operation = useRef(false);
  const [failed, setFailed] = useState<string>();
  const opener = useRef<HTMLElement | null>(null);
  if (!packages.length)
    return <p className={css.empty}>暂无已发布的行业能力。</p>;
  const selected = packages.find(({ id }) => id === opened?.packageId);
  const detail = selected?.members.find(
    ({ id, kind }) => id === opened?.id && kind === opened?.kind,
  );
  return (
    <>
      <VocationalCategorySidebar
        label="行业能力包"
        categories={packages.map(({ id, title, members }) => ({
          id,
          label: title,
          count: members.length,
        }))}
        active={active}
        onSelect={setActive}
      >
        {(id) => {
          const current = packages.find((entry) => entry.id === id);
          if (!current) return null;
          return (
            <>
              <section
                className={css.industrySummary}
                aria-label={current.title}
              >
                <h2>{current.title}</h2>
                <p>{current.description}</p>
                {current.environment.length > 0 && (
                  <dl>
                    <dt>配套环境</dt>
                    <dd>{current.environment.join(' · ')}</dd>
                  </dl>
                )}
                <VocationalEmployeePicker
                  choices={employees.map(({ id, name }) => ({
                    id,
                    label: name,
                    checked: current.enabledEmployeeIds.includes(id),
                  }))}
                  disabled={!setEmployees || !!pending}
                  onChange={async (employeeIds, enabled) => {
                    if (
                      !setEmployees ||
                      operation.current ||
                      !employeeIds.length
                    )
                      return;
                    operation.current = true;
                    setPending(id);
                    setFailed(undefined);
                    try {
                      await setEmployees(id, employeeIds, enabled);
                    } catch {
                      setFailed(id);
                    } finally {
                      operation.current = false;
                      setPending(undefined);
                    }
                  }}
                />
                {failed === id && (
                  <StatusNotice tone="danger">
                    暂时无法保存行业包设置，请重试。
                  </StatusNotice>
                )}
              </section>
              <VocationalCatalogGroups
                groups={groupVocationalEntries(
                  current.members,
                  ({ kind }) => kinds[kind],
                )}
                render={(member) => (
                  <EmployeeVocationalCatalogCard
                    key={`${member.kind}:${member.id}`}
                    title={member.title}
                    description={member.description}
                    icon={
                      member.kind === 'workflows' ? (
                        <IconChecklistOutlineRegular size={16} />
                      ) : (
                        <IconSkillOutlineRegular size={16} />
                      )
                    }
                    meta="随所属行业包统一启停"
                    onDetails={(launcher) => {
                      opener.current = launcher;
                      setOpened({
                        packageId: id,
                        kind: member.kind,
                        id: member.id,
                      });
                    }}
                  />
                )}
              />
            </>
          );
        }}
      </VocationalCategorySidebar>
      {detail && (
        <EmployeeVocationalDialog
          title={detail.title}
          description={selected?.title}
          returnFocus={() =>
            opener.current?.isConnected ? opener.current : null
          }
          onClose={() => setOpened(undefined)}
          footer={detail.action}
        >
          <p>{detail.description}</p>
          {detail.details}
          <StatusNotice>随所属行业包统一启停</StatusNotice>
        </EmployeeVocationalDialog>
      )}
    </>
  );
}
