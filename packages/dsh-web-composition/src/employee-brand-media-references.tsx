import { useEffect, useState } from 'react';
import {
  Button,
  Checkbox,
  Input,
  Tag,
  TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  referenceSearchPolicy,
  type ReferenceRevision,
} from '@allrice/contracts';
import type { BrandMediaClient } from './employee-brand-media-files';
import css from './employee-brand-media.module.css';

type Page = Awaited<ReturnType<BrandMediaClient['enterpriseMaterials']>>;

export function BrandMediaEnterprisePicker({
  client,
  disabled,
  selected,
  onChange,
}: {
  client: BrandMediaClient;
  disabled: boolean;
  selected: ReferenceRevision[];
  onChange: (files: ReferenceRevision[]) => void;
}) {
  const [query, setQuery] = useState('');
  const [request, setRequest] = useState<{
    cursor?: NonNullable<Page['nextCursor']>;
  }>({});
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const active = new AbortController();
    const timer = setTimeout(
      () => {
        void client
          .enterpriseMaterials({ query, ...request }, active.signal)
          .then(
            (next) => {
              if (active.signal.aborted) return;
              setPage((previous) =>
                request.cursor && previous
                  ? {
                      ...next,
                      references: [...previous.references, ...next.references],
                    }
                  : next,
              );
            },
            () => {
              if (!active.signal.aborted) setError(true);
            },
          );
      },
      query ? 250 : 0,
    );
    return () => {
      active.abort();
      clearTimeout(timer);
    };
  }, [client, query, request]);
  const rows = page?.references.filter(
    (file) =>
      file.status === 'active' &&
      file.readCapabilities?.text &&
      !file.companyTemplate,
  );
  return (
    <div className={css['reference-picker']}>
      <Input
        aria-label="搜索企业资料"
        placeholder="搜索企业资料"
        value={query}
        disabled={disabled}
        maxLength={referenceSearchPolicy.maximumQueryCharacters}
        onChange={(event) => {
          setPage(undefined);
          setError(false);
          setRequest({});
          setQuery(event.target.value);
        }}
      />
      {error ? (
        <p role="alert">
          企业资料读取失败。
          <Button
            size="sm"
            onClick={() => {
              setError(false);
              setRequest({ ...request });
            }}
          >
            重试
          </Button>
        </p>
      ) : !page ? (
        <p role="status">
          <TextShimmer active>正在读取企业资料…</TextShimmer>
        </p>
      ) : null}
      <div className={css['reference-options']}>
        {rows?.map((file) => (
          <div className={css['reference-choice']} key={file.revisionId}>
            <Checkbox
              label={file.fileName}
              checked={selected.some(
                ({ revisionId }) => revisionId === file.revisionId,
              )}
              disabled={disabled}
              onChange={(checked) =>
                onChange([
                  ...selected.filter(
                    ({ sourceId }) => sourceId !== file.sourceId,
                  ),
                  ...(checked ? [file] : []),
                ])
              }
            />
            <Tag tone="neutral">
              v{file.revision} ·{' '}
              {file.publication?.audience.scope === 'company'
                ? '全公司'
                : file.publication?.audience.scope === 'departments'
                  ? '部门'
                  : '个人'}
            </Tag>
          </div>
        ))}
        {rows?.length === 0 && <p>暂无可用于写作的资料。</p>}
      </div>
      {page?.nextCursor && (
        <Button
          size="sm"
          disabled={disabled || request.cursor === page.nextCursor}
          onClick={() => {
            setError(false);
            setRequest({ cursor: page.nextCursor! });
          }}
        >
          加载更多资料
        </Button>
      )}
      {selected.length > 0 && (
        <div className={css['dialog-tabs']} aria-label="已选参考资料">
          {selected.map((file) => (
            <Tag tone="info" key={file.revisionId}>
              {file.fileName}
            </Tag>
          ))}
        </div>
      )}
    </div>
  );
}
