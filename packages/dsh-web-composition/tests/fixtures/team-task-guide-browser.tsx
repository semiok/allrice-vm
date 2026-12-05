import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { renderEmployeeTeamTaskGuide } from '../../src/employee-team-task-guide';
import '@allrice/ui/tokens.css';

function Fixture() {
  const [detail, setDetail] = useState(false);
  const [guide, setGuide] = useState(false);
  const [enabled, setEnabled] = useState(false);
  return (
    <>
      <Button onClick={() => setDetail(true)}>员工详情</Button>
      <Modal
        open={detail}
        title="员工详情"
        closeLabel="关闭"
        onClose={() => setDetail(false)}
      >
        <Button onClick={() => setGuide(true)}>打开团队任务指南</Button>
        <Button onClick={() => setDetail(false)}>返回工作台</Button>
        {guide &&
          renderEmployeeTeamTaskGuide({
            state: { enabled, granted: true, busy: false },
            enabled,
            working: false,
            example: '请数据分析核对这份报告。',
            error: '',
            close: () => setGuide(false),
            change: setEnabled,
            retry: () => {},
            insert: () => setGuide(false),
          })}
      </Modal>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
