import {
  Button,
  Dialog,
  DialogContent,
  StatusNotice,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@allrice/ui/workbench';
import { Input } from '@deepseek-ai/dsh-client-ui-primitives';
import { useEffect, useId, useRef, useState } from 'react';
import { useEmployeeDialogLayer } from '../../../apps/web/app/chatflow/employee-dialog-keyboard';
import type { EmployeeSkillLayer } from '../../../apps/web/app/chatflow/employee-skills-host';
import { focusEmployeeSkillDialog } from '../../../apps/web/app/chatflow/employee-skill-source-form';
import {
  EmployeeVocationalDialog,
  useVocationalEscapeGuard,
} from './employee-vocational-dialog';
import css from './employee-vocational-catalog.module.css';

const sources = [
  ['github', 'GitHub 导入'],
  ['zip', '上传技能包'],
  ['employee', '让员工创建'],
] as const;

function AddSkill({
  source,
  onBack,
  returnFocus,
}: {
  source: NonNullable<EmployeeSkillLayer['vocationalSource']>;
  onBack(): void;
  returnFocus(): HTMLElement | null;
}) {
  const { draft, reading, error, onChange, onRead, onCreateSkillDraft } =
    source;
  const id = useId();
  const repositoryInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  const [creating, setCreating] = useState(false);
  const selected = creating ? 'employee' : draft.tab;
  return (
    <EmployeeVocationalDialog
      size="confirm"
      title="添加技能"
      description="技能安装在账号下，再选择给哪些员工启用。"
      onClose={onBack}
      initialFocus={() => repositoryInput.current}
      returnFocus={returnFocus}
      footer={
        <>
          <Button variant="outline" onClick={onBack}>
            取消
          </Button>
          <Button
            loading={reading}
            onClick={(event) => {
              if (creating) {
                onBack();
                onCreateSkillDraft();
              } else if (selected === 'zip') zipInput.current?.click();
              else {
                focusEmployeeSkillDialog(event.currentTarget);
                onRead();
              }
            }}
          >
            {creating ? '去创建' : selected === 'zip' ? '选择文件' : '读取仓库'}
          </Button>
        </>
      }
    >
      <Tabs
        value={selected}
        onValueChange={(tab) => {
          if (reading) return;
          setCreating(tab === 'employee');
          if (tab === 'github' || tab === 'zip') onChange({ ...draft, tab });
        }}
      >
        <TabsList aria-label="技能来源" className={css.tabs} activateOnFocus>
          {sources.map(([value, label]) => (
            <TabsTrigger key={value} value={value} disabled={reading}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="github" className={css.sourcePanel}>
          <label htmlFor={id}>GitHub 仓库地址</label>
          <Input
            ref={repositoryInput}
            data-modal-autofocus
            id={id}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://github.com/组织/仓库"
            value={draft.github}
            readOnly={reading}
            onChange={(event) =>
              onChange({ ...draft, github: event.currentTarget.value })
            }
          />
          <p className={css.muted}>读取仓库后，选择要安装的技能。</p>
        </TabsContent>
        <TabsContent value="zip" className={css.sourcePanel}>
          <strong>技能包</strong>
          <p className={css.muted}>
            选择一个 .zip 文件，查看其中的技能后确认安装。
          </p>
          <input
            ref={zipInput}
            type="file"
            hidden
            accept=".zip"
            aria-label="选择 ZIP 文件"
            disabled={reading}
            onChange={(event) => {
              const file = event.currentTarget.files?.item(0);
              event.currentTarget.value = '';
              if (file) {
                focusEmployeeSkillDialog(event.currentTarget);
                onRead(file);
              }
            }}
          />
        </TabsContent>
        <TabsContent value="employee" className={css.sourcePanel}>
          <strong>告诉员工你需要什么技能</strong>
          <p className={css.muted}>
            先把需求填到对话草稿里，由你补充后发送给员工。
          </p>
        </TabsContent>
      </Tabs>
      {!creating && reading && <StatusNotice>正在读取…</StatusNotice>}
      {!creating && error && <StatusNotice tone="danger">{error}</StatusNotice>}
    </EmployeeVocationalDialog>
  );
}

export function EmployeeVocationalSkillLayer({
  layer,
  returnFocus,
}: {
  layer: EmployeeSkillLayer;
  returnFocus(): HTMLElement | null;
}) {
  const ignoreEscape = useVocationalEscapeGuard();
  const popup = useEmployeeDialogLayer(() => {
    if (!layer.blocked) layer.onBack();
  }, !layer.vocationalSource);
  useEffect(
    () => () => {
      // A Host read can dismiss the layer and disable its opener in one update.
      requestAnimationFrame(() => {
        if (
          document.activeElement === document.body &&
          !document.querySelector('[role="dialog"][aria-modal="true"]')
        )
          returnFocus()?.focus({ preventScroll: true });
      });
    },
    [returnFocus],
  );
  if (layer.vocationalSource)
    return (
      <AddSkill
        source={layer.vocationalSource}
        onBack={layer.onBack}
        returnFocus={returnFocus}
      />
    );

  return (
    <Dialog
      open
      disablePointerDismissal={layer.blocked}
      onOpenChange={(open, event) => {
        if (open) return;
        if (
          layer.blocked ||
          (event.reason === 'escape-key' && ignoreEscape(event.event))
        )
          event.cancel();
        else layer.onBack();
      }}
    >
      <DialogContent
        ref={popup}
        aria-modal="true"
        aria-label={layer.title}
        aria-labelledby={undefined}
        size={layer.small ? 'confirm' : layer.detail ? 'wide' : 'default'}
        finalFocus={returnFocus}
      >
        {layer.content}
      </DialogContent>
    </Dialog>
  );
}
