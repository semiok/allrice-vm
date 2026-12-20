import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  useInsertionEffect,
  type ComponentType,
  type CSSProperties,
} from 'react';

// RC.4's public symbol artwork inherits CSS variables at the use site.
// Retain the regular default for every instance outside these controls.
const workbenchIconStroke = `
  :where(symbol[stroke-width="1"]:is(
    #dsw-icon-search-outline-regular,
    #dsw-icon-folder-open-outline-regular,
    #dsw-icon-plus-outline-regular
  )) {
    stroke-width: var(--workbench-icon-stroke-width, 1px);
  }
`;

/** Preserve the existing weight and use the public icon for the drawing. */
export function WorkbenchStrokeIcon({
  icon: Icon,
  size,
  stroke = size / 16,
}: {
  icon: ComponentType<IconProps>;
  size: number;
  stroke?: number;
}) {
  useInsertionEffect(() => {
    const head = document.head;
    if (head.querySelector('style[data-allrice-workbench-icon-stroke]')) return;

    const stylesheet = document.createElement('style');
    stylesheet.setAttribute('data-allrice-workbench-icon-stroke', '');
    stylesheet.textContent = workbenchIconStroke;
    head.append(stylesheet);
  }, []);

  const style: CSSProperties & { '--workbench-icon-stroke-width': string } = {
    '--workbench-icon-stroke-width': stroke + 'px',
  };
  return (
    <svg width={size} height={size} aria-hidden="true" style={style}>
      <Icon size={size} />
    </svg>
  );
}
