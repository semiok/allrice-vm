import { Button } from '@allrice/ui/workbench';
import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import {
  EmployeeVocationalIndustry,
  independentVocationalEntries,
  type VocationalIndustryPackage,
} from '../../src/employee-vocational-industry';
import css from '../../src/employee-vocational-catalog.module.css';

const employees = [
  { id: 'planner', name: '策划员工' },
  { id: 'reviewer', name: '编辑员工' },
];

function Fixture() {
  const [used, setUsed] = useState('');
  const [writes, setWrites] = useState<unknown[]>([]);
  const [first, setFirst] = useState<readonly string[]>(['planner']);
  const [second, setSecond] = useState<readonly string[]>([]);
  const packages: VocationalIndustryPackage[] = [
    {
      id: 'first',
      title: '验收行业包一',
      description: '测试整包启停与子能力详情。',
      environment: ['受管环境', '行业参考库'],
      enabledEmployeeIds: first,
      members: [
        ...['资料核对', '证据分类', '写作校对'].map((title, index) => ({
          id: 'skill-' + index,
          kind: 'skills' as const,
          title,
          description: '用于校对行业资料的测试技能。',
          action: (
            <Button onClick={() => setUsed('@catalog-check')}>@ 带入</Button>
          ),
        })),
        {
          id: 'workflow-1',
          kind: 'workflows',
          title: '研究步骤',
          description: '顺序核实证据。',
          details: (
            <ol>
              <li>找出原始出处并核实。</li>
            </ol>
          ),
          action: <Button onClick={() => setUsed('/research')}>/ 带入</Button>,
        },
        {
          id: 'plugin-1',
          kind: 'plugins',
          title: '参考面板',
          description: '查看参考数据。',
          action: <Button onClick={() => setUsed('打开面板')}>打开面板</Button>,
        },
      ],
    },
    {
      id: 'second',
      title: '验收行业包二',
      description: '另一组权限与资料。',
      environment: [],
      enabledEmployeeIds: second,
      members: [],
    },
  ];
  const independent = independentVocationalEntries(
    [{ id: 'skill-0' }, { id: 'ordinary' }],
    packages,
    'skills',
  );
  return (
    <main className={css.inner}>
      <EmployeeVocationalIndustry
        packages={packages}
        employees={employees}
        setEmployees={async (id, ids, enabled) => {
          setWrites((current) => [...current, { id, ids, enabled }]);
          const set = id === 'first' ? setFirst : setSecond;
          set((current) =>
            enabled
              ? [...new Set([...current, ...ids])]
              : current.filter((employee) => !ids.includes(employee)),
          );
        }}
      />
      <output aria-label="夹具写入" hidden>
        {JSON.stringify(writes)}
      </output>
      <output aria-label="目录分流" hidden>
        {independent.map(({ id }) => id).join(',')}
      </output>
      <output aria-label="能力入口" hidden>
        {used}
      </output>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
