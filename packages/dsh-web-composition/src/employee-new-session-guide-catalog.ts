import { brandMediaRelease } from '@allrice/contracts';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type { EmployeeAccountActiveRoot } from './employee-account-workbench';
import { observeBrandMediaGrant } from './employee-brand-media';
import { sameEmployeePluginGrant } from './employee-plugin-carrier-authority';
import {
  employeePluginDirectoryChanged,
  readEmployeePluginGrant,
} from './employee-plugin-carrier-http';
import type { EmployeePluginScope } from './employee-plugin-carrier-authority';

type InputDock = PropsRuntime<'conversation.input.dock'>;

export function canShowNewSessionGuide(
  session: Pick<
    InputDock['session'],
    'openState' | 'blank' | 'running' | 'promptAttempted'
  >,
  input: Pick<InputDock['input'], 'phase'>,
  hasTargets: boolean,
) {
  return (
    session.openState === 'open' &&
    session.blank &&
    !session.running &&
    !session.promptAttempted &&
    !hasTargets &&
    input.phase !== 'adjudicating' &&
    input.phase !== 'submitting'
  );
}

export type NewSessionGuidePage = 'industry' | 'apps' | 'guide';

export interface IndustryPackGuide {
  readonly id: string;
  readonly releaseRevision: string;
  readonly title: string;
  readonly description: string;
  /** The providing feature rechecks this grant when opening its page. */
  open(signal: AbortSignal): void;
}

type WatchCapability<T> = (
  scope: EmployeePluginScope,
  signal: AbortSignal,
  publish: (value: T) => void,
) => void;

/** Provider values represent only confirmed grants for this exact scope.
 * A provider clears a revoked or uncertain grant before rereading. */
export interface NewSessionGuideSources {
  readonly teamTasks?: {
    watch(
      root: EmployeeAccountActiveRoot,
      signal: AbortSignal,
      publish: (available: boolean) => void,
    ): void;
    verify(
      root: EmployeeAccountActiveRoot,
      signal: AbortSignal,
    ): Promise<boolean | undefined>;
  };
  readonly watchIndustry?: WatchCapability<readonly IndustryPackGuide[]>;
}

export function newSessionGuidePages(
  industry: readonly IndustryPackGuide[],
  brandMedia: boolean,
  teamTasks: boolean,
): NewSessionGuidePage[] {
  const pages: NewSessionGuidePage[] = [];
  if (industry.length > 0) pages.push('industry');
  if (brandMedia || teamTasks) pages.push('apps');
  return [...pages, 'guide'];
}

export function watchGuideBrandMedia(
  scope: EmployeePluginScope,
  signal: AbortSignal,
  publish: (available: boolean) => void,
) {
  let reading: AbortController | undefined;
  let available = false;

  function report(next: boolean) {
    available = next;
    publish(next);
  }

  function refresh() {
    if (signal.aborted) return;
    reading?.abort();
    reading = new AbortController();
    const attempt = AbortSignal.any([signal, reading.signal]);
    report(false);
    void readEmployeePluginGrant(scope, brandMediaRelease.moduleId, attempt)
      .then(async (grant) => {
        if (
          attempt.aborted ||
          !grant?.employee ||
          !sameEmployeePluginGrant(grant, {
            ...grant,
            release: brandMediaRelease,
          })
        )
          return;
        let revoked = false;
        await observeBrandMediaGrant(
          { scope, grant, signal: attempt },
          attempt,
          () => {
            revoked = true;
            if (!attempt.aborted) report(false);
          },
        );
        if (!revoked && !attempt.aborted) report(true);
      })
      .catch(() => {
        if (!attempt.aborted) report(false);
      });
  }

  document.addEventListener(
    'visibilitychange',
    () => {
      if (!document.hidden && !available) refresh();
    },
    { signal },
  );
  window.addEventListener(employeePluginDirectoryChanged(scope), refresh, {
    signal,
  });
  refresh();
}
