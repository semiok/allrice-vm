import { AllriceMark } from './allrice-mark';
import styles from './allrice-brand.module.css';

export function AllriceBrand({ stacked = false }: { stacked?: boolean }) {
  return (
    <span
      className={stacked ? `${styles.brand} ${styles.stacked}` : styles.brand}
      role="img"
      aria-label="Allrice Workspace"
    >
      <AllriceMark size={28} />
      <span className={styles.wordmark} aria-hidden="true">
        allr
        <span className={styles.i}>
          ı
          <svg viewBox="0 0 16 24" focusable="false" aria-hidden="true">
            <path d="M15 1C5 3 0 12 1 23C11 21 16 12 15 1Z" />
          </svg>
        </span>
        ce
      </span>
      {stacked ? (
        <svg
          className={styles.descriptor}
          width="66"
          height="10"
          viewBox="0 0 66 10"
          aria-hidden="true"
          focusable="false"
        >
          <text
            x="1"
            y="8"
            fill="currentColor"
            fontFamily="Arial, Helvetica, sans-serif"
            fontSize="8.5"
            fontWeight="600"
            letterSpacing="0.065em"
          >
            WORKSPACE
          </text>
        </svg>
      ) : (
        <span className={styles.badge} aria-hidden="true">
          WORKSPACE
        </span>
      )}
    </span>
  );
}
