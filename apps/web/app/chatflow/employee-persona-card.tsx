'use client';

import type { EmployeeDetailsProfile } from '@allrice/contracts';
import type { ReactNode } from 'react';
import type { EmployeeAccentColor } from '@allrice/contracts';
import { employeeAccent, employeeAccentStyle } from './employee-navigation';
import css from './employee-persona-card.module.css';

const expressionStyleLabels = {
  concise: '简洁，结论优先',
  structured: '结构清晰，分步说明',
  exploratory: '比较方案与取舍',
} as const;

/** Render the authorized profile projection without deriving edit permission
 * from its saved values. The caller supplies an action only when allowed. */
export function EmployeeAvatar({
  name,
  accentColor,
  className,
  mark,
}: {
  name: string;
  accentColor?: EmployeeAccentColor;
  className?: string;
  mark?: string;
}) {
  return (
    <span
      className={className ? `${css.avatar} ${className}` : css.avatar}
      style={employeeAccentStyle(name, accentColor)}
      aria-hidden="true"
    >
      {mark ?? (Array.from(name)[0] || '员')}
    </span>
  );
}

export function EmployeePersonaCard({
  profile,
  view = 'personal',
  flat = false,
  memoryEntry,
  editAction,
}: {
  profile: EmployeeDetailsProfile;
  view?: 'personal' | 'shared';
  flat?: boolean;
  memoryEntry?: ReactNode;
  editAction?: ReactNode;
}) {
  return (
    <section
      className={flat ? `${css.card} ${css.flat}` : css.card}
      aria-label="基础与人设"
      data-employee-accent={employeeAccent(
        profile.name,
        profile.appearance?.accentColor,
      )}
      style={employeeAccentStyle(profile.name, profile.appearance?.accentColor)}
    >
      <div className={css.identity}>
        <EmployeeAvatar
          name={profile.name}
          accentColor={profile.appearance?.accentColor}
        />
        <h3 className={css.name}>{profile.name}</h3>
        {(memoryEntry || editAction) && (
          <div className={css.actions}>
            {memoryEntry}
            {editAction}
          </div>
        )}
      </div>
      <dl className={css.persona}>
        <div className={css.field}>
          <dt>使命</dt>
          <dd>{profile.identity.mission}</dd>
        </div>
        <div className={css.field}>
          <dt>工作方式</dt>
          <dd>{profile.identity.workStyle}</dd>
        </div>
        {view === 'personal' && (
          <div className={css.field}>
            <dt>表达偏好</dt>
            <dd>
              {profile.expressionStyle
                ? expressionStyleLabels[profile.expressionStyle]
                : '未设置'}
            </dd>
          </div>
        )}
      </dl>
    </section>
  );
}
