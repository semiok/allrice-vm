'use client';

import type { EmployeeAccentColor } from '@allrice/contracts';
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  EmployeeSkillsHost,
  useEmployeeSkillsHostView,
  type EmployeeSkillsHostProps,
} from './employee-skills-host';
import { EmployeeAvatar } from './employee-avatar';
import css from './employee-capabilities-panel.module.css';
import { useCapabilityEscape } from './use-capability-escape';

type CapabilitiesBodyProps = {
  employeeName: string;
  accentColor?: EmployeeAccentColor;
  scopeKey: string;
  active: boolean;
  onRead: () => void;
  layer?: ReactNode;
  showSkills: boolean;
  children: ReactNode;
  workflow?: ReactNode;
};

const PluginLayer = createContext<((layer: ReactNode) => void) | null>(null);

export function useEmployeeCapabilitiesPluginLayer() {
  return useContext(PluginLayer);
}

/** The native Dock owns navigation/focus. Both placements use the same Skill
 * reader, list and detail components. */
export function EmployeeCapabilitiesPanel({
  skillsHost,
  pluginAction,
  ...props
}: CapabilitiesBodyProps & {
  skillsHost?: Omit<EmployeeSkillsHostProps, 'children'>;
  pluginAction?: ReactNode;
}) {
  if (!skillsHost) return <EmployeeCapabilitiesBody {...props} />;
  return (
    <EmployeeSkillsHost {...skillsHost}>
      {(skills) => (
        <EmployeeCapabilitiesBody {...props}>
          {pluginAction}
          {props.children ?? skills.section}
        </EmployeeCapabilitiesBody>
      )}
    </EmployeeSkillsHost>
  );
}

function EmployeeCapabilitiesBody({
  employeeName,
  accentColor,
  scopeKey,
  active,
  onRead,
  layer,
  showSkills,
  children,
  workflow,
}: CapabilitiesBodyProps) {
  const read = useRef(onRead);
  const content = useRef<HTMLDivElement>(null);
  const listFocus = useRef<HTMLElement | null>(null);
  const hadLayer = useRef(false);
  const skills = useEmployeeSkillsHostView();
  const [pluginLayer, setPluginLayer] = useState<ReactNode>(null);
  const skillLayer =
    showSkills && !skills?.layer?.small ? skills?.layer : undefined;
  const layerKey = skillLayer?.navigationKey;
  const hasLayer = Boolean(layer || skillLayer || pluginLayer);
  useCapabilityEscape(content, Boolean(active && skillLayer), () => {
    if (skillLayer && !skillLayer.blocked) skillLayer.onBack();
  });
  read.current = onRead;
  useEffect(() => {
    if (active) read.current();
  }, [active, scopeKey]);
  useEffect(() => {
    if (active && (layerKey || pluginLayer))
      content.current
        ?.querySelector<HTMLElement>('[data-modal-autofocus]')
        ?.focus({ preventScroll: true });
    else if (active && !hasLayer && hadLayer.current) {
      const previous = listFocus.current;
      if (previous?.isConnected && content.current?.contains(previous))
        previous.focus({ preventScroll: true });
      else
        (
          content.current?.querySelector<HTMLElement>(
            'button:not([disabled])',
          ) ?? content.current
        )?.focus({ preventScroll: true });
    }
    hadLayer.current = hasLayer;
  }, [active, layerKey, pluginLayer, hasLayer]);
  return (
    <section
      className={css.panel}
      aria-label={`${employeeName} · 能力`}
      data-employee-capabilities
    >
      <header className={css.identity}>
        <EmployeeAvatar
          name={employeeName}
          accentColor={accentColor}
          size={28}
        />
        <div>
          <h2>{employeeName} · 能力</h2>
          <p>{workflow ? '工作场景和技能' : '插件、工作场景和技能'}</p>
        </div>
      </header>
      <PluginLayer.Provider value={setPluginLayer}>
        <div
          ref={content}
          tabIndex={-1}
          className={css.content}
          onFocusCapture={(event) => {
            if (!hasLayer && event.target instanceof HTMLElement)
              listFocus.current = event.target;
          }}
        >
          {layer || skillLayer ? (
            <div className={css.layer}>{layer ?? skillLayer?.content}</div>
          ) : (
            <>
              <div className={css.body} hidden={Boolean(pluginLayer)}>
                {workflow}
                {children}
              </div>
              {pluginLayer && <div className={css.layer}>{pluginLayer}</div>}
            </>
          )}
        </div>
      </PluginLayer.Provider>
    </section>
  );
}
