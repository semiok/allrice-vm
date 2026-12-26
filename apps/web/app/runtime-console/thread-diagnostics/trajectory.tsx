'use client';

import type { ThreadTrajectory } from '@allrice/contracts/thread-diagnostics';
import { labelDiagnostic, trajectoryTime } from './copy';
import styles from './panel.module.css';

const lanes = {
  prepare: '平台准备',
  input: '输入',
  model: '模型',
  tool: '工具',
} as const;
const events: Record<string, string> = {
  'system/message': '系统提示词',
  'user/message': '用户提问',
  'turn/start': '模型回合开始',
  'turn/end': '模型回合结束',
  'request/header': '模型请求',
  'assistant/first-text': '首字',
  'assistant/message': '助手回复',
  'assistant/attempt': '模型尝试',
  'tool/call': '工具调用',
  'tool/result': '工具结果',
};
const phases: Record<string, string> = {
  claim: '申请 VM',
  bind: '绑定 VM',
  diskCreate: '创建盘',
  diskReconcile: '检查盘',
  leaseWait: '等待租约',
  attach: '挂载盘',
  egressAndWeb: '准备网关和 Web',
  workDiskAndArtifact: '准备工作盘和运行版本',
  cacheVerify: '检查缓存',
  cacheSeed: '写入缓存',
  msbCreate: '创建原生运行实例',
  msbStart: '启动实例',
  postCreateVerify: '验证实例',
  bootstrap: '初始化实例',
  stageA: '装配运行环境',
  startPing: '等待启动响应',
  check: '检查就绪',
  attest: '验证运行身份',
  stage: '放置运行文件',
  launchPrep: '准备启动',
  dispatch: '分发启动',
  guestAuth: 'Guest 鉴权',
  guestReadyTail: '等待 Guest 就绪',
  firstHost: '验证宿主',
  startOverhead: '启动调度耗时',
  preflight: '启动预检',
};

export function ThreadTrajectoryLanes({
  report,
}: {
  report: ThreadTrajectory;
}) {
  const grouped: Partial<
    Record<keyof typeof lanes, ThreadTrajectory['events']>
  > = {};
  for (const event of report.events) (grouped[event.lane] ??= []).push(event);
  return (
    <>
      {report.journal === 'unbound' && (
        <p className={styles.notice}>
          {report.diagnostic.source === 'entry'
            ? '会话尚未建立。已记录入口失败，当前没有原生轨迹。'
            : '这条诊断没有会话绑定。下方显示已采到的诊断记录。'}
        </p>
      )}
      {report.journal === 'unavailable' && (
        <p className={styles.notice}>
          当前无法读取原生轨迹。下方显示已采到的诊断记录。
        </p>
      )}
      {report.journal === 'partial' && (
        <p className={styles.notice}>下方显示所选问题附近可读取的轨迹。</p>
      )}
      <div className={styles.lanes}>
        {(Object.keys(lanes) as (keyof typeof lanes)[]).map((lane) => (
          <section key={lane} aria-label={lanes[lane]}>
            <h2>{lanes[lane]}</h2>
            {grouped[lane]?.map((event, index) => {
              const name =
                events[event.kind] ??
                labelDiagnostic(
                  event.kind as ThreadTrajectory['diagnostic']['source'],
                  event.code,
                );
              const duration =
                event.durationMs === null
                  ? ''
                  : `${event.durationMs.toLocaleString('zh-CN')} ms`;
              const details = Object.entries(event.phases ?? {});
              const expandable =
                details.length > 0 || (lane === 'tool' && Boolean(event.text));
              return (
                <article key={index}>
                  {event.at && (
                    <time dateTime={event.at}>
                      {trajectoryTime.format(new Date(event.at))}
                    </time>
                  )}
                  {expandable ? (
                    <details>
                      <summary>
                        <strong>{name}</strong>
                      </summary>
                      {details.map(([key, value]) => (
                        <p key={key}>
                          {phases[key] ?? key} {value.toLocaleString('zh-CN')}{' '}
                          ms
                        </p>
                      ))}
                      {event.text && (
                        <p className={styles.trajectoryText}>{event.text}</p>
                      )}
                    </details>
                  ) : (
                    <strong>{name}</strong>
                  )}
                  {event.prompt && (
                    <p>
                      {event.prompt.bytes.toLocaleString('zh-CN')} 字节 · 版本{' '}
                      {event.prompt.fingerprint}
                    </p>
                  )}
                  {(event.code || duration) && (
                    <p>{[event.code, duration].filter(Boolean).join(' · ')}</p>
                  )}
                  {!expandable && event.text && (
                    <p className={styles.trajectoryText}>{event.text}</p>
                  )}
                </article>
              );
            }) ?? <p className={styles.noLane}>无记录</p>}
          </section>
        ))}
      </div>
    </>
  );
}
