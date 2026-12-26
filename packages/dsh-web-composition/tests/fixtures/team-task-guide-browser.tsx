import { Button } from '@allrice/ui/workbench';
import { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  EmployeeDetailsModal,
  EmployeeDetailsSubview,
} from '../../../../apps/web/app/chatflow/employee-details-modal';
import { EmployeeTeamTaskGuide } from '../../src/employee-team-task-guide';
import '@allrice/ui/tokens.css';

function Fixture() {
  const [detail, setDetail] = useState(false);
  const [guide, setGuide] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const back = useCallback(() => setGuide(false), []);
  const close = () => {
    setGuide(false);
    setDetail(false);
  };
  return (
    <>
      <Button onClick={() => setDetail(true)}>员工详情</Button>
      {detail && (
        <EmployeeDetailsModal
          ariaLabel="员工详情"
          title="员工详情"
          size="default"
          onClose={close}
          closeDisabled={false}
          focusEditor={false}
        >
          <Button ref={opener} onClick={() => setGuide(true)}>
            打开团队协作指南
          </Button>
          <Button onClick={close}>返回工作台</Button>
          {guide && (
            <EmployeeDetailsSubview
              title="团队协作"
              onBack={back}
              opener={opener.current}
            >
              <EmployeeTeamTaskGuide
                working={false}
                example="请数据分析核对这份报告。"
                error=""
                insert={back}
              />
            </EmployeeDetailsSubview>
          )}
        </EmployeeDetailsModal>
      )}
    </>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
