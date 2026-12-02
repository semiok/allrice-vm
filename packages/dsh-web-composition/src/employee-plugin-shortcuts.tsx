import { useState, type ComponentType, type CSSProperties } from 'react';
import {
  Button,
  IconChevronRightOutlineRegular,
  Menu,
  MenuItemButton,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  employeeColorForeground,
  employeeColorPalette,
  type EmployeePaletteColor,
} from '@allrice/contracts';
import { splitEmployeePluginShortcuts } from './employee-plugin-quick-dock-model';
import css from './employee-plugin-quick-dock.module.css';

export interface EmployeePluginShortcut {
  id: string;
  name: string;
  color: EmployeePaletteColor;
  Icon: ComponentType<{ size: number }>;
}

export const morePluginShortcuts = 'more';

export function employeePluginTone(plugin: EmployeePluginShortcut) {
  return {
    '--ar-plugin-tone': employeeColorPalette[plugin.color].value,
    '--ar-plugin-on-tone': employeeColorForeground(plugin.color),
  } as CSSProperties;
}

export function EmployeePluginIcon({
  plugin,
}: {
  plugin: EmployeePluginShortcut;
}) {
  return (
    <span
      className={css.icon}
      style={employeePluginTone(plugin)}
      aria-hidden="true"
    >
      <plugin.Icon size={16} />
    </span>
  );
}

export function EmployeePluginShortcuts<T extends EmployeePluginShortcut>({
  available,
  expanded,
  isActive,
  mountLauncher,
  onOpen,
  openManagement,
}: {
  available: readonly T[];
  expanded?: string;
  isActive(plugin: T): boolean;
  mountLauncher(id: string, button: HTMLButtonElement | null): void;
  onOpen(plugin: T, launcherId: string): void;
  openManagement(): void;
}) {
  const [more, setMore] = useState(false);
  const { inline, overflow } = splitEmployeePluginShortcuts(available);
  return (
    <>
      <div className={css.sectionHeader}>
        <h2>应用插件</h2>
        {overflow > 0 ? (
          <Menu
            open={more}
            onClose={() => setMore(false)}
            anchor={
              <Button
                size="sm"
                variant="ghost"
                className={css.more}
                ref={(button) => mountLauncher(morePluginShortcuts, button)}
                aria-expanded={more}
                aria-haspopup="menu"
                onClick={() => setMore(!more)}
              >
                更多 {overflow} 项
                <IconChevronRightOutlineRegular size={16} />
              </Button>
            }
            align="end"
            portal
            listClassName={css.moreMenu}
            footer={[{ id: 'manage', label: '在职业技能中管理' }]}
            onSelect={() => {
              setMore(false);
              openManagement();
            }}
          >
            <div className={css.moreGrid} role="presentation">
              {available.map((plugin) => (
                <MenuItemButton
                  key={plugin.id}
                  icon={<EmployeePluginIcon plugin={plugin} />}
                  onSelect={() => {
                    setMore(false);
                    onOpen(plugin, morePluginShortcuts);
                  }}
                >
                  {plugin.name}
                </MenuItemButton>
              ))}
            </div>
          </Menu>
        ) : (
          !available.length && (
            <Button
              size="sm"
              variant="ghost"
              className={css.more}
              onClick={openManagement}
            >
              管理
            </Button>
          )
        )}
      </div>
      {!!inline.length && (
        <div className={css.grid}>
          {inline.map((plugin) => {
            const active = isActive(plugin);
            return (
              <Button
                key={plugin.id}
                ref={(button) => mountLauncher(plugin.id, button)}
                className={css.shortcut}
                style={employeePluginTone(plugin)}
                size="sm"
                variant="outline"
                aria-haspopup="dialog"
                aria-expanded={expanded === plugin.id}
                data-active={active ? 'true' : undefined}
                onClick={() => onOpen(plugin, plugin.id)}
              >
                <EmployeePluginIcon plugin={plugin} />
                <span className={css.shortcutName}>{plugin.name}</span>
                {active && <span className={css.dot} aria-hidden="true" />}
              </Button>
            );
          })}
        </div>
      )}
    </>
  );
}
