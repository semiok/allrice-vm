'use client';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import {
  documentPreviewLimits,
  type SpreadsheetFormat,
} from '../../lib/chatflow/document-preview-policy';
import {
  loadNativeDocumentModule,
  previewBytes,
  previewLocale,
} from './native-document-module';
import { zh } from './dsh-upstream/document/excel/locales';
import { DocumentPreviewLoading } from './document-preview-controls';
import styles from './document-reader.module.css';
import detail from './workbench-files-panel.module.css';
import { handleNativeExcelWheelCapture } from './native-excel-scroll';
const t = previewLocale(zh);
type Props = {
  loading: ReactNode;
  content: { kind: 'bytes'; data: Uint8Array<ArrayBuffer> };
  format: SpreadsheetFormat;
  limits: typeof documentPreviewLimits.excel;
  t: typeof t;
};
type ExcelModule = { ExcelBody: ComponentType<Props> };
export function NativeExcelPreview({
  base64,
  format,
}: {
  base64: string;
  format: SpreadsheetFormat;
}) {
  const data = useMemo(() => previewBytes(base64), [base64]);
  const [module, setModule] = useState<ExcelModule>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError('');
    void loadNativeDocumentModule<ExcelModule>('excel').then(
      (value) => {
        if (active) setModule(value);
      },
      () => {
        if (active) setError('表格预览组件加载失败');
      },
    );
    return () => {
      active = false;
    };
  }, [attempt]);
  if (error)
    return (
      <div className={detail.previewError} role="alert">
        <span>{error}</span>
        <Button
          size="sm"
          variant="outline"
          type="button"
          onClick={() => setAttempt((v) => v + 1)}
        >
          重新加载
        </Button>
      </div>
    );
  if (!module) return <DocumentPreviewLoading label={zh.loading} />;
  return (
    <div
      className={styles.nativeContent}
      onWheelCapture={handleNativeExcelWheelCapture}
    >
      <module.ExcelBody
        loading={<DocumentPreviewLoading label={zh.loading} />}
        content={{ kind: 'bytes', data }}
        format={format}
        limits={documentPreviewLimits.excel}
        t={t}
      />
    </div>
  );
}
