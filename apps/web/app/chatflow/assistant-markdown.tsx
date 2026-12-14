import { memo, useCallback, useMemo, createContext, useContext } from 'react';
import {
  MarkdownDelegateProvider,
  MarkdownText,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { WorkbenchArtifact } from '@allrice/contracts';
import { markdownDeliveryText } from '../../lib/chatflow/markdown-delivery';
import { artifactForDownloadLink } from '../../lib/chatflow/artifact-download-link';
import { displaySearchCitations } from '../../lib/chatflow/document-reader-model';

export const ArtifactLinkResolver = createContext<
  ((href: string) => Promise<boolean>) | undefined
>(undefined);

const labels: MarkdownLabels = {
  code: {
    copyLabel: '复制',
    copiedLabel: '已复制',
    toolbarLabels: {
      codeLabel: '代码',
      wrapLabel: '自动换行',
      unwrapLabel: '取消换行',
    },
  },
  footnotes: '注释',
};
const noArtifacts: readonly WorkbenchArtifact[] = [];
const noFiles: readonly { id: string; fileName: string }[] = [];

export const AssistantMarkdown = memo(function AssistantMarkdown({
  text,
  streaming = false,
  allowRemoteImages = true,
  artifacts = noArtifacts,
  accessibleFiles = noFiles,
  onOpenArtifact,
}: {
  text: string;
  streaming?: boolean;
  allowRemoteImages?: boolean;
  artifacts?: readonly WorkbenchArtifact[];
  accessibleFiles?: readonly { id: string; fileName: string }[];
  onOpenArtifact?: (id: string) => void;
}) {
  const resolveLink = useContext(ArtifactLinkResolver);
  const origin = typeof location === 'undefined' ? undefined : location.origin;
  const rendered = useMemo(() => {
    const display = displaySearchCitations(text, streaming);
    return streaming && allowRemoteImages
      ? display
      : markdownDeliveryText(
          display,
          artifacts,
          allowRemoteImages,
          origin,
          accessibleFiles,
        );
  }, [text, artifacts, accessibleFiles, allowRemoteImages, streaming, origin]);
  const openLink = useCallback(
    (href: string) => {
      const artifact = artifactForDownloadLink(href, artifacts);
      if (artifact && onOpenArtifact) onOpenArtifact(artifact.id);
      else if (resolveLink && /\/api\/v1\/files\/[a-f0-9-]{36}/.test(href))
        void resolveLink(href)
          .then((opened) => {
            if (!opened) window.open(href, '_blank', 'noopener,noreferrer');
          })
          .catch(() => {});
      else window.open(href, '_blank', 'noopener,noreferrer');
    },
    [artifacts, onOpenArtifact, resolveLink],
  );
  return (
    <MarkdownDelegateProvider
      openExternalLink={onOpenArtifact ? openLink : undefined}
    >
      <MarkdownText text={rendered} streaming={streaming} labels={labels} />
    </MarkdownDelegateProvider>
  );
});
