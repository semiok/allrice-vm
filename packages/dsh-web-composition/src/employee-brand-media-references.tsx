import { StatusNotice, Badge } from '@allrice/ui/workbench';
import { useEffect, useState } from 'react';
import {
  Checkbox,
  Input,
  Tag,
  TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  referenceSearchPolicy,
  type BrandMediaArticle,
  type ReferenceRevision,
} from '@allrice/contracts';
import type { BrandMediaClient } from './employee-brand-media-files';
import { BrandMediaButton as Button } from './employee-brand-media-controls';
import css from './employee-brand-media.module.css';

type Page = Awaited<ReturnType<BrandMediaClient['enterpriseMaterials']>>;

export function BrandMediaEnterprisePicker({
  client,
  disabled,
  selected,
  onChange,
  showSelected = true,
}: {
  client: BrandMediaClient;
  showSelected?: boolean;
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
      file.publication &&
      file.readCapabilities?.text &&
      !file.companyTemplate,
  );
  const loadingMore =
    !!request.cursor && request.cursor === page?.nextCursor && !error;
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
        <StatusNotice tone="danger">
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
        </StatusNotice>
      ) : !page ? (
        <StatusNotice>
          <TextShimmer active>正在读取企业资料…</TextShimmer>
        </StatusNotice>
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
        {rows?.length === 0 && (
          <StatusNotice>暂无可用于写作的资料。</StatusNotice>
        )}
      </div>
      {page?.nextCursor && (
        <Button
          size="sm"
          disabled={disabled || loadingMore || error}
          onClick={() => {
            setError(false);
            setRequest({ cursor: page.nextCursor! });
          }}
        >
          {loadingMore ? '正在读取更多资料…' : '加载更多资料'}
        </Button>
      )}
      {showSelected && (
        <BrandMediaSelectedReferences
          selected={selected}
          disabled={disabled}
          onChange={onChange}
        />
      )}
    </div>
  );
}

export function BrandMediaSelectedReferences({
  selected,
  disabled,
  onChange,
}: {
  selected: ReferenceRevision[];
  disabled: boolean;
  onChange(files: ReferenceRevision[]): void;
}) {
  if (!selected.length) return null;
  return (
    <div className={css['dialog-tabs']} aria-label="已选参考资料">
      {selected.map((file) => (
        <span className={css['reference-chip']} key={file.revisionId}>
          <Badge>
            {file.fileName} · v{file.revision}
          </Badge>
          <Button
            size="sm"
            disabled={disabled}
            aria-label={`移除 ${file.fileName}`}
            onClick={() =>
              onChange(
                selected.filter(
                  ({ revisionId }) => revisionId !== file.revisionId,
                ),
              )
            }
          >
            移除
          </Button>
        </span>
      ))}
    </div>
  );
}

export function BrandMediaSavedReference({
  client,
  reference,
  disabled,
  remove,
}: {
  client: BrandMediaClient;
  reference: BrandMediaArticle['references'][number];
  disabled: boolean;
  remove(): void;
}) {
  const [name, setName] = useState<string>();
  useEffect(() => {
    let current = true;
    void client.referenceName(reference).then(
      (name) => {
        if (current) setName(name);
      },
      () => {
        if (current) setName('原参考资料不可用');
      },
    );
    return () => {
      current = false;
    };
  }, [client, reference]);
  return (
    <span className={css['reference-chip']}>
      <Badge>{name ?? '正在读取资料名称…'}</Badge>
      <Button
        size="sm"
        disabled={disabled}
        aria-label={`移除 ${name ?? '原参考资料'}`}
        onClick={remove}
      >
        移除
      </Button>
    </span>
  );
}
