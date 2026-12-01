import css from './workbench-list-loading.module.css';

export function WorkbenchListLoading({ label }: { label: string }) {
  return (
    <div className={css.loading} role="status" aria-label={label}>
      <div />
      <div />
      <div />
    </div>
  );
}
