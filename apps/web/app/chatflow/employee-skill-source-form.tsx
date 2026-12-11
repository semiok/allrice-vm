'use client';

import { useId, useRef, useState, type ReactNode } from 'react';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconButton,
  StatusNotice,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@allrice/ui/workbench';
import {
  IconChevronLeftOutlineRegular,
  IconCloseOutlineRegular,
  Input,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  useEmployeeDialogKeyboard,
  useEmployeeDialogLayer,
} from './employee-dialog-keyboard';
import css from './employee-skills-host.module.css';

export interface EmployeeSkillSourceDraft {
  tab: 'github' | 'zip';
  github: string;
  file: File | null;
}

export interface VocationalSkillSourceProps {
  draft: EmployeeSkillSourceDraft;
  reading: boolean;
  error?: string;
  onChange: (draft: EmployeeSkillSourceDraft) => void;
  onRead: (file?: File) => void;
  onCreateSkillDraft: () => void;
}

const vocationalSkillSources = [
  { value: 'github', label: 'GitHub 导入' },
  { value: 'zip', label: '上传技能包' },
  { value: 'employee', label: '让员工创建' },
] as const;

export function VocationalSkillSourceDialog({
  draft,
  reading,
  error,
  onChange,
  onRead,
  onCreateSkillDraft,
  onBack,
}: VocationalSkillSourceProps & { onBack: () => void }) {
  const id = useId();
  const repositoryInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  const [creating, setCreating] = useState(false);
  const selected = creating ? 'employee' : draft.tab;
  const { ignoreEscape } = useEmployeeDialogKeyboard(true);
  const popup = useEmployeeDialogLayer(onBack, true);
  return (
    <Dialog
      open
      onOpenChange={(open, event) => {
        if (open) return;
        if (ignoreEscape(event.reason, event.event)) event.cancel();
        else onBack();
      }}
    >
      <DialogContent
        ref={popup}
        aria-modal="true"
        size="confirm"
        initialFocus={() => repositoryInput.current}
      >
        <DialogHeader
          close={
            <IconButton aria-label="关闭" onClick={onBack}>
              <IconCloseOutlineRegular size={16} />
            </IconButton>
          }
        >
          <DialogTitle>添加技能</DialogTitle>
          <DialogDescription>
            技能安装在账号下，再选择给哪些员工启用。
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Tabs
            value={selected}
            onValueChange={(next) => {
              if (reading) return;
              setCreating(next === 'employee');
              if (next === 'github' || next === 'zip')
                onChange({ ...draft, tab: next });
            }}
          >
            <TabsList
              aria-label="技能来源"
              className={css.vocationalSourceTabs}
              activateOnFocus
            >
              {vocationalSkillSources.map((source) => (
                <TabsTrigger
                  key={source.value}
                  value={source.value}
                  disabled={reading}
                >
                  {source.label}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value="github" className={css.vocationalSourcePanel}>
              <label htmlFor={`${id}-url`}>GitHub 仓库地址</label>
              <Input
                ref={repositoryInput}
                id={`${id}-url`}
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://github.com/组织/仓库"
                value={draft.github}
                readOnly={reading}
                data-modal-autofocus
                onChange={(event) =>
                  onChange({ ...draft, github: event.currentTarget.value })
                }
              />
              <p>读取仓库后，选择要安装的技能。</p>
            </TabsContent>
            <TabsContent value="zip" className={css.vocationalSourcePanel}>
              <strong>技能包</strong>
              <p>选择一个 .zip 文件，查看其中的技能后确认安装。</p>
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
            <TabsContent value="employee" className={css.vocationalSourcePanel}>
              <strong>告诉员工你需要什么技能</strong>
              <p>先把需求填到对话草稿里，由你补充后发送给员工。</p>
            </TabsContent>
          </Tabs>
          {!creating && reading && (
            <EmployeeSkillFeedback busy>正在读取…</EmployeeSkillFeedback>
          )}
          {!creating && error && (
            <EmployeeSkillFeedback>{error}</EmployeeSkillFeedback>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onBack}>
            取消
          </Button>
          <Button
            type="button"
            loading={reading}
            onClick={(event) => {
              if (creating) {
                onBack();
                onCreateSkillDraft();
              } else if (selected === 'zip') {
                zipInput.current?.click();
              } else {
                focusEmployeeSkillDialog(event.currentTarget);
                onRead();
              }
            }}
          >
            {creating ? '去创建' : selected === 'zip' ? '选择文件' : '读取仓库'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function EmployeeSkillPage({
  title,
  backLabel,
  blocked = false,
  onBack,
  onClose,
  children,
  footer,
}: {
  title: string;
  backLabel?: string;
  blocked?: boolean;
  onBack: () => void;
  onClose?: () => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <>
      <DialogHeader
        className={css.header}
        leading={
          backLabel ? (
            <IconButton
              variant="ghost"
              aria-label={backLabel}
              disabled={blocked}
              onClick={onBack}
              data-modal-autofocus
            >
              <IconChevronLeftOutlineRegular size={16} />
            </IconButton>
          ) : undefined
        }
        close={
          <IconButton
            aria-label="关闭"
            disabled={blocked}
            onClick={onClose ?? onBack}
          >
            <IconCloseOutlineRegular size={16} />
          </IconButton>
        }
      >
        <h2 className={css.pageTitle}>{title}</h2>
      </DialogHeader>
      <DialogBody className={css.body}>{children}</DialogBody>
      {footer && <DialogFooter className={css.footer}>{footer}</DialogFooter>}
    </>
  );
}

/** The public native card remains focusable while an explicit action disables
 * its controls. No trap or document keyboard listener is added here. */
export function focusEmployeeSkillDialog(control: HTMLElement) {
  control
    .closest<HTMLElement>('[role="dialog"]')
    ?.focus({ preventScroll: true });
}

export function EmployeeSkillFeedback({
  busy,
  children,
}: {
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <StatusNotice
      className={css.feedback}
      tone={busy ? 'neutral' : 'danger'}
      aria-busy={busy || undefined}
    >
      <span className={css.feedbackRow}>
        {busy && <span className={css.spinner} aria-hidden="true" />}
        <span>{children}</span>
      </span>
    </StatusNotice>
  );
}

/** A real File is retained only in the current page. Selection never submits,
 * reads an archive, creates a preview or writes an installation. */
export function EmployeeSkillSourceForm({
  operation,
  name,
  draft,
  reading,
  standalone,
  error,
  onChange,
  onRead,
  onBack,
  parentBackLabel = '返回员工详情',
}: {
  operation: 'install' | 'update';
  name?: string;
  draft: EmployeeSkillSourceDraft;
  reading: boolean;
  standalone?: boolean;
  error?: string;
  onChange: (draft: EmployeeSkillSourceDraft) => void;
  onRead: () => void;
  onBack: () => void;
  parentBackLabel?: string;
}) {
  const id = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const zip = draft.tab === 'zip';
  const choose = () => fileInput.current?.click();
  return (
    <EmployeeSkillPage
      title={operation === 'update' ? `更新“${name ?? '未提供'}”` : '添加技能'}
      backLabel={operation === 'update' ? '返回技能详情' : parentBackLabel}
      onBack={onBack}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onBack}>
            取消
          </Button>
          {zip && draft.file && (
            <Button
              type="button"
              variant="outline"
              disabled={reading}
              onClick={choose}
            >
              重新选择
            </Button>
          )}
          <Button
            type="button"
            disabled={reading || (zip && !draft.file)}
            loading={reading}
            onClick={(event) => {
              focusEmployeeSkillDialog(event.currentTarget);
              onRead();
            }}
          >
            {reading ? '读取中' : error ? '重试' : '读取'}
          </Button>
        </>
      }
    >
      {standalone && (
        <p className={css.caption}>当前工作台支持只含一个 SKILL.md 的技能。</p>
      )}
      <Tabs
        value={draft.tab}
        onValueChange={(next) => {
          if (!reading && (next === 'github' || next === 'zip'))
            onChange({ ...draft, tab: next });
        }}
      >
        <TabsList aria-label="安装来源" className={css.tabs} activateOnFocus>
          <TabsTrigger value="github" disabled={reading}>
            GitHub 链接
          </TabsTrigger>
          <TabsTrigger value="zip" disabled={reading}>
            压缩包
          </TabsTrigger>
        </TabsList>
        <input
          ref={fileInput}
          className={css.fileInput}
          type="file"
          hidden
          accept=".zip"
          tabIndex={-1}
          aria-label="选择 ZIP 文件"
          disabled={reading}
          onChange={(event) => {
            const file = event.currentTarget.files?.item(0);
            if (file) onChange({ ...draft, file });
            event.currentTarget.value = '';
          }}
        />
        <TabsContent value="github" className={css.tabPanel}>
          <div className={css.field}>
            <label htmlFor={`${id}-url`}>仓库链接</label>
            <Input
              id={`${id}-url`}
              inputMode="url"
              value={draft.github}
              autoComplete="off"
              spellCheck={false}
              placeholder="https://github.com/账号/仓库"
              readOnly={reading}
              onChange={(event) =>
                onChange({ ...draft, github: event.target.value })
              }
            />
          </div>
          <p className={css.help}>目前只支持公开仓库，根目录要有 SKILL.md。</p>
        </TabsContent>
        <TabsContent value="zip" className={css.tabPanel}>
          {draft.file ? (
            <div className={css.fileRow}>
              <span>{draft.file.name}</span>
              {reading && <span className={css.caption}>正在读取…</span>}
            </div>
          ) : (
            <div
              className={css.drop}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                const file = event.dataTransfer.files.item(0);
                if (file && !reading) onChange({ ...draft, file });
              }}
            >
              <p>把 .zip 文件拖到这里</p>
              <Button type="button" variant="outline" onClick={choose}>
                选择文件
              </Button>
            </div>
          )}
          <p className={css.help}>根目录要有 SKILL.md，压缩包不超过 8 MB。</p>
        </TabsContent>
      </Tabs>
      {reading && <EmployeeSkillFeedback busy>正在读取…</EmployeeSkillFeedback>}
      {error && <EmployeeSkillFeedback>{error}</EmployeeSkillFeedback>}
      <section className={css.limits} aria-label="文件要求">
        <h3>文件要求</h3>
        <p>
          正文不超过 256 KB；资源最多 32 个，每个不超过 128 KB，合计不超过 512
          KB。压缩包不超过 8 MB。
        </p>
      </section>
    </EmployeeSkillPage>
  );
}
