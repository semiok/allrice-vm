'use client';

import { useRef, useState } from 'react';
import {
  Badge,
  Button,
  CapabilityCard,
  CapabilityGrid,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusNotice,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@allrice/ui/workbench';
import styles from './gallery.module.css';

const capabilities = [
  {
    title: '资料整理',
    description:
      '把资料和访谈记录汇总成有来源的简报，整理成团队可以直接查阅的文档。',
    mark: '资',
  },
  {
    title: '品牌自媒体',
    description: '管理选题、稿件与发布计划，集中查看素材与团队协作进度。',
    mark: '品',
  },
  {
    title: '交付质检',
    description:
      '检查成品中的引用、格式与附件，按交付要求给出逐条检查结果和修改建议。检查结束后可以保存报告，便于后续对照。',
    mark: '检',
  },
] as const;

const ellipsis = (
  <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <circle cx="3" cy="8" r="1" />
    <circle cx="8" cy="8" r="1" />
    <circle cx="13" cy="8" r="1" />
  </svg>
);

function EmployeeSelect({ name = '适用员工' }: { name?: string }) {
  return (
    <Select
      defaultValue="all"
      items={[
        { label: '全部员工', value: 'all' },
        { label: '内容编辑', value: 'editor' },
      ]}
    >
      <SelectTrigger aria-label={name}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">全部员工</SelectItem>
        <SelectItem value="editor">内容编辑</SelectItem>
      </SelectContent>
    </Select>
  );
}

export function WorkbenchGallery({
  toggleTheme,
}: {
  toggleTheme?: () => void;
}) {
  const [enabled, setEnabled] = useState(false);
  const [notice, setNotice] = useState('');
  const [view, setView] = useState('catalog');
  const [install, setInstall] = useState(false);
  const [size, setSize] = useState<'default' | 'confirm' | 'wide'>('default');
  const field = useRef<HTMLInputElement>(null);

  return (
    <section
      className={styles.gallery}
      aria-labelledby="workbench-gallery-heading"
    >
      <header className={styles.heading}>
        <div>
          <h1 id="workbench-gallery-heading">工作台组件</h1>
          <p>职业技能与员工启停</p>
        </div>
        {toggleTheme && (
          <Button variant="outline" onClick={toggleTheme}>
            切换主题
          </Button>
        )}
      </header>

      <Tabs value={view} onValueChange={(value) => setView(String(value))}>
        <div className={styles.toolbar}>
          <TabsList aria-label="能力分类">
            <TabsTrigger value="catalog">能力目录</TabsTrigger>
            <TabsTrigger value="employees">员工启停</TabsTrigger>
          </TabsList>
          <EmployeeSelect />
        </div>
        <TabsContent value="catalog">
          <CapabilityGrid>
            {capabilities.map(({ title, description, mark }, index) => {
              const base = {
                title,
                description,
                meta: '平台提供',
                media: <span className={styles.mark}>{mark}</span>,
              };
              const onDetails = () => {
                setSize('default');
                setInstall(true);
              };
              if (index === 0)
                return (
                  <CapabilityCard
                    key={title}
                    {...base}
                    status="available"
                    actions={{ install: onDetails }}
                    onDetails={onDetails}
                  />
                );
              if (index === 1)
                return (
                  <CapabilityCard
                    key={title}
                    {...base}
                    status="installed"
                    actions={{ manage: onDetails }}
                    onDetails={onDetails}
                  />
                );
              return (
                <CapabilityCard
                  key={title}
                  {...base}
                  status="enabled"
                  actions={{ open: onDetails }}
                  onDetails={onDetails}
                />
              );
            })}
          </CapabilityGrid>
        </TabsContent>
        <TabsContent value="employees">
          <CapabilityGrid mode="employee">
            <CapabilityCard
              mode="employee"
              title="资料整理"
              description="允许内容编辑调用资料整理。"
              status={enabled ? 'enabled' : 'installed'}
              actions={{ setEnabled }}
            />
            <CapabilityCard
              mode="employee"
              title="交付质检"
              description="该能力由平台分配给员工。"
              status="unavailable"
            />
          </CapabilityGrid>
        </TabsContent>
      </Tabs>

      <section className={styles.samples} aria-label="操作样例">
        <h2>操作样例</h2>
        <div className={styles.controls}>
          <div className={styles.control}>
            <span>允许员工使用</span>
            <Switch
              label="允许员工使用"
              checked={enabled}
              onCheckedChange={setEnabled}
            />
          </div>
          <Popover>
            <PopoverTrigger render={<Button variant="outline" />}>
              分配说明
            </PopoverTrigger>
            <PopoverContent>
              <PopoverTitle className={styles.popupTitle}>
                员工能力
              </PopoverTitle>
              <p className={styles.popupCopy}>
                启用后，员工可在工作台使用已分配的技能。
              </p>
              <PopoverClose render={<Button variant="outline" />}>
                知道了
              </PopoverClose>
            </PopoverContent>
          </Popover>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<IconButton aria-label="更多操作">{ellipsis}</IconButton>}
            />
            <DropdownMenuContent>
              <DropdownMenuItem onClick={() => setNotice('已复制说明')}>
                复制说明
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setNotice('已查看安装记录')}>
                安装记录
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Badge>平台提供</Badge>
        </div>
        <div className={styles.controls}>
          <Dialog open={install} onOpenChange={setInstall}>
            <DialogTrigger
              render={<Button variant="outline" />}
              onClick={() => setSize('default')}
            >
              能力详情
            </DialogTrigger>
            <DialogContent size={size} initialFocus={field}>
              <DialogHeader>
                <DialogTitle>分配资料整理</DialogTitle>
                <DialogDescription>
                  为员工启用资料整理，便于在对话中引用团队资料。
                </DialogDescription>
              </DialogHeader>
              <DialogBody>
                <label className={styles.field}>
                  分配备注
                  <input ref={field} placeholder="选填" />
                </label>
                <div className={styles.controls}>
                  <EmployeeSelect name="分配给" />
                </div>
              </DialogBody>
              <DialogFooter>
                <DialogClose render={<Button variant="outline" />}>
                  取消
                </DialogClose>
                <DialogClose
                  render={<Button />}
                  onClick={() => setNotice('已保存分配')}
                >
                  保存
                </DialogClose>
              </DialogFooter>
            </DialogContent>
          </Dialog>
          <Button
            variant="outline"
            onClick={() => {
              setSize('confirm');
              setInstall(true);
            }}
          >
            窄确认
          </Button>
          <Button
            variant="installed"
            onClick={() => {
              setSize('wide');
              setInstall(true);
            }}
          >
            宽表格
          </Button>
          <Button disabled>暂不可用</Button>
        </div>
        {notice && <StatusNotice>{notice}</StatusNotice>}
      </section>
    </section>
  );
}
