import { bindEmployeeBrandMedia } from '../../employee-brand-media';
import type { EmployeeAccountWorkbenchPort } from '../../employee-account-workbench';
import type { WorkbenchFeature } from '../scope';

type BrandMediaPorts = Pick<
  EmployeeAccountWorkbenchPort,
  'openBrandMedia' | 'brandMediaReadAuthority' | 'onSelectionStarted'
>;

export const brandMediaFeature: WorkbenchFeature<BrandMediaPorts> = {
  id: 'brand-media',
  activeViews: ['conversation', 'employee-detail', 'plugin'],
  mount({ native, ports, selection }) {
    const open = ports.openBrandMedia;
    const registration = bindEmployeeBrandMedia(native, {
      readAuthority: ports.brandMediaReadAuthority,
      ...(open && {
        async bootstrap(owner, calendar, signal) {
          const current = selection.getSnapshot();
          if (!current || current.signal !== owner.signal)
            throw new DOMException('Session unavailable', 'AbortError');
          ports.onSelectionStarted?.(signal);
          const seed = await open(current.root.target, {
            calendar,
            signal,
            focused: true,
          });
          signal.throwIfAborted();
          if (
            selection.getSnapshot() !== current ||
            seed.root !== current.root.target
          )
            throw new DOMException('Session unavailable', 'AbortError');
          return seed;
        },
      }),
    });
    return () => {
      void registration.dispose();
    };
  },
};
