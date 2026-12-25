import {
  mcpServiceCategoryLabels,
  type McpServiceAppKey,
  type McpServiceDirectoryResponse,
} from '@allrice/contracts/mcp-services';
import { EmployeeVocationalCatalogCard } from '../employee-vocational-catalog-card';
import {
  VocationalCatalogGroups,
  VocationalCategorySidebar,
  groupVocationalEntries,
  vocationalDirectoryFacets,
} from '../employee-vocational-category-sidebar';
import css from '../employee-vocational-catalog.module.css';
import {
  McpServiceIcon,
  mcpServiceCardMeta,
  type McpService,
} from './presentation';

const categoryLabel = (service: McpService) =>
  mcpServiceCategoryLabels[service.category];

export function EmployeeVocationalMcpPanel({
  directory,
  filter,
  onFilter,
  pending,
  canManage = true,
  onConnect,
  onDetails,
}: {
  directory: McpServiceDirectoryResponse;
  filter: string;
  onFilter(value: string): void;
  pending?: McpServiceAppKey;
  canManage?: boolean;
  onConnect(service: McpService): void;
  onDetails(service: McpService, launcher: HTMLElement): void;
}) {
  const services = Object.keys(mcpServiceCategoryLabels).flatMap((category) =>
    directory.services.filter((service) => service.category === category),
  );
  const facets = vocationalDirectoryFacets(
    services,
    '全部',
    (service) => service.status === 'active',
    categoryLabel,
  );

  function renderCard(service: McpService) {
    const connected = service.status === 'active';
    const needsDetails =
      connected || service.status === 'expired' || service.remoteCleanupPending;
    return (
      <EmployeeVocationalCatalogCard
        key={service.appKey}
        title={service.name}
        description={service.description}
        icon={<McpServiceIcon appKey={service.appKey} />}
        meta={mcpServiceCardMeta(service)}
        state={connected ? 'installed' : 'available'}
        actionLabel={
          connected
            ? '已连接'
            : service.appKey === 'feishu' && service.status === 'expired'
              ? '重新授权'
              : '连接'
        }
        busy={!needsDetails && pending === service.appKey}
        disabled={!needsDetails && (!canManage || pending !== undefined)}
        onManage={(launcher) => {
          if (needsDetails) onDetails(service, launcher);
          else onConnect(service);
        }}
        onDetails={(launcher) => onDetails(service, launcher)}
      />
    );
  }

  return (
    <VocationalCategorySidebar
      label="MCP 服务筛选"
      categories={facets.map(({ entries, ...facet }) => ({
        ...facet,
        label: facet.id === 'installed' ? '已连接' : facet.label,
        count: entries.length,
      }))}
      active={filter}
      fallback="all"
      onSelect={onFilter}
    >
      {(activeFilter) => {
        const entries = facets.find(({ id }) => id === activeFilter)?.entries;
        return entries?.length ? (
          <VocationalCatalogGroups
            groups={groupVocationalEntries(entries, categoryLabel)}
            render={renderCard}
          />
        ) : (
          <p className={css.empty}>
            {activeFilter === 'installed'
              ? '暂无已连接的服务。'
              : '暂无可用服务。'}
          </p>
        );
      }}
    </VocationalCategorySidebar>
  );
}
