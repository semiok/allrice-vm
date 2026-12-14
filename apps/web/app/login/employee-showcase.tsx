'use client';

import { useEffect, useRef, useState } from 'react';
import {
  IconCheckOutlineRegular,
  IconCloseOutlineRegular,
  IconFullscreenOutlineRegular,
  SegmentedTabs,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@allrice/ui/workbench';
import {
  showcaseTeams,
  type ShowcaseTeamId,
} from './employee-showcase-examples';

const panelId = 'auth-team-relay';
const tab = (value: ShowcaseTeamId) => ({
  value,
  id: `auth-team-${value}`,
  panelId,
  label: showcaseTeams[value].label,
});
const tabs = [
  tab('market'),
  tab('science'),
  tab('product'),
  tab('rd'),
] as const;
const phaseDuration = 2400;
const deliveredDuration = 4600;

/** Public examples independent of the tenant's employees and of login. */
export function EmployeeShowcase() {
  const previewHost = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<ShowcaseTeamId>();
  const [phase, setPhase] = useState(0);
  const [switching, setSwitching] = useState(false);
  const [motion, setMotion] = useState<'paused' | 'playing' | 'reduced'>(
    'paused',
  );
  const [previewOpen, setPreviewOpen] = useState(false);
  const teamId = selected ?? 'market';
  const team = showcaseTeams[teamId];
  const step = motion === 'reduced' ? 2 : phase;

  useEffect(() => {
    const compact = window.matchMedia(
      '(max-width: 900px), (max-height: 589px)',
    );
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const form = previewHost.current
      ?.closest('main')
      ?.querySelector('.auth-form');
    function updateMotion(focused = form?.matches(':focus-within')) {
      if (compact.matches && previewOpen) setPreviewOpen(false);
      setMotion(
        reduced.matches
          ? 'reduced'
          : compact.matches || document.hidden || previewOpen || focused
            ? 'paused'
            : 'playing',
      );
    }
    const sync = () => updateMotion();
    const focusIn = () => updateMotion(true);
    const focusOut = (event: Event) => {
      const next = (event as FocusEvent).relatedTarget;
      updateMotion(next instanceof Node && form?.contains(next));
    };
    sync();
    compact.addEventListener('change', sync);
    reduced.addEventListener('change', sync);
    document.addEventListener('visibilitychange', sync);
    form?.addEventListener('focusin', focusIn);
    form?.addEventListener('focusout', focusOut);
    return () => {
      compact.removeEventListener('change', sync);
      reduced.removeEventListener('change', sync);
      document.removeEventListener('visibilitychange', sync);
      form?.removeEventListener('focusin', focusIn);
      form?.removeEventListener('focusout', focusOut);
    };
  }, [previewOpen]);

  useEffect(() => {
    if (motion !== 'playing') return;
    const timer = window.setTimeout(
      () => setPhase((current) => (current + 1) % 3),
      phase === 2 ? deliveredDuration : phaseDuration,
    );
    return () => window.clearTimeout(timer);
  }, [motion, phase, teamId]);

  useEffect(() => {
    if (!selected) return;
    const timer = window.setTimeout(() => setSwitching(false), 620);
    return () => window.clearTimeout(timer);
  }, [selected]);

  return (
    <>
      <section
        className="auth-workspace-intro"
        aria-label="AI 员工团队协作示例"
      >
        <div className="auth-team-statement">
          <div className="auth-team-caption">
            <h2>精干团队，各有所长</h2>
            <p>AI 员工共享成果，多轮接力交付成品。</p>
          </div>
          <SegmentedTabs
            items={tabs}
            value={teamId}
            onChange={(value) => {
              if (value === teamId) return;
              setSelected(value);
              setPhase(0);
              setSwitching(true);
            }}
            label="选择团队"
            className="auth-team-tabs"
          />
          <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
            <div
              key={teamId}
              className="auth-team-relay"
              id={panelId}
              role="tabpanel"
              aria-labelledby={`auth-team-${teamId}`}
              data-team={teamId}
              data-step={step}
              data-switching={switching ? '' : undefined}
              data-paused={motion !== 'playing' ? '' : undefined}
            >
              <svg
                className="auth-team-thread"
                viewBox="0 0 464 340"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <path d="M61 54V125Q61 160 96 160H250" />
                <path
                  pathLength="100"
                  data-carrier="0"
                  d="M61 68V125Q61 160 96 160H226"
                />
                <path d="M410 159V237Q410 285 366 285H295" />
                <path
                  pathLength="100"
                  data-carrier="1"
                  d="M410 182V237Q410 285 366 285H324"
                />
              </svg>
              {team.members.map((member, index) => {
                const done = index < step;
                const working = index === step;
                const moving = working && motion === 'playing';
                return (
                  <article
                    key={member.role}
                    className="auth-team-worker"
                    data-state={done ? 'done' : working ? 'working' : 'waiting'}
                  >
                    <span
                      className="auth-team-avatar"
                      data-avatar={member.avatar}
                      data-moving={moving ? '' : undefined}
                      aria-hidden="true"
                    />
                    <div className="auth-team-role">
                      <strong>{member.role}</strong>
                      <small>
                        {done
                          ? member.done
                          : working
                            ? `正在${member.working}`
                            : '等待接力'}
                      </small>
                    </div>
                    <span className="auth-team-indicator" aria-hidden="true">
                      {done ? (
                        <IconCheckOutlineRegular size={16} />
                      ) : working ? (
                        <span className="auth-team-wave">
                          <i />
                          <i />
                          <i />
                        </span>
                      ) : null}
                    </span>
                  </article>
                );
              })}
              <DialogTrigger
                className="auth-team-result"
                aria-label={`预览${team.title}`}
                data-delivered={step === 2 ? '' : undefined}
              >
                <span className="auth-team-thumb" aria-hidden="true">
                  <span className="auth-team-cover" />
                </span>
                <span className="auth-team-result-meta">
                  <strong>{team.title}</strong>
                  <small>
                    {team.format}
                    <em>{step === 2 ? '已交付' : '成品预览'}</em>
                  </small>
                </span>
                <IconFullscreenOutlineRegular
                  size={16}
                  className="auth-team-expand"
                  aria-hidden="true"
                />
              </DialogTrigger>
            </div>
            <DialogContent
              container={previewHost}
              className="auth-team-preview"
              backdrop="soft"
            >
              <DialogHeader className="auth-team-preview-header">
                <DialogTitle>{team.title}</DialogTitle>
                <DialogClose
                  className="auth-team-preview-close"
                  aria-label="关闭成品预览"
                >
                  <IconCloseOutlineRegular size={17} aria-hidden="true" />
                </DialogClose>
              </DialogHeader>
              <DialogBody className="auth-team-preview-body">
                <article className="auth-team-sample">{team.sample}</article>
                <p className="auth-team-preview-note">
                  {team.members.map(({ role }) => role).join(' → ')}
                  &#x3000;·&#x3000;成品节选
                </p>
              </DialogBody>
            </DialogContent>
          </Dialog>
        </div>
      </section>
      <div className="auth-team-portal" ref={previewHost} />
    </>
  );
}
