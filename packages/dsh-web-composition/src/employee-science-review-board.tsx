import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { Context } from '@deepseek-ai/cordis';
import {
  Button,
  Checkbox,
  IconCheckCircleFillRegular,
  IconChecklistOutlineRegular,
  IconCloseCircleFillRegular,
  IconCloseOutlineRegular,
  IconCodeOutlineRegular,
  IconEditOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSendOutlineRegular,
  IconWarningTriangleOutlineRegular,
  Input,
  SegmentedControl,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  PropsRuntime,
  SessionIdOf,
} from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import {
  Badge,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusNotice,
} from '@allrice/ui/workbench';
import {
  MATERIALS_SCIENCE_PACK_ID,
  ScienceAnnotationAnchorSchema,
  type ScienceAnnotationAnchor,
  type ScienceCitationVerdict,
  type ScienceManifestType,
} from '@allrice/contracts';
import '@allrice/ui/tokens.css';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import { VocationalSkillRequestError } from './employee-vocational-skills-http';
import { exampleInsertion } from './employee-plugin-example-insertion';
import {
  findEnabledSciencePack,
  invalidateIndustryPackCache,
  peekCachedIndustryPacks,
  readScopedIndustryPacks,
  sciencePackScopeKey,
  subscribeIndustryPackChanges,
  switchIndustryPackScope,
  type SciencePackClientScope,
} from './employee-science-pack-http';
import {
  ScienceReviewBoardClientError,
  formatScienceBundleResourceAddress,
  parseScienceBundleResourceAddress,
  scienceReviewBoardScopeKey,
  sharedScienceReviewBoardCache,
  type RevisionDraftClientResponse,
  type ScienceAnnotationClient,
  type ScienceBundleListClientResponse,
  type ScienceBundleListItemClient,
  type ScienceBundleSeriesClientResponse,
  type ScienceBundleVersionClient,
  type ScienceDraftReceiptClient,
  type ScienceDraftCursor,
  type ScienceReviewBoardCache,
  type ScienceReviewBoardScope,
} from './employee-science-review-board-client';
import css from './employee-science-review-board.module.css';

export const SCIENCE_REVIEW_BOARD_TAB = 'allrice-science-review-board';
export {
  formatScienceBundleResourceAddress,
  parseScienceBundleResourceAddress,
};

type CompareMode = 'single' | 'side_by_side' | 'overlay';
type DrawTool = 'browse' | 'rect' | 'ellipse';
type InputDockActions = PropsRuntime<'conversation.input.dock'>['inputActions'];
type AxisRangeUnit = '2theta_deg' | 'eV' | 'cm-1' | 'Hz' | 'eV_per_atom';
type PeakUnit = '2theta_deg' | 'eV' | 'cm-1';

const AXIS_RANGE_UNITS: readonly AxisRangeUnit[] = [
  '2theta_deg',
  'eV',
  'cm-1',
  'Hz',
  'eV_per_atom',
];
const PEAK_UNITS: readonly PeakUnit[] = ['2theta_deg', 'eV', 'cm-1'];

const SVG_W = 560;
const SVG_H = 280;
const PAD_L = 56;
const PAD_R = 20;
const PAD_T = 20;
const PAD_B = 42;
const PLOT_W = SVG_W - PAD_L - PAD_R;
const PLOT_H = SVG_H - PAD_T - PAD_B;

const CHAR_SVG_H = 336;
const CHAR_TOP_T = 18;
const CHAR_TOP_H = 180;
const CHAR_RES_T = 222;
const CHAR_RES_H = 74;

const SERIES_STROKE_CLASSES = [
  css.curvePrimary,
  css.curveSecondary,
  css.curveTertiary,
  css.curveAccent,
] as const;

export function clampNormalized(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(1, Math.max(0, value));
  return Math.round(clamped * 10_000) / 10_000;
}

export function isSafeDoiHref(doi: string): string | null {
  const trimmed = doi.trim();
  if (!/^10\.\d{4,9}\/[^\s<>"']+$/i.test(trimmed)) return null;
  return `https://doi.org/${encodeURI(trimmed)}`;
}

export function isSafeSameOriginRasterUrl(url: string | undefined): boolean {
  if (!url) return false;
  return url.startsWith('/') && !url.startsWith('//') && !url.includes('\\');
}

export function buildScienceRasterUrl(
  scope: Pick<ScienceReviewBoardScope, 'employeeInstanceId' | 'workspaceId'>,
  rasterObjectId: string | undefined,
): string | undefined {
  if (!rasterObjectId) return undefined;
  return `/api/v1/d-entry/panels/${encodeURIComponent(scope.employeeInstanceId)}/deliverables/${encodeURIComponent(rasterObjectId)}/download?workspaceId=${encodeURIComponent(scope.workspaceId)}`;
}

function hasInteractiveCurves(version: ScienceBundleVersionClient) {
  const { characterization, computation, figure } = version.preview;
  if (version.manifestType === 'research-characterization-bundle') {
    return Boolean(
      characterization &&
      (characterization.raw.length ||
        characterization.baseline.length ||
        characterization.fit.length ||
        characterization.residual.length),
    );
  }
  return (figure?.curves ?? computation?.series ?? []).some(
    ({ points }) => points.length > 0,
  );
}

function isRasterOnly(version: ScienceBundleVersionClient) {
  return (
    Boolean(version.preview.rasterObjectId) && !hasInteractiveCurves(version)
  );
}

export function canOverlayCompare(
  base: ScienceBundleVersionClient | undefined,
  target: ScienceBundleVersionClient | undefined,
): { allowed: boolean; reason?: string } {
  if (!base || !target) {
    return { allowed: false, reason: '至少需要两个版本才能进行叠图对比' };
  }
  if (base.versionId === target.versionId) {
    return { allowed: false, reason: '请选择两个不同版本进行叠图对比' };
  }
  if (isRasterOnly(base) || isRasterOnly(target)) {
    return { allowed: false, reason: '静态图仅支持并排对比' };
  }
  if (base.manifestType !== target.manifestType) {
    return { allowed: false, reason: '版本产物类型不一致，无法叠图对比' };
  }
  if (base.preview.panelId !== target.preview.panelId) {
    return { allowed: false, reason: '面板标识不一致，仅支持并排对比' };
  }
  if (
    base.preview.characterization &&
    target.preview.characterization &&
    base.preview.characterization.xUnit !==
      target.preview.characterization.xUnit
  ) {
    return { allowed: false, reason: '谱图横轴单位不一致，仅支持并排对比' };
  }
  const a = base.preview.axes;
  const b = target.preview.axes;
  if (!a || !b) {
    return { allowed: false, reason: '缺少可对齐的物理坐标系，仅支持并排对比' };
  }
  const close = (x: number, y: number) => Math.abs(x - y) <= 1e-9;
  if (
    a.xLabel !== b.xLabel ||
    a.yLabel !== b.yLabel ||
    (a.xUnit ?? '') !== (b.xUnit ?? '') ||
    (a.yUnit ?? '') !== (b.yUnit ?? '') ||
    !close(a.xMin, b.xMin) ||
    !close(a.xMax, b.xMax) ||
    !close(a.yMin, b.yMin) ||
    !close(a.yMax, b.yMax)
  ) {
    return {
      allowed: false,
      reason: '坐标系单位或范围不一致，已锁定叠图（请使用并排对比）',
    };
  }
  return { allowed: true };
}

export function computePhysicalAxisLabel(
  anchor: ScienceAnnotationAnchor,
  version: ScienceBundleVersionClient,
): string | undefined {
  const axes = version.preview.axes;
  if (anchor.kind === 'axis_range') {
    return `${anchor.xWindow[0].toFixed(2)}–${anchor.xWindow[1].toFixed(2)} ${anchor.unit}`;
  }
  if (anchor.kind === 'peak') {
    const idPart = anchor.peakId ? ` (${anchor.peakId})` : '';
    return `Peak${idPart} @ ${anchor.position.toFixed(2)} ${anchor.unit}`;
  }
  if (!axes || isRasterOnly(version)) return undefined;
  const xSpan = axes.xMax - axes.xMin;
  const ySpan = axes.yMax - axes.yMin;
  if (anchor.kind === 'rect') {
    const x0 = axes.xMin + anchor.x0 * xSpan;
    const x1 = axes.xMin + anchor.x1 * xSpan;
    const yHi = axes.yMax - anchor.y0 * ySpan;
    const yLo = axes.yMax - anchor.y1 * ySpan;
    const xUnit = axes.xUnit ? ` ${axes.xUnit}` : '';
    const yUnit = axes.yUnit ? ` ${axes.yUnit}` : '';
    return `${axes.xLabel}: ${x0.toFixed(2)}–${x1.toFixed(2)}${xUnit} · ${axes.yLabel}: ${yLo.toFixed(2)}–${yHi.toFixed(2)}${yUnit}`;
  }
  const cx = axes.xMin + anchor.cx * xSpan;
  const cy = axes.yMax - anchor.cy * ySpan;
  const xUnit = axes.xUnit ? ` ${axes.xUnit}` : '';
  const yUnit = axes.yUnit ? ` ${axes.yUnit}` : '';
  return `${axes.xLabel} ≈ ${cx.toFixed(2)}${xUnit}, ${axes.yLabel} ≈ ${cy.toFixed(2)}${yUnit}`;
}

export interface ScienceDraftInsertionAdapter {
  inputActions?: Pick<InputDockActions, 'captureInsertion' | 'insertText'>;
  focusInput?: () => void;
  requestDraftInit?: (prompt: string) => boolean;
}

/**
 * Option A draft insertion (zero auto-send):
 * Inserts the server-signed revision draft into the native composer and focuses it,
 * strictly NEVER calling `submit()`.
 */
export function insertScienceRevisionDraftText(
  adapter: ScienceDraftInsertionAdapter,
  draftText: string,
): {
  inserted: boolean;
  method: 'input_actions' | 'draft_init' | 'unavailable';
} {
  const trimmed = draftText.trim();
  if (!trimmed) return { inserted: false, method: 'unavailable' };

  if (adapter.inputActions) {
    const span = adapter.inputActions.captureInsertion();
    const { text, span: nextSpan } = exampleInsertion(span, trimmed);
    const ok = adapter.inputActions.insertText(text, nextSpan);
    if (ok) {
      adapter.focusInput?.();
      return { inserted: true, method: 'input_actions' };
    }
  }

  if (adapter.requestDraftInit) {
    const ok = adapter.requestDraftInit(trimmed);
    if (ok) {
      adapter.focusInput?.();
      return { inserted: true, method: 'draft_init' };
    }
  }

  return { inserted: false, method: 'unavailable' };
}

function manifestLabel(type: ScienceManifestType): string {
  switch (type) {
    case 'research-figure-bundle':
      return '论文图表';
    case 'research-computation-bundle':
      return '计算仿真';
    case 'research-characterization-bundle':
      return '表征拟合';
    case 'research-report-delivery':
      return '科研报告';
  }
}

function anchorSummary(anchor: ScienceAnnotationAnchor): string {
  switch (anchor.kind) {
    case 'rect':
      return `矩形 [${anchor.x0.toFixed(2)}, ${anchor.y0.toFixed(2)} → ${anchor.x1.toFixed(2)}, ${anchor.y1.toFixed(2)}]`;
    case 'ellipse':
      return `椭圆 (${anchor.cx.toFixed(2)}, ${anchor.cy.toFixed(2)}, r=${anchor.rx.toFixed(2)}×${anchor.ry.toFixed(2)})`;
    case 'axis_range':
      return `区间 [${anchor.xWindow[0].toFixed(2)}, ${anchor.xWindow[1].toFixed(2)}] ${anchor.unit}`;
    case 'peak':
      return `峰位 ${anchor.peakId ?? anchor.spectrumId} (${anchor.position.toFixed(2)} ${anchor.unit})`;
  }
}

function shortDigest(value: string | undefined): string {
  if (!value) return '—';
  return value.length > 22 ? `${value.slice(0, 18)}…` : value;
}

function l1ButtonLabel(
  verdict: ScienceCitationVerdict | null,
  counts: {
    total: number;
    verified: number;
    warn: number;
    blocked: number;
  } | null,
): string {
  if (verdict === 'not_applicable') return 'L1 · 0 条引用';
  if (!counts) return '无 L1 引用回执';
  if (verdict === 'pass') return `L1 已通过 ${counts.verified}/${counts.total}`;
  if (verdict === 'warn') return `L1 需复核 · ${counts.warn} 待核验`;
  if (verdict === 'blocked') return `L1 已阻断 · ${counts.blocked} 异常`;
  return '无 L1 引用回执';
}

function citationItemTone(
  verdict:
    'verified' | 'warn_unverified' | 'blocked_retracted' | 'blocked_fabricated',
): 'pass' | 'warn' | 'blocked' {
  if (verdict === 'verified') return 'pass';
  if (verdict === 'warn_unverified') return 'warn';
  return 'blocked';
}

function citationItemLabel(
  verdict:
    'verified' | 'warn_unverified' | 'blocked_retracted' | 'blocked_fabricated',
): string {
  switch (verdict) {
    case 'verified':
      return '已核验';
    case 'warn_unverified':
      return '待人工核验';
    case 'blocked_retracted':
      return '已撤稿（阻断）';
    case 'blocked_fabricated':
      return '疑似捏造（阻断）';
  }
}

function defaultAxisRangeUnit(
  version: ScienceBundleVersionClient,
): AxisRangeUnit {
  const candidate =
    version.preview.characterization?.xUnit ?? version.preview.axes?.xUnit;
  if (
    candidate &&
    (AXIS_RANGE_UNITS as readonly string[]).includes(candidate)
  ) {
    return candidate as AxisRangeUnit;
  }
  return 'eV_per_atom';
}

function defaultPeakUnit(version: ScienceBundleVersionClient): PeakUnit {
  const candidate =
    version.preview.characterization?.xUnit ?? version.preview.axes?.xUnit;
  if (candidate && (PEAK_UNITS as readonly string[]).includes(candidate)) {
    return candidate as PeakUnit;
  }
  return '2theta_deg';
}

function LegendLineSwatch({ className }: { className: string | undefined }) {
  return (
    <svg
      width={14}
      height={4}
      viewBox="0 0 14 4"
      aria-hidden="true"
      className={css.legendSvg}
    >
      <line x1={0} y1={2} x2={14} y2={2} className={className} />
    </svg>
  );
}

function computePlotBounds(
  seriesList: ReadonlyArray<{
    points: ReadonlyArray<{ x: number; y: number; err?: number }>;
  }>,
  axes?: { xMin: number; xMax: number; yMin: number; yMax: number },
  extraY?: number,
) {
  if (axes && axes.xMax > axes.xMin && axes.yMax > axes.yMin) {
    return {
      xMin: axes.xMin,
      xMax: axes.xMax,
      yMin: axes.yMin,
      yMax: axes.yMax,
    };
  }
  let xMin = Number.POSITIVE_INFINITY;
  let xMax = Number.NEGATIVE_INFINITY;
  let yMin = Number.POSITIVE_INFINITY;
  let yMax = Number.NEGATIVE_INFINITY;
  for (const s of seriesList) {
    for (const p of s.points) {
      if (p.x < xMin) xMin = p.x;
      if (p.x > xMax) xMax = p.x;
      const err = p.err ?? 0;
      if (p.y - err < yMin) yMin = p.y - err;
      if (p.y + err > yMax) yMax = p.y + err;
    }
  }
  if (typeof extraY === 'number' && Number.isFinite(extraY)) {
    if (extraY < yMin) yMin = extraY;
    if (extraY > yMax) yMax = extraY;
  }
  if (!Number.isFinite(xMin) || !Number.isFinite(xMax)) {
    xMin = 0;
    xMax = 1;
  }
  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
    yMin = 0;
    yMax = 1;
  }
  if (xMax <= xMin) xMax = xMin + 1;
  if (yMax <= yMin) {
    yMin -= 0.5;
    yMax += 0.5;
  }
  return { xMin, xMax, yMin, yMax };
}

function polylinePoints(
  points: ReadonlyArray<{ x: number; y: number }>,
  xToSvg: (x: number) => number,
  yToSvg: (y: number) => number,
): string {
  return points
    .map((pt) => `${xToSvg(pt.x).toFixed(1)},${yToSvg(pt.y).toFixed(1)}`)
    .join(' ');
}

function renderAnnotationOverlays(input: {
  annotations: readonly ScienceAnnotationClient[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  bounds: { xMin: number; xMax: number; yMin: number; yMax: number };
  plotTop: number;
  plotHeight: number;
  plotLeft?: number;
  plotWidth?: number;
}) {
  const {
    annotations,
    selectedId,
    onSelect,
    bounds,
    plotTop,
    plotHeight,
    plotLeft = PAD_L,
    plotWidth = PLOT_W,
  } = input;
  const xSpan = Math.max(1e-9, bounds.xMax - bounds.xMin);

  return annotations.map((ann, idx) => {
    const selected = ann.id === selectedId;
    const addressed = ann.state === 'addressed';
    const num = idx + 1;
    const a = ann.anchor;

    if (a.kind === 'rect') {
      const rx = plotLeft + a.x0 * plotWidth;
      const ry = plotTop + a.y0 * plotHeight;
      const rw = Math.max(8, (a.x1 - a.x0) * plotWidth);
      const rh = Math.max(8, (a.y1 - a.y0) * plotHeight);
      return (
        <g
          key={ann.id}
          className={css.annotPinGroup}
          onClick={(event) => {
            event.stopPropagation();
            onSelect(ann.id);
          }}
        >
          <rect
            x={rx}
            y={ry}
            width={rw}
            height={rh}
            rx={3}
            className={css.annotShape}
            data-selected={selected ? 'true' : 'false'}
            data-addressed={addressed ? 'true' : 'false'}
          />
          <circle
            cx={rx + 10}
            cy={ry + 10}
            r={9}
            className={css.annotPinBg}
            data-selected={selected ? 'true' : 'false'}
            data-addressed={addressed ? 'true' : 'false'}
          />
          <text
            x={rx + 10}
            y={ry + 13}
            textAnchor="middle"
            className={css.annotPinText}
          >
            {num}
          </text>
        </g>
      );
    }

    if (a.kind === 'ellipse') {
      const cx = plotLeft + a.cx * plotWidth;
      const cy = plotTop + a.cy * plotHeight;
      const rx = Math.max(6, a.rx * plotWidth);
      const ry = Math.max(6, a.ry * plotHeight);
      return (
        <g
          key={ann.id}
          className={css.annotPinGroup}
          onClick={(event) => {
            event.stopPropagation();
            onSelect(ann.id);
          }}
        >
          <ellipse
            cx={cx}
            cy={cy}
            rx={rx}
            ry={ry}
            className={css.annotShape}
            data-selected={selected ? 'true' : 'false'}
            data-addressed={addressed ? 'true' : 'false'}
          />
          <circle
            cx={cx}
            cy={cy - ry}
            r={9}
            className={css.annotPinBg}
            data-selected={selected ? 'true' : 'false'}
            data-addressed={addressed ? 'true' : 'false'}
          />
          <text
            x={cx}
            y={cy - ry + 3}
            textAnchor="middle"
            className={css.annotPinText}
          >
            {num}
          </text>
        </g>
      );
    }

    if (a.kind === 'axis_range') {
      const u0 = clampNormalized((a.xWindow[0] - bounds.xMin) / xSpan);
      const u1 = clampNormalized((a.xWindow[1] - bounds.xMin) / xSpan);
      const rx = plotLeft + Math.min(u0, u1) * plotWidth;
      const rw = Math.max(8, Math.abs(u1 - u0) * plotWidth);
      return (
        <g
          key={ann.id}
          className={css.annotPinGroup}
          onClick={(event) => {
            event.stopPropagation();
            onSelect(ann.id);
          }}
        >
          <rect
            x={rx}
            y={plotTop}
            width={rw}
            height={plotHeight}
            className={css.annotShape}
            data-selected={selected ? 'true' : 'false'}
            data-addressed={addressed ? 'true' : 'false'}
          />
          <circle
            cx={rx + rw / 2}
            cy={plotTop + 12}
            r={9}
            className={css.annotPinBg}
            data-selected={selected ? 'true' : 'false'}
            data-addressed={addressed ? 'true' : 'false'}
          />
          <text
            x={rx + rw / 2}
            y={plotTop + 15}
            textAnchor="middle"
            className={css.annotPinText}
          >
            {num}
          </text>
        </g>
      );
    }

    const px =
      plotLeft +
      clampNormalized((a.position - bounds.xMin) / xSpan) * plotWidth;
    return (
      <g
        key={ann.id}
        className={css.annotPinGroup}
        onClick={(event) => {
          event.stopPropagation();
          onSelect(ann.id);
        }}
      >
        <line
          x1={px}
          y1={plotTop}
          x2={px}
          y2={plotTop + plotHeight}
          className={css.peakMarker}
          data-active="true"
        />
        <circle
          cx={px}
          cy={plotTop + 26}
          r={9}
          className={css.annotPinBg}
          data-selected={selected ? 'true' : 'false'}
          data-addressed={addressed ? 'true' : 'false'}
        />
        <text
          x={px}
          y={plotTop + 29}
          textAnchor="middle"
          className={css.annotPinText}
        >
          {num}
        </text>
      </g>
    );
  });
}

interface DragState {
  startU: number;
  startV: number;
  curU: number;
  curV: number;
}

function renderDragShape(
  drag: DragState | null,
  tool: DrawTool,
  left: number,
  top: number,
  width: number,
  height: number,
) {
  if (!drag) return null;
  const x = left + Math.min(drag.startU, drag.curU) * width;
  const y = top + Math.min(drag.startV, drag.curV) * height;
  const w = Math.abs(drag.curU - drag.startU) * width;
  const h = Math.abs(drag.curV - drag.startV) * height;
  return tool === 'ellipse' ? (
    <ellipse
      cx={x + w / 2}
      cy={y + h / 2}
      rx={w / 2}
      ry={h / 2}
      className={css.annotDraftShape}
    />
  ) : (
    <rect
      x={x}
      y={y}
      width={w}
      height={h}
      rx={3}
      className={css.annotDraftShape}
    />
  );
}

function usePlotDrag(input: {
  enabled: boolean;
  drawTool: DrawTool;
  panelId: string;
  axisBounds?: { xMin: number; xMax: number; yMin: number; yMax: number };
  svgHeight: number;
  plotTop: number;
  plotHeight: number;
  plotLeft?: number;
  plotWidth?: number;
  onFinishAnchor: (anchor: ScienceAnnotationAnchor) => void;
}) {
  const {
    enabled,
    drawTool,
    panelId,
    axisBounds,
    svgHeight,
    plotTop,
    plotHeight,
    plotLeft = PAD_L,
    plotWidth = PLOT_W,
    onFinishAnchor,
  } = input;
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);

  const clientToNormalized = useCallback(
    (clientX: number, clientY: number) => {
      const svg = svgRef.current;
      if (!svg) return { u: 0, v: 0 };
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return { u: 0, v: 0 };
      const sx = ((clientX - rect.left) / rect.width) * SVG_W;
      const sy = ((clientY - rect.top) / rect.height) * svgHeight;
      return {
        u: clampNormalized((sx - plotLeft) / plotWidth),
        v: clampNormalized((sy - plotTop) / plotHeight),
      };
    },
    [svgHeight, plotTop, plotHeight, plotLeft, plotWidth],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      if (!enabled || drawTool === 'browse' || event.button !== 0) return;
      const { u, v } = clientToNormalized(event.clientX, event.clientY);
      event.currentTarget.setPointerCapture?.(event.pointerId);
      setDrag({ startU: u, startV: v, curU: u, curV: v });
    },
    [enabled, drawTool, clientToNormalized],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      if (!drag) return;
      const { u, v } = clientToNormalized(event.clientX, event.clientY);
      setDrag((prev) => (prev ? { ...prev, curU: u, curV: v } : null));
    },
    [drag, clientToNormalized],
  );

  const finishDrag = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
      if (!drag) return;
      const { u, v } = clientToNormalized(event.clientX, event.clientY);
      setDrag(null);
      const x0 = clampNormalized(Math.min(drag.startU, u));
      const y0 = clampNormalized(Math.min(drag.startV, v));
      const rawX1 = clampNormalized(Math.max(drag.startU, u));
      const rawY1 = clampNormalized(Math.max(drag.startV, v));
      if (rawX1 - x0 < 0.02 && rawY1 - y0 < 0.02) return;
      const x1 = clampNormalized(Math.min(1, Math.max(x0 + 0.03, rawX1)));
      const y1 = clampNormalized(Math.min(1, Math.max(y0 + 0.03, rawY1)));
      if (drawTool === 'ellipse') {
        onFinishAnchor({
          kind: 'ellipse',
          panelId,
          cx: clampNormalized((x0 + x1) / 2),
          cy: clampNormalized((y0 + y1) / 2),
          rx: clampNormalized((x1 - x0) / 2),
          ry: clampNormalized((y1 - y0) / 2),
        });
      } else {
        onFinishAnchor({
          kind: 'rect',
          panelId,
          x0,
          y0,
          x1,
          y1,
          ...(axisBounds ? { axisBounds } : {}),
        });
      }
    },
    [drag, clientToNormalized, drawTool, panelId, axisBounds, onFinishAnchor],
  );

  const cancelDrag = useCallback((event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
    setDrag(null);
  }, []);

  return {
    svgRef,
    drag,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: finishDrag,
      onPointerCancel: cancelDrag,
    },
  };
}

type ScienceRasterSource = {
  cache: ScienceReviewBoardCache;
  scope: ScienceReviewBoardScope;
  url: string;
};

function ScienceRasterImage({
  cache,
  scope,
  url,
  title,
  onSize,
}: ScienceRasterSource & {
  title: string;
  onSize?: (aspectRatio: number) => void;
}) {
  const [blobUrl, setBlobUrl] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    const pending = cache.readRaster(scope, url, controller.signal);
    const authority = cache.getScopeSignal();
    void pending
      .then((blob) => {
        if (controller.signal.aborted || authority.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setBlobUrl(objectUrl);
      })
      .catch(() => {
        if (!controller.signal.aborted) setBlobUrl(null);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [cache, scope, url]);
  if (!blobUrl)
    return blobUrl === null ? (
      <p role="status" className={css.emptyBody}>
        此静态图当前无法预览。
      </p>
    ) : null;
  return (
    <img
      src={blobUrl}
      alt={`${title} 高分辨率静态渲染图`}
      className={css.rasterImg}
      onLoad={({ currentTarget: image }) =>
        onSize?.(image.naturalHeight / image.naturalWidth)
      }
    />
  );
}

function ScienceRasterPlot({
  version,
  source,
  drawTool,
  canDraw,
  selectedAnnotationId,
  onSelectAnnotation,
  onDraftAnchor,
}: {
  version: ScienceBundleVersionClient;
  source: ScienceRasterSource;
  drawTool: DrawTool;
  canDraw: boolean;
  selectedAnnotationId: string | null;
  onSelectAnnotation: (id: string) => void;
  onDraftAnchor: (anchor: ScienceAnnotationAnchor) => void;
}) {
  const [imageRatio, setImageRatio] = useState(0);
  const height = SVG_W * imageRatio;
  const drawing = canDraw && drawTool !== 'browse';
  const { svgRef, drag, handlers } = usePlotDrag({
    enabled: drawing,
    drawTool,
    panelId: version.preview.panelId,
    svgHeight: height,
    plotTop: 0,
    plotHeight: height,
    plotLeft: 0,
    plotWidth: SVG_W,
    onFinishAnchor: onDraftAnchor,
  });
  return (
    <div className={css.rasterFrame}>
      <ScienceRasterImage
        {...source}
        title={version.title}
        onSize={setImageRatio}
      />
      {height > 0 && (
        <svg
          ref={svgRef}
          viewBox={`0 0 ${SVG_W} ${height}`}
          preserveAspectRatio="none"
          className={css.rasterAnchors}
          data-drawing={drawing}
          aria-hidden="true"
          {...handlers}
        >
          {renderAnnotationOverlays({
            annotations: version.annotations.filter(
              ({ anchor }) =>
                anchor.kind === 'rect' || anchor.kind === 'ellipse',
            ),
            selectedId: selectedAnnotationId,
            onSelect: onSelectAnnotation,
            bounds: { xMin: 0, xMax: 1, yMin: 0, yMax: 1 },
            plotTop: 0,
            plotHeight: height,
            plotLeft: 0,
            plotWidth: SVG_W,
          })}
          {renderDragShape(drag, drawTool, 0, 0, SVG_W, height)}
        </svg>
      )}
    </div>
  );
}

function ScienceCartesianPlot({
  version,
  overlayVersion,
  drawTool,
  canDraw,
  selectedAnnotationId,
  onSelectAnnotation,
  onDraftAnchor,
}: {
  version: ScienceBundleVersionClient;
  overlayVersion?: ScienceBundleVersionClient;
  drawTool: DrawTool;
  canDraw: boolean;
  selectedAnnotationId: string | null;
  onSelectAnnotation: (id: string) => void;
  onDraftAnchor: (anchor: ScienceAnnotationAnchor) => void;
}) {
  const series =
    version.preview.figure?.curves ?? version.preview.computation?.series ?? [];
  const overlaySeries = overlayVersion
    ? (overlayVersion.preview.figure?.curves ??
      overlayVersion.preview.computation?.series ??
      [])
    : [];
  const thresholdY = version.preview.computation?.thresholdY;
  const thresholdLabel = version.preview.computation?.thresholdLabel;
  const bounds = useMemo(
    () =>
      computePlotBounds(
        [...series, ...overlaySeries],
        version.preview.axes,
        thresholdY,
      ),
    [series, overlaySeries, version.preview.axes, thresholdY],
  );

  const xToSvg = useCallback(
    (x: number) =>
      PAD_L +
      ((x - bounds.xMin) / Math.max(1e-9, bounds.xMax - bounds.xMin)) * PLOT_W,
    [bounds],
  );
  const yToSvg = useCallback(
    (y: number) =>
      PAD_T +
      (1 - (y - bounds.yMin) / Math.max(1e-9, bounds.yMax - bounds.yMin)) *
        PLOT_H,
    [bounds],
  );

  const { svgRef, drag, handlers } = usePlotDrag({
    enabled: canDraw && drawTool !== 'browse',
    drawTool,
    panelId: version.preview.panelId,
    axisBounds: bounds,
    svgHeight: SVG_H,
    plotTop: PAD_T,
    plotHeight: PLOT_H,
    onFinishAnchor: onDraftAnchor,
  });

  const xTicks = [0, 0.25, 0.5, 0.75, 1];
  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const xAxisTitle = version.preview.axes
    ? `${version.preview.axes.xLabel}${version.preview.axes.xUnit ? ` (${version.preview.axes.xUnit})` : ''}`
    : 'X';
  const yAxisTitle = version.preview.axes
    ? `${version.preview.axes.yLabel}${version.preview.axes.yUnit ? ` (${version.preview.axes.yUnit})` : ''}`
    : 'Y';

  return (
    <>
      <div
        className={css.plotCanvasStage}
        data-drawing={canDraw && drawTool !== 'browse' ? 'true' : 'false'}
      >
        <svg
          ref={svgRef}
          viewBox={`0 0 ${SVG_W} ${SVG_H}`}
          className={css.plotSvg}
          role="img"
          aria-label={`${version.title} v${version.version} 科学图谱`}
          {...handlers}
        >
          {yTicks.map((t) => {
            const y = PAD_T + t * PLOT_H;
            const val = bounds.yMax - t * (bounds.yMax - bounds.yMin);
            return (
              <g key={`y-${t}`}>
                <line
                  x1={PAD_L}
                  y1={y}
                  x2={PAD_L + PLOT_W}
                  y2={y}
                  className={css.plotGridLine}
                />
                <text
                  x={PAD_L - 8}
                  y={y + 4}
                  textAnchor="end"
                  className={css.plotTickText}
                >
                  {val.toFixed(2)}
                </text>
              </g>
            );
          })}
          {xTicks.map((t) => {
            const x = PAD_L + t * PLOT_W;
            const val = bounds.xMin + t * (bounds.xMax - bounds.xMin);
            return (
              <g key={`x-${t}`}>
                <line
                  x1={x}
                  y1={PAD_T}
                  x2={x}
                  y2={PAD_T + PLOT_H}
                  className={css.plotGridLine}
                />
                <text
                  x={x}
                  y={PAD_T + PLOT_H + 16}
                  textAnchor="middle"
                  className={css.plotTickText}
                >
                  {val.toFixed(1)}
                </text>
              </g>
            );
          })}
          <line
            x1={PAD_L}
            y1={PAD_T}
            x2={PAD_L}
            y2={PAD_T + PLOT_H}
            className={css.plotAxisLine}
          />
          <line
            x1={PAD_L}
            y1={PAD_T + PLOT_H}
            x2={PAD_L + PLOT_W}
            y2={PAD_T + PLOT_H}
            className={css.plotAxisLine}
          />
          <text
            x={PAD_L + PLOT_W / 2}
            y={SVG_H - 8}
            textAnchor="middle"
            className={css.plotAxisTitle}
          >
            {xAxisTitle}
          </text>
          <text
            x={14}
            y={PAD_T + PLOT_H / 2}
            textAnchor="middle"
            transform={`rotate(-90 14 ${PAD_T + PLOT_H / 2})`}
            className={css.plotAxisTitle}
          >
            {yAxisTitle}
          </text>

          {typeof thresholdY === 'number' && Number.isFinite(thresholdY) ? (
            <g>
              <line
                x1={PAD_L}
                y1={yToSvg(thresholdY)}
                x2={PAD_L + PLOT_W}
                y2={yToSvg(thresholdY)}
                className={css.thresholdLine}
              />
              <text
                x={PAD_L + PLOT_W - 4}
                y={Math.max(PAD_T + 12, yToSvg(thresholdY) - 5)}
                textAnchor="end"
                className={css.thresholdLabel}
              >
                {thresholdLabel ?? `阈值 ${thresholdY}`}
              </text>
            </g>
          ) : null}

          {overlaySeries.map((curve) => (
            <polyline
              key={`ov-${curve.id}`}
              points={polylinePoints(curve.points, xToSvg, yToSvg)}
              className={css.curveMuted}
            />
          ))}

          {series.map((curve, idx) => {
            const strokeClass =
              SERIES_STROKE_CLASSES[idx % SERIES_STROKE_CLASSES.length] ??
              css.curvePrimary;
            const className =
              curve.style === 'dashed'
                ? `${strokeClass} ${css.curveDashed}`
                : strokeClass;
            return (
              <g key={curve.id}>
                <polyline
                  points={polylinePoints(curve.points, xToSvg, yToSvg)}
                  className={className}
                />
                {curve.points.map((pt, pIdx) => {
                  const sx = xToSvg(pt.x);
                  const sy = yToSvg(pt.y);
                  return (
                    <g key={`${curve.id}-p-${pIdx}`}>
                      {pt.err && pt.err > 0 ? (
                        <line
                          x1={sx}
                          y1={yToSvg(pt.y - pt.err)}
                          x2={sx}
                          y2={yToSvg(pt.y + pt.err)}
                          className={css.plotErrorBar}
                        />
                      ) : null}
                      {curve.points.length <= 24 ? (
                        <circle
                          cx={sx}
                          cy={sy}
                          r={2.5}
                          className={
                            idx === 0
                              ? css.curvePointPrimary
                              : css.curvePointSecondary
                          }
                        />
                      ) : null}
                    </g>
                  );
                })}
              </g>
            );
          })}

          {renderAnnotationOverlays({
            annotations: version.annotations,
            selectedId: selectedAnnotationId,
            onSelect: onSelectAnnotation,
            bounds,
            plotTop: PAD_T,
            plotHeight: PLOT_H,
          })}

          {renderDragShape(drag, drawTool, PAD_L, PAD_T, PLOT_W, PLOT_H)}
        </svg>
      </div>
      {series.length > 0 ? (
        <div className={css.legendRow}>
          {series.map((curve, idx) => (
            <span key={curve.id} className={css.legendItem}>
              <LegendLineSwatch
                className={
                  SERIES_STROKE_CLASSES[idx % SERIES_STROKE_CLASSES.length] ??
                  css.curvePrimary
                }
              />
              {curve.label}
              {overlayVersion ? ` (v${version.version})` : ''}
            </span>
          ))}
          {overlayVersion ? (
            <span className={css.legendItem}>
              <LegendLineSwatch className={css.curveMuted} />
              叠图对照 v{overlayVersion.version}
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function ScienceCharacterizationPlot({
  version,
  overlayVersion,
  drawTool,
  canDraw,
  activePeakId,
  onSelectPeak,
  selectedAnnotationId,
  onSelectAnnotation,
  onDraftAnchor,
}: {
  version: ScienceBundleVersionClient;
  overlayVersion?: ScienceBundleVersionClient;
  drawTool: DrawTool;
  canDraw: boolean;
  activePeakId: string | null;
  onSelectPeak: (peakId: string) => void;
  selectedAnnotationId: string | null;
  onSelectAnnotation: (id: string) => void;
  onDraftAnchor: (anchor: ScienceAnnotationAnchor) => void;
}) {
  const ch = version.preview.characterization;
  const ovCh = overlayVersion?.preview.characterization;

  const mainBounds = useMemo(
    () =>
      computePlotBounds(
        [
          { points: ch?.raw ?? [] },
          { points: ch?.baseline ?? [] },
          { points: ch?.fit ?? [] },
          { points: ovCh?.fit ?? [] },
        ],
        version.preview.axes,
      ),
    [ch, ovCh, version.preview.axes],
  );

  const resBounds = useMemo(() => {
    const pts = ch?.residual ?? [];
    let absMax = 1;
    for (const p of pts) {
      if (Math.abs(p.y) > absMax) absMax = Math.abs(p.y);
    }
    return {
      xMin: mainBounds.xMin,
      xMax: mainBounds.xMax,
      yMin: -absMax * 1.15,
      yMax: absMax * 1.15,
    };
  }, [ch, mainBounds.xMin, mainBounds.xMax]);

  const xToSvg = useCallback(
    (x: number) =>
      PAD_L +
      ((x - mainBounds.xMin) /
        Math.max(1e-9, mainBounds.xMax - mainBounds.xMin)) *
        PLOT_W,
    [mainBounds],
  );
  const topY = useCallback(
    (y: number) =>
      CHAR_TOP_T +
      (1 -
        (y - mainBounds.yMin) /
          Math.max(1e-9, mainBounds.yMax - mainBounds.yMin)) *
        CHAR_TOP_H,
    [mainBounds],
  );
  const resY = useCallback(
    (y: number) =>
      CHAR_RES_T +
      (1 -
        (y - resBounds.yMin) /
          Math.max(1e-9, resBounds.yMax - resBounds.yMin)) *
        CHAR_RES_H,
    [resBounds],
  );

  const { svgRef, drag, handlers } = usePlotDrag({
    enabled: canDraw && drawTool !== 'browse',
    drawTool,
    panelId: version.preview.panelId,
    axisBounds: mainBounds,
    svgHeight: CHAR_SVG_H,
    plotTop: CHAR_TOP_T,
    plotHeight: CHAR_TOP_H,
    onFinishAnchor: onDraftAnchor,
  });

  if (!ch) return null;

  const xUnitTitle =
    ch.xUnit === '2theta_deg'
      ? '2θ (deg)'
      : ch.xUnit === 'eV'
        ? 'Binding Energy (eV)'
        : 'Raman Shift (cm⁻¹)';
  const xTicks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <>
      <div
        className={css.plotCanvasStage}
        data-drawing={canDraw && drawTool !== 'browse' ? 'true' : 'false'}
      >
        <svg
          ref={svgRef}
          viewBox={`0 0 ${SVG_W} ${CHAR_SVG_H}`}
          className={css.plotSvg}
          role="img"
          aria-label={`${version.title} v${version.version} 表征谱图与残差`}
          {...handlers}
        >
          {[0, 0.5, 1].map((t) => {
            const y = CHAR_TOP_T + t * CHAR_TOP_H;
            const val =
              mainBounds.yMax - t * (mainBounds.yMax - mainBounds.yMin);
            return (
              <g key={`ct-${t}`}>
                <line
                  x1={PAD_L}
                  y1={y}
                  x2={PAD_L + PLOT_W}
                  y2={y}
                  className={css.plotGridLine}
                />
                <text
                  x={PAD_L - 8}
                  y={y + 4}
                  textAnchor="end"
                  className={css.plotTickText}
                >
                  {val.toFixed(0)}
                </text>
              </g>
            );
          })}
          <line
            x1={PAD_L}
            y1={CHAR_TOP_T}
            x2={PAD_L}
            y2={CHAR_TOP_T + CHAR_TOP_H}
            className={css.plotAxisLine}
          />
          <line
            x1={PAD_L}
            y1={CHAR_TOP_T + CHAR_TOP_H}
            x2={PAD_L + PLOT_W}
            y2={CHAR_TOP_T + CHAR_TOP_H}
            className={css.plotAxisLine}
          />

          {ch.peaks.map((peak) => {
            const px = xToSvg(peak.position);
            const active = peak.id === activePeakId;
            return (
              <g
                key={peak.id}
                className={css.annotPinGroup}
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectPeak(peak.id);
                }}
              >
                <line
                  x1={px}
                  y1={CHAR_TOP_T}
                  x2={px}
                  y2={CHAR_TOP_T + CHAR_TOP_H}
                  className={css.peakMarker}
                  data-active={active ? 'true' : 'false'}
                />
                <text
                  x={px}
                  y={CHAR_TOP_T + 11}
                  textAnchor="middle"
                  className={css.peakLabel}
                  data-active={active ? 'true' : 'false'}
                >
                  {peak.label}
                </text>
              </g>
            );
          })}

          {ovCh?.fit.length ? (
            <polyline
              points={polylinePoints(ovCh.fit, xToSvg, topY)}
              className={css.curveMuted}
            />
          ) : null}
          {ch.baseline.length ? (
            <polyline
              points={polylinePoints(ch.baseline, xToSvg, topY)}
              className={css.curveMuted}
            />
          ) : null}
          {ch.raw.length ? (
            <polyline
              points={polylinePoints(ch.raw, xToSvg, topY)}
              className={css.curvePrimary}
            />
          ) : null}
          {ch.fit.length ? (
            <polyline
              points={polylinePoints(ch.fit, xToSvg, topY)}
              className={css.curveSecondary}
            />
          ) : null}

          {renderAnnotationOverlays({
            annotations: version.annotations,
            selectedId: selectedAnnotationId,
            onSelect: onSelectAnnotation,
            bounds: mainBounds,
            plotTop: CHAR_TOP_T,
            plotHeight: CHAR_TOP_H,
          })}

          {renderDragShape(
            drag,
            drawTool,
            PAD_L,
            CHAR_TOP_T,
            PLOT_W,
            CHAR_TOP_H,
          )}

          {/* Linked Residual Sub-Panel */}
          <text
            x={PAD_L - 8}
            y={CHAR_RES_T + CHAR_RES_H / 2 + 4}
            textAnchor="end"
            className={css.plotTickText}
          >
            残差
          </text>
          <line
            x1={PAD_L}
            y1={resY(0)}
            x2={PAD_L + PLOT_W}
            y2={resY(0)}
            className={css.plotGridLine}
          />
          <line
            x1={PAD_L}
            y1={CHAR_RES_T}
            x2={PAD_L}
            y2={CHAR_RES_T + CHAR_RES_H}
            className={css.plotAxisLine}
          />
          <line
            x1={PAD_L}
            y1={CHAR_RES_T + CHAR_RES_H}
            x2={PAD_L + PLOT_W}
            y2={CHAR_RES_T + CHAR_RES_H}
            className={css.plotAxisLine}
          />
          {ch.residual.length ? (
            <polyline
              points={polylinePoints(ch.residual, xToSvg, resY)}
              className={css.curveAccent}
            />
          ) : null}

          {xTicks.map((t) => {
            const x = PAD_L + t * PLOT_W;
            const val =
              mainBounds.xMin + t * (mainBounds.xMax - mainBounds.xMin);
            return (
              <text
                key={`cx-${t}`}
                x={x}
                y={CHAR_RES_T + CHAR_RES_H + 15}
                textAnchor="middle"
                className={css.plotTickText}
              >
                {val.toFixed(1)}
              </text>
            );
          })}
          <text
            x={PAD_L + PLOT_W / 2}
            y={CHAR_SVG_H - 6}
            textAnchor="middle"
            className={css.plotAxisTitle}
          >
            {xUnitTitle}
          </text>
        </svg>
      </div>
      <div className={css.legendRow}>
        <span className={css.legendItem}>
          <LegendLineSwatch className={css.curvePrimary} />
          原始谱 (Raw)
        </span>
        <span className={css.legendItem}>
          <LegendLineSwatch className={css.curveSecondary} />
          拟合谱 (Fit)
        </span>
        <span className={css.legendItem}>
          <LegendLineSwatch className={css.curveAccent} />
          残差 (Residual)
        </span>
        {overlayVersion ? (
          <span className={css.legendItem}>
            <LegendLineSwatch className={css.curveMuted} />
            叠图对照 v{overlayVersion.version}
          </span>
        ) : null}
      </div>
    </>
  );
}

function L1CitationPopover({
  receipt,
  canWrite,
  onOverrideWarning,
}: {
  receipt: {
    id: string;
    candidateDigest: string;
    citationVerdict: ScienceCitationVerdict;
    citationSummary: {
      total: number;
      verified: number;
      warn: number;
      blocked: number;
      warningIds?: readonly string[];
      items: ReadonlyArray<{
        doi: string;
        title?: string;
        verdict:
          | 'verified'
          | 'warn_unverified'
          | 'blocked_retracted'
          | 'blocked_fabricated';
        source: string;
        detail?: string;
        warningId?: string;
        retractedAt?: string;
      }>;
    };
    override: {
      id: string;
      actorId: string;
      reason: string;
      warningIds: readonly string[];
      createdAt: string;
    } | null;
  } | null;
  canWrite: boolean;
  onOverrideWarning: (input: {
    receiptId: string;
    candidateDigest: string;
    warningIds: readonly string[];
    reason: string;
  }) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const verdict = receipt?.citationVerdict ?? null;
  const counts = receipt
    ? {
        total: receipt.citationSummary.total,
        verified: receipt.citationSummary.verified,
        warn: receipt.citationSummary.warn,
        blocked: receipt.citationSummary.blocked,
      }
    : null;

  const warningIds = receipt?.citationSummary.warningIds;

  const handleOverride = async () => {
    if (!receipt || verdict !== 'warn' || !canWrite || !warningIds?.length)
      return;
    const trimmed = reason.trim();
    if (trimmed.length < 5) {
      setError('人工核验放行理由至少需要 5 个字符。');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onOverrideWarning({
        receiptId: receipt.id,
        candidateDigest: receipt.candidateDigest,
        warningIds,
        reason: trimmed,
      });
      setReason('');
      setOpen(false);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(
        err instanceof Error ? err.message : '提交人工放行失败，请重试。',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const badgeIcon =
    verdict === 'pass' ? (
      <IconCheckCircleFillRegular size={13} />
    ) : verdict === 'warn' ? (
      <IconWarningTriangleOutlineRegular size={13} />
    ) : verdict === 'blocked' ? (
      <IconCloseCircleFillRegular size={13} />
    ) : null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={css.l1Trigger}
            data-verdict={verdict ?? 'none'}
            aria-label="查看 L1 引用核验明细"
          >
            {badgeIcon}
            {l1ButtonLabel(verdict, counts)}
          </Button>
        }
      />
      <PopoverContent align="end" className={css.l1Popover}>
        <div className={css.l1PopoverHead}>
          <PopoverTitle className={css.l1PopoverTitle}>
            L1 文献引用核验回执
          </PopoverTitle>
          <PopoverClose
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="关闭 L1 引用核验弹层"
                icon={<IconCloseOutlineRegular size={14} />}
              />
            }
          />
        </div>
        {!receipt ? (
          <PopoverDescription className={css.l1PopoverDesc}>
            当前版本尚未关联 L1
            引用核验回执（仍可正常查看图表、溯源与批注修订）。
          </PopoverDescription>
        ) : (
          <>
            <PopoverDescription className={css.l1PopoverDesc}>
              {receipt.citationSummary.total === 0 ? (
                '交付文件中未提取到可核验引用（0 条）。'
              ) : (
                <>
                  共核验 {receipt.citationSummary.total} 条引用：通过{' '}
                  {receipt.citationSummary.verified}、待复核{' '}
                  {receipt.citationSummary.warn}、阻断{' '}
                  {receipt.citationSummary.blocked}。
                </>
              )}
            </PopoverDescription>

            {verdict === 'blocked' ? (
              <StatusNotice tone="danger">
                <div className={css.noticeContent}>
                  <strong>
                    检测到撤稿或疑似捏造引用（强制阻断，不可覆盖）
                  </strong>
                  <span>
                    系统严格禁止跳过已撤稿或捏造文献。请移除或替换问题引用后由模型重新生成产物。
                  </span>
                </div>
              </StatusNotice>
            ) : null}

            <div className={css.l1RowList}>
              {receipt.citationSummary.items.map((item, idx) => {
                const href = isSafeDoiHref(item.doi);
                return (
                  <div
                    key={`${item.warningId ?? item.doi}-${idx}`}
                    className={css.l1Row}
                  >
                    <div className={css.l1RowTop}>
                      {href ? (
                        <a
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={css.l1DoiLink}
                        >
                          {item.doi}
                        </a>
                      ) : (
                        <span className={css.provVal}>{item.doi}</span>
                      )}
                      <span
                        className={css.verdictTag}
                        data-tone={citationItemTone(item.verdict)}
                      >
                        {citationItemLabel(item.verdict)}
                      </span>
                    </div>
                    {item.title ? (
                      <div className={css.l1DoiTitle}>{item.title}</div>
                    ) : null}
                    <div className={css.l1DoiMeta}>
                      核验源：{item.source}
                      {item.retractedAt
                        ? ` · 撤稿时间：${item.retractedAt}`
                        : ''}
                      {item.detail ? ` · ${item.detail}` : ''}
                    </div>
                  </div>
                );
              })}
            </div>

            {receipt.override ? (
              <StatusNotice tone="neutral">
                <div className={css.noticeContent}>
                  <strong>已记录人工核验放行</strong>
                  <span>
                    原因：{receipt.override.reason}（记录时间：
                    {receipt.override.createdAt}）
                  </span>
                </div>
              </StatusNotice>
            ) : verdict === 'warn' && canWrite && !warningIds?.length ? (
              <p className={css.l1PopoverDesc}>
                此回执缺少待核验条目标识，请刷新后核对。
              </p>
            ) : verdict === 'warn' && canWrite ? (
              <div className={css.overrideForm}>
                <span className={css.annotComposerTitle}>
                  人工核验放行（仅限待核验警告）
                </span>
                <Input
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  placeholder="请填写人工核验依据（至少 5 个字符）"
                  aria-label="人工核验放行依据"
                  disabled={submitting}
                />
                {error ? (
                  <StatusNotice tone="danger">
                    <strong>放行失败：</strong>
                    <span>{error}</span>
                  </StatusNotice>
                ) : null}
                <div className={css.overrideActions}>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={submitting || reason.trim().length < 5}
                    onClick={() => void handleOverride()}
                  >
                    {submitting ? '正在提交…' : '确认已核验并放行'}
                  </Button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

function BundleProvenancePanel({
  version,
}: {
  version: ScienceBundleVersionClient;
}) {
  const [scriptOpen, setScriptOpen] = useState(false);
  const fig = version.preview.figure;
  const comp = version.preview.computation;
  const ch = version.preview.characterization;

  return (
    <section className={css.provBox} aria-label="溯源与环境锁信息">
      <div className={css.provHead}>
        <h3 className={css.provTitle}>
          溯源与环境锁 · {manifestLabel(version.manifestType)} v
          {version.version}
        </h3>
        <Badge tone="neutral">{shortDigest(version.checksum)}</Badge>
      </div>

      {fig ? (
        <div className={css.provKvGrid}>
          <div className={css.provKv}>
            <span className={css.provKey}>原始数据 CSV</span>
            <span className={css.provVal}>
              {fig.sourceCsv ?? version.fileName}
              {fig.sourceCsvSha256
                ? ` (${shortDigest(fig.sourceCsvSha256)})`
                : ''}
            </span>
          </div>
          <div className={css.provKv}>
            <span className={css.provKey}>渲染脚本与分辨率</span>
            <span className={css.provVal}>
              {fig.renderScript ?? '—'}
              {fig.dpi ? ` · ${fig.dpi} DPI` : ''}
            </span>
          </div>
          <div className={css.provKv}>
            <span className={css.provKey}>数值自检</span>
            <span
              className={css.provVal}
              data-tone={
                fig.numericCheck?.status === 'pass'
                  ? 'pass'
                  : fig.numericCheck?.status === 'fail'
                    ? 'danger'
                    : 'warn'
              }
            >
              {fig.numericCheck?.summary ?? '未提供数值自检摘要'}
            </span>
          </div>
          <div className={css.provKv}>
            <span className={css.provKey}>曲线系列</span>
            <span className={css.provVal}>
              {fig.curves.map((c) => c.label).join(' / ') || '—'}
            </span>
          </div>
        </div>
      ) : null}

      {comp ? (
        <>
          <div className={css.provKvGrid}>
            <div className={css.provKv}>
              <span className={css.provKey}>求解器 / 环境锁</span>
              <span className={css.provVal}>
                {comp.solver} · {comp.envVersion}
              </span>
            </div>
            <div className={css.provKv}>
              <span className={css.provKey}>收敛状态（如实展示）</span>
              <span
                className={css.provVal}
                data-tone={comp.converged ? 'pass' : 'danger'}
              >
                {comp.converged
                  ? '已达到收敛阈值'
                  : `未收敛${comp.stopReason ? ` · ${comp.stopReason}` : ''}`}
              </span>
            </div>
            <div className={css.provKv}>
              <span className={css.provKey}>赝势与校验和</span>
              <span className={css.provVal}>
                {comp.pseudopotential ?? '—'}
                {comp.pseudopotentialSha256
                  ? ` (${shortDigest(comp.pseudopotentialSha256)})`
                  : ''}
              </span>
            </div>
            <div className={css.provKv}>
              <span className={css.provKey}>算力档位与收敛差值</span>
              <span className={css.provVal}>
                {comp.memoryTierMiB ? `${comp.memoryTierMiB} MiB` : '—'}
                {comp.deltaSummary ? ` · ${comp.deltaSummary}` : ''}
              </span>
            </div>
          </div>
          {comp.inputScriptPreview ? (
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                icon={<IconCodeOutlineRegular size={14} />}
                aria-expanded={scriptOpen}
                onClick={() => setScriptOpen((prev) => !prev)}
              >
                {scriptOpen
                  ? `收起只读输入脚本 (${comp.inputScriptName ?? 'input'})`
                  : `展开只读输入脚本 (${comp.inputScriptName ?? 'input'})`}
              </Button>
              {scriptOpen ? (
                <pre className={css.codeBox}>{comp.inputScriptPreview}</pre>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}

      {ch ? (
        <div className={css.provKvGrid}>
          <div className={css.provKv}>
            <span className={css.provKey}>测试仪器与激发源</span>
            <span className={css.provVal}>
              {ch.instrument}
              {ch.wavelengthOrSource ? ` · ${ch.wavelengthOrSource}` : ''}
            </span>
          </div>
          <div className={css.provKv}>
            <span className={css.provKey}>拟合优度 (Rwp / χ²)</span>
            <span className={css.provVal}>
              {typeof ch.rwp === 'number'
                ? `Rwp=${ch.rwp.toFixed(2)}%`
                : 'Rwp=—'}
              {' · '}
              {typeof ch.chi2 === 'number'
                ? `χ²=${ch.chi2.toFixed(2)}`
                : 'χ²=—'}
            </span>
          </div>
          <div className={css.provKv}>
            <span className={css.provKey}>标定与拟合软件版本</span>
            <span className={css.provVal}>
              {ch.calibrationVersion ?? '—'}
              {ch.softwareVersion ? ` · ${ch.softwareVersion}` : ''}
            </span>
          </div>
          <div className={css.provKv}>
            <span className={css.provKey}>原始谱文件</span>
            <span className={css.provVal}>
              {ch.rawDataFile ?? version.fileName}
              {ch.rawDataSha256 ? ` (${shortDigest(ch.rawDataSha256)})` : ''}
            </span>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function NumericCoordInput({
  value,
  onCommit,
  step,
  min,
  max,
  ariaLabel,
}: {
  value: number;
  onCommit: (next: number) => void;
  step?: string;
  min?: string;
  max?: string;
  ariaLabel: string;
}) {
  const [text, setText] = useState(() => String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setText(String(value));
    }
  }, [value, focused]);

  return (
    <Input
      type="number"
      step={step}
      min={min}
      max={max}
      aria-label={ariaLabel}
      value={focused ? text : String(value)}
      onFocus={() => {
        setFocused(true);
        setText(String(value));
      }}
      onChange={(event) => {
        const raw = event.target.value;
        setText(raw);
        if (raw.trim() === '') return;
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
          onCommit(parsed);
        }
      }}
      onBlur={() => {
        setFocused(false);
        const trimmed = text.trim();
        const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
        if (Number.isFinite(parsed)) {
          onCommit(parsed);
          setText(String(parsed));
        } else {
          setText(String(value));
        }
      }}
    />
  );
}

interface ComposerDraftState {
  anchor: ScienceAnnotationAnchor;
  body: string;
}

function DockedAnnotationComposer({
  version,
  draft,
  busy,
  error,
  onChange,
  onSubmit,
  onCancel,
}: {
  version: ScienceBundleVersionClient;
  draft: ComposerDraftState;
  busy: boolean;
  error: string | null;
  onChange: (next: ComposerDraftState) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const bodyRef = useRef<HTMLInputElement | null>(null);
  const kindId = useId();
  const physicalLabel = computePhysicalAxisLabel(draft.anchor, version);

  useEffect(() => {
    bodyRef.current?.focus();
  }, []);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onCancel();
    }
  };

  const switchKind = (nextKind: ScienceAnnotationAnchor['kind']) => {
    const panelId = version.preview.panelId;
    if (nextKind === 'rect') {
      onChange({
        ...draft,
        anchor: { kind: 'rect', panelId, x0: 0.2, y0: 0.2, x1: 0.5, y1: 0.45 },
      });
    } else if (nextKind === 'ellipse') {
      onChange({
        ...draft,
        anchor: {
          kind: 'ellipse',
          panelId,
          cx: 0.5,
          cy: 0.5,
          rx: 0.14,
          ry: 0.14,
        },
      });
    } else if (nextKind === 'axis_range') {
      const axes = version.preview.axes;
      const xMin = axes?.xMin ?? 0;
      const xMax = axes?.xMax ?? 100;
      onChange({
        ...draft,
        anchor: {
          kind: 'axis_range',
          panelId,
          xWindow: [
            Number((xMin + (xMax - xMin) * 0.25).toFixed(2)),
            Number((xMin + (xMax - xMin) * 0.65).toFixed(2)),
          ],
          unit: defaultAxisRangeUnit(version),
        },
      });
    } else {
      const firstPeak = version.preview.characterization?.peaks[0];
      onChange({
        ...draft,
        anchor: {
          kind: 'peak',
          spectrumId: panelId,
          position: firstPeak?.position ?? version.preview.axes?.xMin ?? 28.4,
          unit: defaultPeakUnit(version),
          ...(firstPeak?.id ? { peakId: firstPeak.id } : {}),
        },
      });
    }
  };

  return (
    <section
      className={css.annotComposer}
      aria-label="新建锚定批注表单"
      onKeyDown={handleKeyDown}
    >
      <div className={css.annotComposerHead}>
        <span className={css.annotComposerTitle}>
          新建锚定批注（图下方停靠，不遮挡曲线）
        </span>
        <SegmentedControl
          id={kindId}
          label="锚定坐标类型"
          value={draft.anchor.kind}
          onChange={switchKind}
          options={[
            { value: 'rect', label: '矩形' },
            { value: 'ellipse', label: '椭圆' },
            { value: 'axis_range', label: '坐标区间' },
            { value: 'peak', label: '特征峰' },
          ]}
        />
      </div>

      <div className={css.annotCoords}>
        {anchorSummary(draft.anchor)}
        {physicalLabel ? ` · ${physicalLabel}` : ''}
      </div>

      {draft.anchor.kind === 'rect' ? (
        <div className={css.coordGrid}>
          <label className={css.coordField}>
            <span className={css.coordLabel}>左 X0</span>
            <NumericCoordInput
              step="0.01"
              min="0"
              max="1"
              ariaLabel="矩形归一化 X0"
              value={draft.anchor.x0}
              onCommit={(next) => {
                if (draft.anchor.kind !== 'rect') return;
                const x0 = clampNormalized(next);
                const x1 = Math.max(x0, draft.anchor.x1);
                onChange({ ...draft, anchor: { ...draft.anchor, x0, x1 } });
              }}
            />
          </label>
          <label className={css.coordField}>
            <span className={css.coordLabel}>上 Y0</span>
            <NumericCoordInput
              step="0.01"
              min="0"
              max="1"
              ariaLabel="矩形归一化 Y0"
              value={draft.anchor.y0}
              onCommit={(next) => {
                if (draft.anchor.kind !== 'rect') return;
                const y0 = clampNormalized(next);
                const y1 = Math.max(y0, draft.anchor.y1);
                onChange({ ...draft, anchor: { ...draft.anchor, y0, y1 } });
              }}
            />
          </label>
          <label className={css.coordField}>
            <span className={css.coordLabel}>右 X1</span>
            <NumericCoordInput
              step="0.01"
              min="0"
              max="1"
              ariaLabel="矩形归一化 X1"
              value={draft.anchor.x1}
              onCommit={(next) => {
                if (draft.anchor.kind !== 'rect') return;
                const x1 = Math.max(draft.anchor.x0, clampNormalized(next));
                onChange({ ...draft, anchor: { ...draft.anchor, x1 } });
              }}
            />
          </label>
          <label className={css.coordField}>
            <span className={css.coordLabel}>下 Y1</span>
            <NumericCoordInput
              step="0.01"
              min="0"
              max="1"
              ariaLabel="矩形归一化 Y1"
              value={draft.anchor.y1}
              onCommit={(next) => {
                if (draft.anchor.kind !== 'rect') return;
                const y1 = Math.max(draft.anchor.y0, clampNormalized(next));
                onChange({ ...draft, anchor: { ...draft.anchor, y1 } });
              }}
            />
          </label>
        </div>
      ) : null}

      {draft.anchor.kind === 'ellipse' ? (
        <div className={css.coordGrid}>
          <label className={css.coordField}>
            <span className={css.coordLabel}>中心 CX</span>
            <NumericCoordInput
              step="0.01"
              min="0"
              max="1"
              ariaLabel="椭圆中心 CX"
              value={draft.anchor.cx}
              onCommit={(next) => {
                if (draft.anchor.kind !== 'ellipse') return;
                onChange({
                  ...draft,
                  anchor: {
                    ...draft.anchor,
                    cx: clampNormalized(next),
                  },
                });
              }}
            />
          </label>
          <label className={css.coordField}>
            <span className={css.coordLabel}>中心 CY</span>
            <NumericCoordInput
              step="0.01"
              min="0"
              max="1"
              ariaLabel="椭圆中心 CY"
              value={draft.anchor.cy}
              onCommit={(next) => {
                if (draft.anchor.kind !== 'ellipse') return;
                onChange({
                  ...draft,
                  anchor: {
                    ...draft.anchor,
                    cy: clampNormalized(next),
                  },
                });
              }}
            />
          </label>
          <label className={css.coordField}>
            <span className={css.coordLabel}>半径 RX</span>
            <NumericCoordInput
              step="0.01"
              min="0.01"
              max="1"
              ariaLabel="椭圆半径 RX"
              value={draft.anchor.rx}
              onCommit={(next) => {
                if (draft.anchor.kind !== 'ellipse') return;
                onChange({
                  ...draft,
                  anchor: {
                    ...draft.anchor,
                    rx: Math.max(0.01, clampNormalized(next)),
                  },
                });
              }}
            />
          </label>
          <label className={css.coordField}>
            <span className={css.coordLabel}>半径 RY</span>
            <NumericCoordInput
              step="0.01"
              min="0.01"
              max="1"
              ariaLabel="椭圆半径 RY"
              value={draft.anchor.ry}
              onCommit={(next) => {
                if (draft.anchor.kind !== 'ellipse') return;
                onChange({
                  ...draft,
                  anchor: {
                    ...draft.anchor,
                    ry: Math.max(0.01, clampNormalized(next)),
                  },
                });
              }}
            />
          </label>
        </div>
      ) : null}

      {draft.anchor.kind === 'axis_range' ? (
        <div className={css.coordGrid}>
          <label className={css.coordField}>
            <span className={css.coordLabel}>起点</span>
            <NumericCoordInput
              step="0.1"
              ariaLabel="区间起点"
              value={draft.anchor.xWindow[0]}
              onCommit={(x0) => {
                if (draft.anchor.kind !== 'axis_range') return;
                const x1 = Math.max(x0, draft.anchor.xWindow[1]);
                onChange({
                  ...draft,
                  anchor: { ...draft.anchor, xWindow: [x0, x1] },
                });
              }}
            />
          </label>
          <label className={css.coordField}>
            <span className={css.coordLabel}>终点</span>
            <NumericCoordInput
              step="0.1"
              ariaLabel="区间终点"
              value={draft.anchor.xWindow[1]}
              onCommit={(next) => {
                if (draft.anchor.kind !== 'axis_range') return;
                const x1 = Math.max(draft.anchor.xWindow[0], next);
                onChange({
                  ...draft,
                  anchor: {
                    ...draft.anchor,
                    xWindow: [draft.anchor.xWindow[0], x1],
                  },
                });
              }}
            />
          </label>
          <div className={css.coordField}>
            <span className={css.coordLabel}>单位</span>
            <Select
              value={draft.anchor.unit}
              onValueChange={(next) => {
                if (
                  !next ||
                  draft.anchor.kind !== 'axis_range' ||
                  !(AXIS_RANGE_UNITS as readonly string[]).includes(next)
                ) {
                  return;
                }
                onChange({
                  ...draft,
                  anchor: { ...draft.anchor, unit: next as AxisRangeUnit },
                });
              }}
            >
              <SelectTrigger aria-label="区间单位">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {AXIS_RANGE_UNITS.map((unit) => (
                  <SelectItem key={unit} value={unit}>
                    {unit}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      ) : null}

      {draft.anchor.kind === 'peak' ? (
        <div className={css.coordGrid}>
          <label className={css.coordField}>
            <span className={css.coordLabel}>峰位 ID</span>
            <Input
              aria-label="峰位标识"
              value={draft.anchor.peakId ?? ''}
              onChange={(event) => {
                if (draft.anchor.kind !== 'peak') return;
                const trimmed = event.target.value.trim();
                onChange({
                  ...draft,
                  anchor: {
                    kind: 'peak',
                    spectrumId: draft.anchor.spectrumId,
                    position: draft.anchor.position,
                    unit: draft.anchor.unit,
                    ...(trimmed ? { peakId: trimmed } : {}),
                  },
                });
              }}
            />
          </label>
          <label className={css.coordField}>
            <span className={css.coordLabel}>峰位坐标</span>
            <NumericCoordInput
              step="0.01"
              ariaLabel="峰位坐标"
              value={draft.anchor.position}
              onCommit={(position) => {
                if (draft.anchor.kind !== 'peak') return;
                onChange({
                  ...draft,
                  anchor: {
                    ...draft.anchor,
                    position,
                  },
                });
              }}
            />
          </label>
          <div className={css.coordField}>
            <span className={css.coordLabel}>单位</span>
            <Select
              value={draft.anchor.unit}
              onValueChange={(next) => {
                if (
                  !next ||
                  draft.anchor.kind !== 'peak' ||
                  !(PEAK_UNITS as readonly string[]).includes(next)
                ) {
                  return;
                }
                onChange({
                  ...draft,
                  anchor: { ...draft.anchor, unit: next as PeakUnit },
                });
              }}
            >
              <SelectTrigger aria-label="峰位单位">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PEAK_UNITS.map((unit) => (
                  <SelectItem key={unit} value={unit}>
                    {unit}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      ) : null}

      <Input
        ref={bodyRef}
        value={draft.body}
        onChange={(event) => onChange({ ...draft, body: event.target.value })}
        placeholder="输入修订意见（例如：调整误差棒范围、复核 31.8° 主峰半高宽）"
        aria-label="修订意见内容"
        disabled={busy}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            onSubmit();
          }
        }}
      />

      {error ? (
        <StatusNotice tone="danger">
          <strong>保存批注失败：</strong>
          <span>{error}</span>
        </StatusNotice>
      ) : null}

      <div className={css.annotComposerActions}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={onCancel}
        >
          取消 (Esc)
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={busy || !draft.body.trim()}
          onClick={onSubmit}
        >
          {busy ? '保存中…' : '保存标注'}
        </Button>
      </div>
    </section>
  );
}

export interface ScienceReviewBoardViewProps {
  scope: ScienceReviewBoardScope;
  cache?: ScienceReviewBoardCache;
  threadId?: string;
  initialSeriesId?: string;
  initialVersionId?: string;
  initialRequestId?: string;
  navigationRevision?: number;
  deliveryTabId?: string;
  tabLifetime?: AbortSignal;
  rasterUrlResolver?: (
    version: ScienceBundleVersionClient,
  ) => string | undefined;
  onInsertDraft?: (
    draft: RevisionDraftClientResponse,
  ) =>
    | Promise<{ inserted: boolean; message?: string }>
    | { inserted: boolean; message?: string };
  onAccessLost?: (reason: string | null) => void;
}

function ScienceDraftPreview({
  scope,
  draft,
  cache,
  onError,
}: {
  scope: ScienceReviewBoardScope;
  draft: ScienceDraftReceiptClient;
  cache: ScienceReviewBoardCache;
  onError(error: unknown, previewKey: string): void;
}) {
  const [preview, setPreview] = useState<
    { url: string } | { text: string } | null
  >(null);
  useEffect(() => {
    const controller = new AbortController();
    let authority: AbortSignal | undefined;
    let url: string | undefined;
    const clear = () => {
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    };
    const revoke = () => {
      clear();
      setPreview(null);
    };
    void cache
      .previewDraft(scope, draft, controller.signal)
      .then((result) => {
        authority = result.authority;
        if (controller.signal.aborted || authority.aborted) return;
        authority.addEventListener('abort', revoke, { once: true });
        if (result.content.kind === 'image') {
          url = URL.createObjectURL(result.content.blob);
          setPreview({ url });
        } else {
          setPreview({ text: result.content.text });
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          onError(error, `${draft.receiptId}:${draft.candidateDigest}`);
      });
    return () => {
      controller.abort();
      authority?.removeEventListener('abort', revoke);
      clear();
    };
  }, [cache, draft, onError, scope]);
  return (
    <section className={css.provBox} aria-label="候选文件预览">
      <div className={css.provHead}>
        <h3 className={css.provTitle}>{draft.preview?.fileName}</h3>
        <Badge tone="neutral">{shortDigest(draft.candidateDigest)}</Badge>
      </div>
      {preview && 'url' in preview ? (
        <img
          className={css.draftImage}
          src={preview.url}
          alt={draft.preview?.fileName ?? draft.title}
        />
      ) : preview ? (
        <pre className={css.draftText}>{preview.text}</pre>
      ) : (
        <p role="status" className={css.emptyBody}>
          正在读取候选文件…
        </p>
      )}
    </section>
  );
}

export function ScienceReviewBoardView(props: ScienceReviewBoardViewProps) {
  return (
    <ScienceReviewBoardContent
      key={JSON.stringify([
        scienceReviewBoardScopeKey(props.scope),
        props.threadId,
        props.initialRequestId,
        props.initialSeriesId,
        props.initialVersionId,
        props.navigationRevision,
        props.deliveryTabId,
      ])}
      {...props}
    />
  );
}

function ScienceReviewBoardContent({
  scope,
  cache = sharedScienceReviewBoardCache,
  threadId,
  initialSeriesId,
  initialVersionId,
  initialRequestId,
  navigationRevision,
  deliveryTabId,
  tabLifetime,
  rasterUrlResolver,
  onInsertDraft,
  onAccessLost,
}: ScienceReviewBoardViewProps) {
  const scopeKey = scienceReviewBoardScopeKey(scope);
  const viewKey = JSON.stringify([
    threadId,
    initialRequestId,
    initialSeriesId,
    initialVersionId,
    navigationRevision,
    deliveryTabId,
  ]);
  const cached = cache.peekBoardView(scopeKey, viewKey, tabLifetime);
  const [warm] = useState(Boolean(cached));
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const onAccessLostRef = useRef(onAccessLost);
  onAccessLostRef.current = onAccessLost;
  const revoked = useRef(false);
  const actionControllersRef = useRef<Set<AbortController>>(new Set());
  const composerReturnFocusRef = useRef<HTMLElement | null>(null);
  const modeControlId = useId();
  const formTriggerRef = useRef<HTMLButtonElement | null>(null);

  const [listData, setListData] =
    useState<ScienceBundleListClientResponse | null>(cached?.listData ?? null);
  const listAuthority = useRef(cached?.authority);
  const listDataRef = useRef(listData);
  listDataRef.current = listData;
  const [bundles, setBundles] = useState<ScienceBundleListItemClient[]>(
    cached?.bundles ?? [],
  );
  const [draftReceipts, setDraftReceipts] = useState<
    ScienceDraftReceiptClient[]
  >(cached?.draftReceipts ?? []);
  const [warnCursor, setWarnCursor] = useState<ScienceDraftCursor | null>(
    cached?.warnCursor ?? null,
  );
  const [history, setHistory] = useState<{
    rows: ScienceDraftReceiptClient[];
    cursor: ScienceDraftCursor | null;
  } | null>(cached?.history ?? null);
  const [historyOpen, setHistoryOpen] = useState(cached?.historyOpen ?? false);
  const [loadingWarn, setLoadingWarn] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const followRequest = useRef(
    cached?.followRequest ?? Boolean(initialRequestId),
  );
  const [nextCursor, setNextCursor] = useState<{
    createdAt: string;
    seriesId: string;
  } | null>(cached?.nextCursor ?? null);
  const [loadingList, setLoadingList] = useState(!cached);
  const [loadingMore, setLoadingMore] = useState(false);

  const [selectedSeriesId, setSelectedSeriesId] = useState<string | null>(
    cached ? cached.selectedSeriesId : (initialSeriesId ?? null),
  );
  const [selectedDraftReceiptId, setSelectedDraftReceiptId] = useState<
    string | null
  >(cached?.selectedDraftReceiptId ?? null);
  const [seriesData, setSeriesData] =
    useState<ScienceBundleSeriesClientResponse | null>(
      cached?.seriesData ?? null,
    );
  const seriesDataRef = useRef<ScienceBundleSeriesClientResponse | null>(null);
  seriesDataRef.current = seriesData;
  const [loadingSeries, setLoadingSeries] = useState(false);

  const [activeVersionId, setActiveVersionId] = useState<string | null>(
    cached ? cached.activeVersionId : (initialVersionId ?? null),
  );
  const [compareVersionId, setCompareVersionId] = useState<string | null>(
    cached?.compareVersionId ?? null,
  );
  const [compareMode, setCompareMode] = useState<CompareMode>(
    cached?.compareMode ?? 'single',
  );
  const [drawTool, setDrawTool] = useState<DrawTool>('browse');
  const [rasterVersionId, setRasterVersionId] = useState<string | null>(null);
  const [activePeakId, setActivePeakId] = useState<string | null>(null);

  const [selectedAnnotationId, setSelectedAnnotationId] = useState<
    string | null
  >(null);
  const [checkedAnnotationIds, setCheckedAnnotationIds] = useState<
    readonly string[]
  >([]);
  const [composerDraft, setComposerDraft] = useState<ComposerDraftState | null>(
    null,
  );
  const [composerBusy, setComposerBusy] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<{
    tone: 'neutral' | 'danger';
    title: string;
    body?: string;
  } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [unavailablePreviews, setUnavailablePreviews] = useState<
    ReadonlySet<string>
  >(() => new Set());

  const abortAllActions = useCallback(() => {
    for (const controller of actionControllersRef.current) {
      controller.abort();
    }
    actionControllersRef.current.clear();
  }, []);

  const beginActionController = useCallback(() => {
    const controller = new AbortController();
    actionControllersRef.current.add(controller);
    const capturedScopeKey = scienceReviewBoardScopeKey(scopeRef.current);
    const requestScope = scopeRef.current;
    return {
      controller,
      capturedScopeKey,
      requestScope,
      isCurrent: () =>
        !controller.signal.aborted &&
        scienceReviewBoardScopeKey(scopeRef.current) === capturedScopeKey,
      release: () => {
        actionControllersRef.current.delete(controller);
      },
    };
  }, []);

  // The keyed view unmounts on identity and thread changes.
  useEffect(() => {
    cache.switchScope(scopeKey);
    return abortAllActions;
  }, [cache, scopeKey, abortAllActions]);

  useLayoutEffect(() => {
    if (!listData || !listAuthority.current) return;
    cache.rememberBoardView(
      scopeKey,
      viewKey,
      {
        authority: listAuthority.current,
        listData,
        bundles,
        draftReceipts,
        nextCursor,
        warnCursor,
        history,
        historyOpen,
        selectedSeriesId,
        selectedDraftReceiptId,
        seriesData:
          seriesData?.seriesId === selectedSeriesId ? seriesData : null,
        activeVersionId,
        compareVersionId,
        compareMode,
        followRequest: followRequest.current,
      },
      tabLifetime,
    );
  });

  const handleClientError = useCallback((err: unknown, previewKey?: string) => {
    if (revoked.current) return;
    if (err instanceof DOMException && err.name === 'AbortError') return;
    if (err instanceof ScienceReviewBoardClientError) {
      const itemRevoked = err.accessLoss === 'item';
      const scopeRevoked =
        !itemRevoked &&
        (err.status === 401 || err.status === 403 || err.accessLoss !== null);
      if (scopeRevoked || itemRevoked || err.status === 404) {
        setLoadingList(false);
        setListData(null);
        setBundles([]);
        setDraftReceipts([]);
        setHistory(null);
        setWarnCursor(null);
        setNextCursor(null);
        setSelectedDraftReceiptId(null);
        setSelectedSeriesId(null);
        setSeriesData(null);
        setComposerDraft(null);
      }
      if (scopeRevoked) {
        revoked.current = true;
        setUnavailablePreviews(new Set());
        onAccessLostRef.current?.(
          err.accessLoss ?? (err.status === 401 ? 'login' : 'employee'),
        );
      } else if (err.status === 404 && previewKey) {
        // Reload the authorized list without retrying the unreadable digest.
        setUnavailablePreviews((previous) => new Set(previous).add(previewKey));
        setLoadingList(true);
        setReloadNonce((n) => n + 1);
        return;
      }
      setBoardError(err.message);
      return;
    }
    setBoardError(
      err instanceof Error ? err.message : '加载科研评审板失败，请稍后重试。',
    );
  }, []);

  useLayoutEffect(
    () =>
      cache.subscribeAccessLoss((key, error) => {
        if (key === scopeKey) handleClientError(error);
      }),
    [cache, scopeKey, handleClientError],
  );

  // Load page 1 of bundles + pending draft receipts.
  useEffect(() => {
    if (revoked.current) return;
    const controller = new AbortController();
    setBoardError(null);
    if (reloadNonce > 0) {
      setHistory(null);
      setHistoryOpen(false);
    }
    const requestScope = scopeRef.current;
    const pendingList = Promise.all([
      cache.listBundles(requestScope, controller.signal, {
        ...(threadId ? { threadId } : {}),
        limit: 20,
        bypassCache: warm || reloadNonce > 0,
      }),
      initialRequestId && threadId
        ? cache.listBundles(requestScope, controller.signal, {
            threadId,
            requestId: initialRequestId,
            bypassCache: warm || reloadNonce > 0,
          })
        : undefined,
    ]);
    const authority = cache.getScopeSignal();
    const snapshotAuthority = cache.getBoardAuthority();
    void pendingList
      .then(([res, located]) => {
        if (controller.signal.aborted || authority.aborted) return;
        const exact = located?.draftReceipts.find(
          (row) =>
            row.requestId === initialRequestId &&
            row.threadId === threadId &&
            row.citationVerdict === 'warn' &&
            !row.override,
        );
        const pending = exact
          ? [
              exact,
              ...res.draftReceipts.filter(
                (row) => row.receiptId !== exact.receiptId,
              ),
            ]
          : res.draftReceipts;
        listAuthority.current = snapshotAuthority;
        const nextList = { ...res, draftReceipts: pending };
        if (
          warm &&
          reloadNonce === 0 &&
          JSON.stringify(nextList) === JSON.stringify(listDataRef.current)
        )
          return;
        setListData(nextList);
        setBundles(res.bundles);
        setDraftReceipts(pending);
        setNextCursor(res.nextCursor);
        setWarnCursor(res.nextDraftCursor ?? null);
        setSelectedSeriesId((prev) => {
          if (followRequest.current) return null;
          if (
            prev &&
            (prev === initialSeriesId ||
              prev === seriesDataRef.current?.seriesId ||
              res.bundles.some((b) => b.seriesId === prev))
          ) {
            return prev;
          }
          return res.bundles[0]?.seriesId ?? null;
        });
        const firstDraft = res.draftReceipts[0];
        setSelectedDraftReceiptId((prev) => {
          if (followRequest.current) return exact?.receiptId ?? null;
          if (prev && pending.some((r) => r.receiptId === prev)) {
            return prev;
          }
          if (res.bundles.length === 0 && firstDraft) {
            return firstDraft.receiptId;
          }
          return null;
        });
      })
      .catch((error) => {
        if (!controller.signal.aborted) handleClientError(error);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingList(false);
      });
    return () => controller.abort();
  }, [
    cache,
    scopeKey,
    threadId,
    initialRequestId,
    initialSeriesId,
    warm,
    reloadNonce,
    handleClientError,
  ]);

  // Load full series when a published bundle series is selected.
  useEffect(() => {
    if (!selectedSeriesId || selectedDraftReceiptId) {
      setSeriesData(null);
      return;
    }
    const controller = new AbortController();
    setLoadingSeries(seriesDataRef.current?.seriesId !== selectedSeriesId);
    const pendingSeries = cache.readSeries(
      scopeRef.current,
      selectedSeriesId,
      controller.signal,
      {
        ...(threadId ? { threadId } : {}),
        bypassCache: warm || reloadNonce > 0,
      },
    );
    const authority = cache.getScopeSignal();
    void pendingSeries
      .then((res) => {
        if (controller.signal.aborted || authority.aborted) return;
        setSeriesData(res);
        const ascending = [...res.versions].sort(
          (a, b) => a.version - b.version,
        );
        const latest = ascending[ascending.length - 1];
        if (!latest) return;
        const previous =
          ascending.length >= 2 ? ascending[ascending.length - 2] : null;
        setActiveVersionId((prev) => {
          if (prev && ascending.some((v) => v.versionId === prev)) {
            return prev;
          }
          return latest.versionId;
        });
        setCompareVersionId((prev) => {
          if (
            prev &&
            prev !== latest.versionId &&
            ascending.some((v) => v.versionId === prev)
          ) {
            return prev;
          }
          return previous?.versionId ?? null;
        });
      })
      .catch((error) => {
        if (!controller.signal.aborted) handleClientError(error);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingSeries(false);
      });
    return () => controller.abort();
  }, [
    cache,
    scopeKey,
    selectedSeriesId,
    selectedDraftReceiptId,
    threadId,
    warm,
    reloadNonce,
    handleClientError,
  ]);

  const sortedVersions = useMemo(
    () =>
      seriesData &&
      seriesData.seriesId === selectedSeriesId &&
      !selectedDraftReceiptId
        ? [...seriesData.versions].sort((a, b) => a.version - b.version)
        : [],
    [seriesData, selectedSeriesId, selectedDraftReceiptId],
  );

  const latestVersion = sortedVersions[sortedVersions.length - 1];

  const activeVersion = useMemo(() => {
    if (!sortedVersions.length) return undefined;
    return (
      sortedVersions.find((v) => v.versionId === activeVersionId) ??
      latestVersion
    );
  }, [sortedVersions, activeVersionId, latestVersion]);

  const firstPeakId =
    activeVersion?.preview.characterization?.peaks[0]?.id ?? null;
  useEffect(() => {
    setActivePeakId(firstPeakId);
  }, [activeVersion?.versionId, firstPeakId]);

  const compareVersion = useMemo(() => {
    if (sortedVersions.length < 2) return undefined;
    if (compareVersionId && compareVersionId !== activeVersion?.versionId) {
      const found = sortedVersions.find(
        (v) => v.versionId === compareVersionId,
      );
      if (found) return found;
    }
    return [...sortedVersions]
      .reverse()
      .find((v) => v.versionId !== activeVersion?.versionId);
  }, [sortedVersions, compareVersionId, activeVersion]);

  const canWrite = Boolean(
    listData?.canWrite && (seriesData?.canWrite ?? true),
  );

  const overlayGuard = useMemo(
    () => canOverlayCompare(compareVersion, activeVersion),
    [compareVersion, activeVersion],
  );

  const effectiveCompareMode: CompareMode =
    compareMode === 'overlay' && !overlayGuard.allowed
      ? 'side_by_side'
      : compareMode !== 'single' && !compareVersion
        ? 'single'
        : compareMode;

  useEffect(() => {
    if (!activeVersion) {
      setCheckedAnnotationIds([]);
      return;
    }
    const openIds = activeVersion.annotations
      .filter((a) => a.state !== 'addressed')
      .map((a) => a.id);
    setCheckedAnnotationIds(openIds);
  }, [activeVersion]);

  const selectedDraftReceipt = useMemo(
    () =>
      selectedDraftReceiptId
        ? (draftReceipts.find((r) => r.receiptId === selectedDraftReceiptId) ??
          history?.rows.find((r) => r.receiptId === selectedDraftReceiptId) ??
          null)
        : null,
    [draftReceipts, history, selectedDraftReceiptId],
  );
  const selectedPreviewKey = selectedDraftReceipt
    ? `${selectedDraftReceipt.receiptId}:${selectedDraftReceipt.candidateDigest}`
    : '';
  const previewUnavailable = unavailablePreviews.has(selectedPreviewKey);

  const rasterOnly = activeVersion && isRasterOnly(activeVersion);
  const safeRasterUrl = activeVersion && rasterUrl(activeVersion);
  const showRaster =
    rasterOnly ||
    Boolean(safeRasterUrl && rasterVersionId === activeVersion?.versionId);
  const canDrawOnCanvas = !showRaster || (rasterOnly && Boolean(safeRasterUrl));

  function rasterUrl(version: ScienceBundleVersionClient) {
    if (!version.preview.rasterObjectId) return undefined;
    const candidate = rasterUrlResolver?.(version);
    return isSafeSameOriginRasterUrl(candidate) ? candidate : undefined;
  }

  const handleLoadMore = async () => {
    if (!nextCursor || loadingMore) return;
    const action = beginActionController();
    setLoadingMore(true);
    try {
      const page = await cache.listBundles(
        action.requestScope,
        action.controller.signal,
        {
          ...(threadId ? { threadId } : {}),
          limit: 20,
          cursor: nextCursor,
        },
      );
      if (!action.isCurrent()) return;
      setBundles((prev) => {
        const seen = new Set(prev.map((item) => item.seriesId));
        return [
          ...prev,
          ...page.bundles.filter((item) => !seen.has(item.seriesId)),
        ];
      });
      setNextCursor(page.nextCursor);
    } catch (err) {
      if (action.isCurrent()) handleClientError(err);
    } finally {
      action.release();
      if (action.isCurrent()) setLoadingMore(false);
    }
  };

  const loadDraftPage = async (
    partition: 'warn' | 'blocked',
    cursor?: ScienceDraftCursor,
  ) => {
    if (loadingList || (partition === 'warn' ? loadingWarn : loadingHistory))
      return;
    const action = beginActionController();
    const setLoading =
      partition === 'warn' ? setLoadingWarn : setLoadingHistory;
    setLoading(true);
    try {
      const page = await cache.listBundles(
        action.requestScope,
        action.controller.signal,
        {
          threadId,
          partition,
          draftCursor: cursor,
          limit: 20,
        },
      );
      if (!action.isCurrent()) return;
      const append = (previous: ScienceDraftReceiptClient[]) => {
        const seen = new Set(previous.map((row) => row.receiptId));
        return [
          ...previous,
          ...page.draftReceipts.filter((row) => !seen.has(row.receiptId)),
        ];
      };
      if (partition === 'warn') {
        setDraftReceipts(append);
        setWarnCursor(page.nextDraftCursor ?? null);
      } else {
        setHistory((previous) => ({
          rows: append(previous?.rows ?? []),
          cursor: page.nextDraftCursor ?? null,
        }));
      }
    } catch (err) {
      if (action.isCurrent()) handleClientError(err);
    } finally {
      action.release();
      if (action.isCurrent()) setLoading(false);
    }
  };

  const refreshBoard = () => {
    abortAllActions();
    setLoadingMore(false);
    setLoadingWarn(false);
    setLoadingHistory(false);
    setReloadNonce((n) => n + 1);
  };

  const draftChip = (draft: ScienceDraftReceiptClient) => {
    const selected = selectedDraftReceiptId === draft.receiptId;
    return (
      <Button
        key={draft.receiptId}
        type="button"
        variant={selected ? 'primary' : 'outline'}
        size="sm"
        className={css.bundleChip}
        aria-pressed={selected}
        onClick={() => {
          followRequest.current = false;
          setSelectedDraftReceiptId(draft.receiptId);
          setComposerDraft(null);
        }}
      >
        {draft.citationVerdict === 'blocked' ? '已阻断：' : '待核验：'}
        {draft.preview?.fileName ?? draft.title}
      </Button>
    );
  };

  const openComposer = useCallback(
    (draft: ComposerDraftState, triggerElement?: HTMLElement | null) => {
      const activeEl =
        typeof document !== 'undefined' &&
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      composerReturnFocusRef.current = triggerElement ?? activeEl;
      setComposerError(null);
      setComposerDraft(draft);
    },
    [],
  );

  function renderRasterOnly(
    version: ScienceBundleVersionClient,
    canDraw: boolean,
  ) {
    const url = rasterUrl(version);
    return url ? (
      <ScienceRasterPlot
        key={`${version.versionId}:${url}:${reloadNonce}`}
        version={version}
        source={{ cache, scope: scopeRef.current, url }}
        canDraw={canDraw}
        drawTool={canDraw ? drawTool : 'browse'}
        selectedAnnotationId={selectedAnnotationId}
        onSelectAnnotation={setSelectedAnnotationId}
        onDraftAnchor={(anchor) => openComposer({ anchor, body: '' })}
      />
    ) : (
      <p role="status" className={css.emptyBody}>
        此静态图当前无法预览。
      </p>
    );
  }

  const openKeyboardFormComposer = () => {
    if (!activeVersion || !canWrite) return;
    const panelId = activeVersion.preview.panelId;
    const firstPeak = rasterOnly
      ? undefined
      : activeVersion.preview.characterization?.peaks[0];
    openComposer(
      {
        anchor: firstPeak
          ? {
              kind: 'peak',
              spectrumId: panelId,
              position: firstPeak.position,
              unit: defaultPeakUnit(activeVersion),
              peakId: firstPeak.id,
            }
          : { kind: 'rect', panelId, x0: 0.2, y0: 0.2, x1: 0.5, y1: 0.45 },
        body: '',
      },
      formTriggerRef.current,
    );
  };

  const closeComposerAndRestoreFocus = useCallback(() => {
    setComposerDraft(null);
    setComposerError(null);
    const target = composerReturnFocusRef.current ?? formTriggerRef.current;
    composerReturnFocusRef.current = null;
    if (target && target.isConnected) {
      target.focus();
    } else {
      formTriggerRef.current?.focus();
    }
  }, []);

  const handleSaveAnnotation = async () => {
    if (!activeVersion || !composerDraft || composerBusy) return;
    const parsedAnchor = ScienceAnnotationAnchorSchema.safeParse(
      composerDraft.anchor,
    );
    if (!parsedAnchor.success) {
      setComposerError('锚定坐标超出有效范围，请检查后重试。');
      return;
    }
    const body = composerDraft.body.trim();
    if (!body) {
      setComposerError('请输入修订意见内容。');
      return;
    }
    const action = beginActionController();
    setComposerBusy(true);
    setComposerError(null);
    try {
      const axisLabel = computePhysicalAxisLabel(
        parsedAnchor.data,
        activeVersion,
      );
      await cache.addAnnotation(
        action.requestScope,
        activeVersion.versionId,
        {
          checksum: activeVersion.checksum,
          anchor: parsedAnchor.data,
          body,
          ...(axisLabel ? { axisLabel } : {}),
        },
        action.controller.signal,
      );
      if (!action.isCurrent()) return;
      setComposerDraft(null);
      setStatusNotice({
        tone: 'neutral',
        title: '批注已保存',
        body: '可勾选需要修订的批注，点击底部按钮填入对话草稿。',
      });
      setReloadNonce((n) => n + 1);
    } catch (err) {
      if (!action.isCurrent()) return;
      if (
        err instanceof ScienceReviewBoardClientError &&
        (err.status === 401 ||
          err.status === 403 ||
          err.status === 404 ||
          err.accessLoss !== null)
      ) {
        handleClientError(err);
        return;
      }
      setComposerError(
        err instanceof Error ? err.message : '保存批注失败，请重试。',
      );
    } finally {
      action.release();
      if (action.isCurrent()) setComposerBusy(false);
    }
  };

  const handleMarkAddressed = async (annotation: ScienceAnnotationClient) => {
    if (
      !activeVersion ||
      !latestVersion ||
      latestVersion.version <= activeVersion.version ||
      !canWrite
    ) {
      return;
    }
    const action = beginActionController();
    setBusyAction(annotation.id);
    setStatusNotice(null);
    try {
      await cache.markAnnotationAddressed(
        action.requestScope,
        activeVersion.versionId,
        {
          annotationId: annotation.id,
          resultVersionId: latestVersion.versionId,
          resolution: `已在 v${latestVersion.version} 核对并解决`,
        },
        action.controller.signal,
      );
      if (!action.isCurrent()) return;
      setStatusNotice({
        tone: 'neutral',
        title: `已标记为 v${latestVersion.version} 解决`,
      });
      setReloadNonce((n) => n + 1);
    } catch (err) {
      if (action.isCurrent()) handleClientError(err);
    } finally {
      action.release();
      if (action.isCurrent()) setBusyAction(null);
    }
  };

  const handleInsertRevisionDraft = async () => {
    if (!activeVersion || checkedAnnotationIds.length === 0 || !canWrite)
      return;
    const action = beginActionController();
    setBusyAction('revision-draft');
    setStatusNotice(null);
    try {
      const draft = await cache.createRevisionDraft(
        action.requestScope,
        activeVersion.versionId,
        { annotationIds: checkedAnnotationIds },
        action.controller.signal,
      );
      if (!action.isCurrent()) return;
      if (onInsertDraft) {
        const result = await onInsertDraft(draft);
        if (!action.isCurrent()) return;
        setStatusNotice({
          tone: result.inserted ? 'neutral' : 'danger',
          title: result.inserted
            ? '已填入对话草稿（不会自动发送）'
            : '未能定位对话输入框',
          body:
            result.message ??
            (result.inserted
              ? `已携带 ${draft.annotationIds.length} 条锚定批注与摘要 ${shortDigest(draft.draftDigest)}，请人工确认后手动发送。`
              : '请先切回员工会话再重试填入草稿。'),
        });
      } else {
        setStatusNotice({
          tone: 'neutral',
          title: '已生成签名修订草稿（不会自动发送）',
          body: `包含 ${draft.annotationIds.length} 条批注，摘要 ${shortDigest(draft.draftDigest)}。`,
        });
      }
    } catch (err) {
      if (action.isCurrent()) handleClientError(err);
    } finally {
      action.release();
      if (action.isCurrent()) setBusyAction(null);
    }
  };

  const handleOverrideWarning = async (input: {
    receiptId: string;
    candidateDigest: string;
    warningIds: readonly string[];
    reason: string;
  }) => {
    const action = beginActionController();
    try {
      await cache.overrideCitationWarning(
        action.requestScope,
        input.receiptId,
        {
          candidateDigest: input.candidateDigest,
          warningIds: input.warningIds,
          reason: input.reason,
        },
        action.controller.signal,
      );
      if (!action.isCurrent()) return;
      setStatusNotice({
        tone: 'neutral',
        title: '已记录 L1 人工核验放行',
        body: '已刷新当前评审板回执状态。',
      });
      refreshBoard();
    } catch (err) {
      if (
        action.isCurrent() &&
        err instanceof ScienceReviewBoardClientError &&
        (err.status === 401 ||
          err.status === 403 ||
          err.status === 404 ||
          err.accessLoss !== null)
      ) {
        handleClientError(err);
      }
      throw err;
    } finally {
      action.release();
    }
  };

  const toggleAnnotationChecked = (id: string, checked: boolean) => {
    setCheckedAnnotationIds((prev) =>
      checked
        ? prev.includes(id)
          ? prev
          : [...prev, id]
        : prev.filter((item) => item !== id),
    );
  };

  const activeReceiptForPopover = selectedDraftReceipt
    ? {
        id: selectedDraftReceipt.receiptId,
        candidateDigest: selectedDraftReceipt.candidateDigest,
        citationVerdict: selectedDraftReceipt.citationVerdict,
        citationSummary: selectedDraftReceipt.citationSummary,
        override: selectedDraftReceipt.override,
      }
    : (activeVersion?.receipt ?? null);

  return (
    <div
      className={css.surface}
      data-slot="science-review-board"
      aria-label="科研评审板"
    >
      {/* Compact Header with L1 Citation Badge + Popover */}
      <header className={css.rbHead}>
        <div className={css.rbHeadLeft}>
          <h2 className={css.rbTitle}>科研评审板</h2>
          {activeVersion ? (
            <Badge tone="neutral">
              {manifestLabel(activeVersion.manifestType)}
            </Badge>
          ) : selectedDraftReceipt ? (
            <Badge
              tone={
                selectedDraftReceipt.citationVerdict === 'blocked'
                  ? 'danger'
                  : 'neutral'
              }
            >
              待审候选 · {manifestLabel(selectedDraftReceipt.manifestType)}
            </Badge>
          ) : null}
        </div>
        <div className={css.rbHeadRight}>
          <L1CitationPopover
            key={`${scopeKey}:${activeReceiptForPopover?.id ?? 'none'}`}
            receipt={activeReceiptForPopover}
            canWrite={canWrite}
            onOverrideWarning={handleOverrideWarning}
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="刷新科研评审板"
            icon={<IconRefreshOutlineRegular size={14} />}
            onClick={refreshBoard}
          />
        </div>
      </header>

      {listData && !loadingList ? (
        <div className={css.partitions}>
          <section aria-label="正式版">
            <div className={css.partitionLabel}>正式版</div>
            <div className={css.bundleStrip}>
              {bundles.map((item) => {
                const selected =
                  !selectedDraftReceiptId && selectedSeriesId === item.seriesId;
                return (
                  <Button
                    key={item.seriesId}
                    type="button"
                    variant={selected ? 'primary' : 'outline'}
                    size="sm"
                    className={css.bundleChip}
                    aria-pressed={selected}
                    onClick={() => {
                      followRequest.current = false;
                      setSelectedDraftReceiptId(null);
                      setSelectedSeriesId(item.seriesId);
                      setActiveVersionId(item.latestVersionId);
                      setComposerDraft(null);
                    }}
                  >
                    {item.title} · v{item.latestVersion}
                    {item.openAnnotationCount > 0
                      ? ` (${item.openAnnotationCount})`
                      : ''}
                  </Button>
                );
              })}
              {nextCursor ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={css.bundleChip}
                  disabled={loadingMore}
                  onClick={() => void handleLoadMore()}
                >
                  {loadingMore ? '加载中…' : '加载更多'}
                </Button>
              ) : null}
            </div>
          </section>
          <section aria-label="待核区">
            <div className={css.partitionLabel}>待核区</div>
            <div className={css.bundleStrip}>
              {draftReceipts.map(draftChip)}
              {warnCursor && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={css.bundleChip}
                  disabled={loadingWarn}
                  onClick={() => void loadDraftPage('warn', warnCursor)}
                >
                  {loadingWarn ? '加载中…' : '更多待核候选'}
                </Button>
              )}
            </div>
          </section>
          <details
            open={historyOpen}
            onToggle={(event) => {
              const open = event.currentTarget.open;
              setHistoryOpen(open);
              if (open && !history) void loadDraftPage('blocked');
            }}
          >
            <summary className={css.partitionLabel}>阻断历史</summary>
            <div className={css.bundleStrip}>
              {history?.rows.map(draftChip)}
              {loadingHistory ? (
                <span role="status">加载中…</span>
              ) : history?.cursor ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={css.bundleChip}
                  onClick={() =>
                    void loadDraftPage('blocked', history.cursor ?? undefined)
                  }
                >
                  更多阻断记录
                </Button>
              ) : history?.rows.length === 0 ? (
                <span>暂无阻断记录</span>
              ) : null}
            </div>
          </details>
        </div>
      ) : null}

      {/* Toolbar for Active Published Bundle */}
      {activeVersion && !selectedDraftReceipt ? (
        <div className={css.rbToolbar}>
          <div className={css.toolbarGroup} aria-label="版本选择">
            <span className={css.toolbarLabel}>版本</span>
            {sortedVersions.map((ver) => (
              <Button
                key={ver.versionId}
                type="button"
                variant={
                  ver.versionId === activeVersion.versionId
                    ? 'primary'
                    : 'outline'
                }
                size="sm"
                aria-pressed={ver.versionId === activeVersion.versionId}
                onClick={() => {
                  setActiveVersionId(ver.versionId);
                  setComposerDraft(null);
                }}
              >
                v{ver.version}
              </Button>
            ))}
          </div>

          <SegmentedControl
            id={modeControlId}
            label="评审对比模式"
            value={effectiveCompareMode}
            onChange={(next) => {
              setCompareMode(next);
              if (next !== 'single') setDrawTool('browse');
            }}
            options={[
              { value: 'single', label: '单版标注' },
              {
                value: 'side_by_side',
                label: '并排对比',
                disabled: !compareVersion,
                title: compareVersion
                  ? `对比 v${compareVersion.version} 与 v${activeVersion.version}`
                  : '仅有一个版本，暂无可对比版本',
              },
              {
                value: 'overlay',
                label: '叠图对比',
                disabled: !overlayGuard.allowed,
                title: overlayGuard.reason ?? '同坐标系叠图对比',
              },
            ]}
          />

          {effectiveCompareMode === 'single' && canWrite ? (
            <div className={css.toolbarGroup} aria-label="标注工具">
              <Button
                type="button"
                variant={drawTool === 'rect' ? 'primary' : 'outline'}
                size="sm"
                aria-pressed={drawTool === 'rect'}
                disabled={!canDrawOnCanvas}
                icon={<IconEditOutlineRegular size={14} />}
                onClick={() =>
                  setDrawTool((prev) => (prev === 'rect' ? 'browse' : 'rect'))
                }
              >
                矩形框选
              </Button>
              <Button
                type="button"
                variant={drawTool === 'ellipse' ? 'primary' : 'outline'}
                size="sm"
                aria-pressed={drawTool === 'ellipse'}
                disabled={!canDrawOnCanvas}
                icon={<IconEditOutlineRegular size={14} />}
                onClick={() =>
                  setDrawTool((prev) =>
                    prev === 'ellipse' ? 'browse' : 'ellipse',
                  )
                }
              >
                椭圆圈选
              </Button>
              <Button
                ref={formTriggerRef}
                type="button"
                variant="outline"
                size="sm"
                icon={<IconPlusOutlineRegular size={14} />}
                onClick={openKeyboardFormComposer}
              >
                坐标表单
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Scrollable Review Workspace */}
      <div className={css.rbScroll}>
        {boardError ? (
          <StatusNotice tone="danger">
            <div className={css.noticeContent}>
              <strong>科研评审板状态提示</strong>
              <span>{boardError}</span>
            </div>
          </StatusNotice>
        ) : null}

        {statusNotice ? (
          <StatusNotice tone={statusNotice.tone}>
            <div className={css.noticeContent}>
              <strong>{statusNotice.title}</strong>
              {statusNotice.body ? <span>{statusNotice.body}</span> : null}
            </div>
          </StatusNotice>
        ) : null}

        {loadingList ? (
          <div className={css.emptyState} role="status">
            <p className={css.emptyTitle}>正在加载科研产物…</p>
          </div>
        ) : selectedDraftReceipt ? (
          <>
            {selectedDraftReceipt.citationVerdict === 'warn' &&
            !selectedDraftReceipt.override ? (
              <div className={css.candidateBanner}>
                <StatusNotice tone="neutral">
                  待核验候选预览 · 未正式交付
                </StatusNotice>
              </div>
            ) : null}
            {selectedDraftReceipt.citationVerdict === 'warn' &&
            !selectedDraftReceipt.override &&
            canWrite ? (
              selectedDraftReceipt.preview && !previewUnavailable ? (
                <ScienceDraftPreview
                  key={selectedPreviewKey}
                  scope={scopeRef.current}
                  draft={selectedDraftReceipt}
                  cache={cache}
                  onError={handleClientError}
                />
              ) : (
                <p role="status" className={css.emptyBody}>
                  {previewUnavailable
                    ? '此候选文件当前无法预览。'
                    : '此回执没有可预览的候选文件。'}
                </p>
              )
            ) : null}
            <div className={css.draftBannerRow}>
              <StatusNotice
                tone={
                  selectedDraftReceipt.citationVerdict === 'blocked'
                    ? 'danger'
                    : 'neutral'
                }
              >
                <div className={css.noticeContent}>
                  <strong>
                    {selectedDraftReceipt.citationVerdict === 'blocked'
                      ? '候选产物已被 L1 引用闸门强制阻断（未生成正式版本）'
                      : selectedDraftReceipt.override
                        ? '候选产物已记录人工核验放行'
                        : '候选产物存在待人工核验的文献引用'}
                  </strong>
                  <span>
                    {selectedDraftReceipt.citationVerdict === 'blocked'
                      ? '包含撤稿或疑似捏造文献，系统禁止人工覆盖放行。请点击右上角 L1 徽标查看具体 DOI 明细，并在对话中要求模型替换引用。'
                      : selectedDraftReceipt.override
                        ? `已记录放行理由：${selectedDraftReceipt.override.reason}（点击右上角 L1 徽标可查看核验明细）。`
                        : '请点击右上角 L1 徽标核查待核验 DOI；确认真实无误后可提交人工放行理由。'}
                  </span>
                </div>
              </StatusNotice>
              <section className={css.provBox} aria-label="候选产物回执元数据">
                <div className={css.provHead}>
                  <h3 className={css.provTitle}>
                    {selectedDraftReceipt.title}
                  </h3>
                  <Badge tone="neutral">
                    {shortDigest(selectedDraftReceipt.candidateDigest)}
                  </Badge>
                </div>
                <div className={css.provKvGrid}>
                  <div className={css.provKv}>
                    <span className={css.provKey}>产物类型</span>
                    <span className={css.provVal}>
                      {manifestLabel(selectedDraftReceipt.manifestType)}
                    </span>
                  </div>
                  <div className={css.provKv}>
                    <span className={css.provKey}>行业包版本</span>
                    <span className={css.provVal}>
                      {MATERIALS_SCIENCE_PACK_ID}@
                      {selectedDraftReceipt.packVersion}
                    </span>
                  </div>
                  <div className={css.provKv}>
                    <span className={css.provKey}>生成时间</span>
                    <span className={css.provVal}>
                      {selectedDraftReceipt.createdAt}
                    </span>
                  </div>
                  <div className={css.provKv}>
                    <span className={css.provKey}>引用统计</span>
                    <span className={css.provVal}>
                      总计 {selectedDraftReceipt.citationSummary.total} · 通过{' '}
                      {selectedDraftReceipt.citationSummary.verified} · 待核验{' '}
                      {selectedDraftReceipt.citationSummary.warn} · 阻断{' '}
                      {selectedDraftReceipt.citationSummary.blocked}
                    </span>
                  </div>
                </div>
              </section>
            </div>
          </>
        ) : initialRequestId && followRequest.current ? (
          <p role="status" className={css.emptyBody}>
            该交付已不在待核区。
          </p>
        ) : loadingSeries ? (
          <div className={css.emptyState} role="status">
            <p className={css.emptyTitle}>正在读取版本序列与批注…</p>
          </div>
        ) : !activeVersion ? (
          <div className={css.emptyState}>
            <p className={css.emptyTitle}>当前员工暂无科研评审产物</p>
            <p className={css.emptyBody}>
              当材料科研员工输出论文图表、计算仿真收敛图或表征拟合谱图后，将自动归档到这里支持圈选批注、v1/v2
              对比与 L1 引用溯源。
            </p>
          </div>
        ) : (
          <>
            {/* Main Plot / Compare Shell */}
            <section className={css.plotShell} aria-label="科学可视化画布">
              <div className={css.plotShellBar}>
                <h3 className={css.plotTitle}>
                  {activeVersion.title} · v{activeVersion.version}
                </h3>
                <div className={css.toolbarGroup}>
                  {effectiveCompareMode === 'single' &&
                  canDrawOnCanvas &&
                  drawTool !== 'browse' ? (
                    <span className={css.plotHint}>
                      在{rasterOnly ? '静态图' : '图谱'}上拖拽创建
                      {drawTool === 'rect' ? '矩形' : '椭圆'}批注
                    </span>
                  ) : null}
                  {safeRasterUrl &&
                  !rasterOnly &&
                  effectiveCompareMode === 'single' ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setRasterVersionId(
                          showRaster ? null : activeVersion.versionId,
                        );
                        setDrawTool('browse');
                      }}
                    >
                      {showRaster ? '切回交互图谱' : '查看高分静态图'}
                    </Button>
                  ) : null}
                </div>
              </div>

              {effectiveCompareMode === 'side_by_side' && compareVersion ? (
                <div className={css.plotCompareGrid}>
                  {[compareVersion, activeVersion].map((ver) => (
                    <div key={ver.versionId} className={css.plotComparePane}>
                      <div className={css.plotCompareCap}>
                        <span>
                          v{ver.version}
                          {ver.changeSummary ? ` · ${ver.changeSummary}` : ''}
                        </span>
                        <span>{ver.annotations.length} 条批注</span>
                      </div>
                      {isRasterOnly(ver) ? (
                        renderRasterOnly(ver, false)
                      ) : ver.manifestType ===
                        'research-characterization-bundle' ? (
                        <ScienceCharacterizationPlot
                          version={ver}
                          drawTool="browse"
                          canDraw={false}
                          activePeakId={activePeakId}
                          onSelectPeak={setActivePeakId}
                          selectedAnnotationId={selectedAnnotationId}
                          onSelectAnnotation={setSelectedAnnotationId}
                          onDraftAnchor={() => {}}
                        />
                      ) : (
                        <ScienceCartesianPlot
                          version={ver}
                          drawTool="browse"
                          canDraw={false}
                          selectedAnnotationId={selectedAnnotationId}
                          onSelectAnnotation={setSelectedAnnotationId}
                          onDraftAnchor={() => {}}
                        />
                      )}
                    </div>
                  ))}
                </div>
              ) : rasterOnly ? (
                renderRasterOnly(activeVersion, canWrite)
              ) : showRaster && safeRasterUrl ? (
                <ScienceRasterImage
                  key={`${activeVersion.versionId}:${safeRasterUrl}:${reloadNonce}`}
                  title={activeVersion.title}
                  cache={cache}
                  scope={scopeRef.current}
                  url={safeRasterUrl}
                />
              ) : activeVersion.manifestType ===
                'research-characterization-bundle' ? (
                <ScienceCharacterizationPlot
                  version={activeVersion}
                  overlayVersion={
                    effectiveCompareMode === 'overlay'
                      ? compareVersion
                      : undefined
                  }
                  drawTool={
                    effectiveCompareMode === 'single' ? drawTool : 'browse'
                  }
                  canDraw={effectiveCompareMode === 'single' && canWrite}
                  activePeakId={activePeakId}
                  onSelectPeak={setActivePeakId}
                  selectedAnnotationId={selectedAnnotationId}
                  onSelectAnnotation={setSelectedAnnotationId}
                  onDraftAnchor={(anchor) => {
                    openComposer({ anchor, body: '' });
                  }}
                />
              ) : (
                <ScienceCartesianPlot
                  version={activeVersion}
                  overlayVersion={
                    effectiveCompareMode === 'overlay'
                      ? compareVersion
                      : undefined
                  }
                  drawTool={
                    effectiveCompareMode === 'single' ? drawTool : 'browse'
                  }
                  canDraw={effectiveCompareMode === 'single' && canWrite}
                  selectedAnnotationId={selectedAnnotationId}
                  onSelectAnnotation={setSelectedAnnotationId}
                  onDraftAnchor={(anchor) => {
                    openComposer({ anchor, body: '' });
                  }}
                />
              )}

              {!overlayGuard.allowed &&
              compareVersion &&
              effectiveCompareMode === 'side_by_side' ? (
                <div className={css.compareNotice}>
                  叠图保护：{overlayGuard.reason}
                </div>
              ) : null}

              {composerDraft ? (
                <DockedAnnotationComposer
                  version={activeVersion}
                  draft={composerDraft}
                  busy={composerBusy}
                  error={composerError}
                  onChange={setComposerDraft}
                  onSubmit={() => void handleSaveAnnotation()}
                  onCancel={closeComposerAndRestoreFocus}
                />
              ) : null}
            </section>

            {/* Interactive Peak Selector for Characterization Bundles */}
            {activeVersion.preview.characterization &&
            activeVersion.preview.characterization.peaks.length > 0 ? (
              <section className={css.provBox} aria-label="特征峰列表">
                <div className={css.provHead}>
                  <h3 className={css.provTitle}>特征峰位（点击高亮或标定）</h3>
                  {activePeakId && canWrite ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={(event) => {
                        const ch = activeVersion.preview.characterization;
                        const peak = ch?.peaks.find(
                          (p) => p.id === activePeakId,
                        );
                        if (!ch || !peak) return;
                        openComposer(
                          {
                            anchor: {
                              kind: 'peak',
                              spectrumId: activeVersion.preview.panelId,
                              position: peak.position,
                              unit: ch.xUnit,
                              peakId: peak.id,
                            },
                            body: '',
                          },
                          event.currentTarget,
                        );
                      }}
                    >
                      标定选中峰位
                    </Button>
                  ) : null}
                </div>
                <div className={css.peakList}>
                  {activeVersion.preview.characterization.peaks.map((peak) => (
                    <Button
                      key={peak.id}
                      type="button"
                      variant={peak.id === activePeakId ? 'primary' : 'outline'}
                      size="sm"
                      aria-pressed={peak.id === activePeakId}
                      onClick={() => setActivePeakId(peak.id)}
                    >
                      {peak.label} · {peak.position.toFixed(2)}
                      {peak.phase ? ` (${peak.phase})` : ''}
                    </Button>
                  ))}
                </div>
              </section>
            ) : null}

            {/* Provenance / Environment Lock / Input Script */}
            <BundleProvenancePanel version={activeVersion} />

            {/* Anchored Annotations List */}
            <section aria-label="锚定批注列表">
              <div className={css.sectionHead}>
                <h3 className={css.sectionTitle}>
                  锚定批注（{activeVersion.annotations.length}）
                </h3>
                {activeVersion.annotations.length > 0 ? (
                  <span className={css.plotHint}>
                    勾选批注后点击底部按钮填入对话草稿
                  </span>
                ) : null}
              </div>

              {activeVersion.annotations.length === 0 ? (
                <div className={css.emptyState}>
                  <p className={css.emptyBody}>
                    尚无批注。使用上方「矩形框选 / 椭圆圈选 /
                    坐标表单」在图谱上定位需要修订的区域。
                  </p>
                </div>
              ) : (
                <div className={css.annotList}>
                  {activeVersion.annotations.map((ann, idx) => {
                    const checked = checkedAnnotationIds.includes(ann.id);
                    const addressed = ann.state === 'addressed';
                    const canAddress =
                      !addressed &&
                      canWrite &&
                      Boolean(
                        latestVersion &&
                        latestVersion.version > activeVersion.version,
                      );
                    return (
                      <article
                        key={ann.id}
                        className={css.annotItem}
                        data-selected={
                          ann.id === selectedAnnotationId ? 'true' : 'false'
                        }
                        onClick={() => setSelectedAnnotationId(ann.id)}
                      >
                        <span
                          className={css.annotNum}
                          data-addressed={addressed ? 'true' : 'false'}
                        >
                          {idx + 1}
                        </span>
                        <div className={css.annotBody}>
                          <div className={css.annotMetaRow}>
                            <Checkbox
                              checked={checked}
                              disabled={!canWrite || addressed}
                              label={`选入修订草稿 #${idx + 1}`}
                              onChange={(next) =>
                                toggleAnnotationChecked(ann.id, next)
                              }
                            />
                            <Badge tone="neutral">
                              {addressed ? '已解决' : '待修订'}
                            </Badge>
                            <span className={css.annotCoords}>
                              {anchorSummary(ann.anchor)}
                            </span>
                          </div>
                          {ann.axisLabel ? (
                            <span className={css.l1DoiMeta}>
                              物理坐标：{ann.axisLabel}
                            </span>
                          ) : null}
                          <p className={css.annotText}>{ann.body}</p>
                          {ann.resolution ? (
                            <span className={css.l1DoiMeta}>
                              解决说明：{ann.resolution}
                            </span>
                          ) : null}
                          {canAddress && latestVersion ? (
                            <div className={css.annotActions}>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                icon={<IconChecklistOutlineRegular size={14} />}
                                disabled={busyAction === ann.id}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  void handleMarkAddressed(ann);
                                }}
                              >
                                {busyAction === ann.id
                                  ? '更新中…'
                                  : `确认已在 v${latestVersion.version} 解决`}
                              </Button>
                            </div>
                          ) : null}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        )}
      </div>

      {/* Sticky Footer: Option A Zero-Auto-Send Draft Insertion */}
      {activeVersion && !selectedDraftReceipt ? (
        <footer className={css.rbFooter}>
          <span className={css.footerSummary}>
            已选 {checkedAnnotationIds.length} /{' '}
            {activeVersion.annotations.length} 条批注 · v{activeVersion.version}
          </span>
          <Button
            type="button"
            variant="primary"
            size="sm"
            icon={<IconSendOutlineRegular size={14} />}
            disabled={
              !canWrite ||
              checkedAnnotationIds.length === 0 ||
              busyAction === 'revision-draft'
            }
            onClick={() => void handleInsertRevisionDraft()}
          >
            {busyAction === 'revision-draft'
              ? '生成草稿中…'
              : '填入对话草稿（零误发）'}
          </Button>
        </footer>
      ) : null}
    </div>
  );
}

function packScopeFromView(
  view: EmployeeAccountActiveRoot,
  loginSessionId: string | undefined,
): SciencePackClientScope {
  const { organizationId, workspaceId, personId, employeeInstanceId } =
    view.root.target;
  return {
    organizationId,
    workspaceId,
    personId,
    employeeInstanceId,
    loginSessionId,
  };
}

function boardScopeFromView(
  view: EmployeeAccountActiveRoot,
  loginSessionId: string | undefined,
): ScienceReviewBoardScope {
  const { organizationId, workspaceId, personId, employeeInstanceId } =
    view.root.target;
  return {
    organizationId,
    workspaceId,
    viewerId: personId,
    loginSessionId,
    employeeInstanceId,
  };
}

function sameActiveTarget(
  left: EmployeeAccountActiveRoot['root']['target'],
  right: EmployeeAccountActiveRoot['root']['target'],
): boolean {
  return (
    left.organizationId === right.organizationId &&
    left.workspaceId === right.workspaceId &&
    left.personId === right.personId &&
    left.employeeInstanceId === right.employeeInstanceId &&
    left.threadId === right.threadId
  );
}

/**
 * Registers the Science Review Board strictly via DSH public APIs:
 * - `sidebarRightTabs.register`
 * - `slots.register('sidebar.right.pane.tab')`
 * - `slots.register('conversation.input.dock')` (null capture for Option A draft insertion with zero auto-send)
 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    allriceScienceReviewPack: {
      useEnabled(sessionId: SessionIdOf, visible: boolean): boolean;
    };
  }
}

export function bindEmployeeScienceReviewBoard(
  ctx: Context,
  workbench: EmployeeAccountWorkbenchPort,
  selection: EmployeeAccountSelection,
) {
  const lifetime = new AbortController();
  const active = AbortSignal.any([workbench.signal, lifetime.signal]);
  const editors = new Map<SessionIdOf, InputDockActions>();
  const packListeners = new Set<() => void>();
  let packVersion = 0;
  let readAuthority: AbortSignal | undefined;
  // Successful reads live only in the shared, scope-bound pack cache.
  let packRead: AbortSignal | 'failed' | 'denied' | undefined;

  const notifyPackState = () => {
    packVersion += 1;
    for (const listener of packListeners) listener();
  };

  function activeViewForSession(
    sessionId: string,
  ): EmployeeAccountActiveRoot | null {
    const view = selection.getSnapshot();
    if (
      !view ||
      view.signal.aborted ||
      active.aborted ||
      view.root.target.nativeSessionId !== sessionId
    )
      return null;
    return view;
  }

  function syncScope() {
    packRead = undefined;
    const signal = workbench.queryReadAuthority?.();
    if (signal !== readAuthority) {
      readAuthority?.removeEventListener('abort', onAuthorityAbort);
      readAuthority = signal;
      signal?.addEventListener('abort', onAuthorityAbort, { once: true });
    }
    if (signal?.aborted) return onAuthorityAbort();
    const view = selection.getSnapshot();
    if (view && panelQueries?.isDenied(view.root.target))
      return onAuthorityAbort();
    if (!view || view.signal.aborted || active.aborted) {
      sharedScienceReviewBoardCache.switchScope(null);
      switchIndustryPackScope(null);
    } else {
      const bScope = boardScopeFromView(view, workbench.loginSessionId);
      const pScope = packScopeFromView(view, workbench.loginSessionId);
      sharedScienceReviewBoardCache.switchScope(
        scienceReviewBoardScopeKey(bScope),
      );
      switchIndustryPackScope(sciencePackScopeKey(pScope));
      const attempt = AbortSignal.any([active, view.signal]);
      packRead = attempt;
      void readScopedIndustryPacks(pScope, attempt)
        .then((res) => {
          if (attempt.aborted || packRead !== attempt) return;
          packRead = undefined;
          notifyPackState();
          if (
            !findEnabledSciencePack(
              res.packs,
              view.root.target.employeeInstanceId,
            )
          ) {
            sharedScienceReviewBoardCache.switchScope(null);
          }
        })
        .catch((error) => {
          if (attempt.aborted || packRead !== attempt) return;
          if (
            error instanceof VocationalSkillRequestError &&
            (error.panelAccessLoss || [401, 403, 404].includes(error.status))
          )
            return onAuthorityAbort();
          packRead = 'failed';
          notifyPackState();
        });
    }
    notifyPackState();
  }

  function onAuthorityAbort() {
    if (packRead === 'denied') return;
    packRead = 'denied';
    sharedScienceReviewBoardCache.switchScope(null);
    switchIndustryPackScope(null);
    notifyPackState();
  }

  function retryPackRead(
    sessionId: SessionIdOf,
    view: EmployeeAccountActiveRoot | null,
  ) {
    if (
      view &&
      packRead === 'failed' &&
      !readAuthority?.aborted &&
      activeViewForSession(sessionId) === view
    )
      syncScope();
  }

  function useSessionSciencePack(
    sessionId: SessionIdOf,
    active = true,
  ): {
    view: EmployeeAccountActiveRoot | null;
    status: 'loading' | 'failed' | 'disabled' | 'enabled';
  } {
    const tick = useSyncExternalStore(
      useCallback((listener: () => void) => {
        packListeners.add(listener);
        const offSel = selection.subscribe(listener);
        return () => {
          packListeners.delete(listener);
          offSel();
        };
      }, []),
      () => packVersion,
      () => 0,
    );
    void tick;
    const view = activeViewForSession(sessionId);
    const denied = readAuthority?.aborted || packRead === 'denied';
    const packScope =
      view && !denied
        ? packScopeFromView(view, workbench.loginSessionId)
        : undefined;
    const fresh = packScope && peekCachedIndustryPacks(packScope);
    const previous =
      !fresh && packScope && peekCachedIndustryPacks(packScope, true);
    const cached =
      fresh ??
      (previous &&
      view &&
      findEnabledSciencePack(
        previous.packs,
        view.root.target.employeeInstanceId,
      )
        ? previous
        : undefined);
    const loading = !cached && !denied && packRead !== 'failed';
    // The current grant's last pack result keeps the tab visible while
    // revalidating after the shared TTL.
    useEffect(() => {
      if (
        active &&
        view &&
        !fresh &&
        packRead === undefined &&
        activeViewForSession(sessionId) === view
      ) {
        syncScope();
      }
    }, [active, fresh, sessionId, view]);
    if (!view) return { view, status: 'loading' };
    if (!cached) return { view, status: loading ? 'loading' : 'failed' };
    const enabled = findEnabledSciencePack(
      cached.packs,
      view.root.target.employeeInstanceId,
    );
    return { view, status: enabled ? 'enabled' : 'disabled' };
  }

  const panelQueries = ctx.get?.('allriceWorkbenchQueries')?.document;
  ctx.provide?.('allriceScienceReviewPack', {
    useEnabled(sessionId, visible) {
      return useSessionSciencePack(sessionId, visible).status === 'enabled';
    },
  });

  ctx.inject(
    ['sidebarRightTabs', 'sidebarRight', 'conversation', 'sessions'],
    (native) => {
      active.addEventListener('abort', onAuthorityAbort, { once: true });
      const offSelection = selection.subscribe(syncScope);
      const offPanelAccess = panelQueries?.subscribeAccess(() => {
        const view = selection.getSnapshot();
        if (panelQueries.isDenied(view?.root.target ?? {})) onAuthorityAbort();
      });
      const offDirectory = workbench.subscribeDirectory(() => {
        sharedScienceReviewBoardCache.invalidate();
        invalidateIndustryPackCache();
        syncScope();
      });
      const offPackChanges = subscribeIndustryPackChanges(() => {
        sharedScienceReviewBoardCache.invalidate();
        invalidateIndustryPackCache();
        syncScope();
      }, active);
      syncScope();

      function CaptureInputActions({
        sessionId,
        inputActions,
      }: PropsRuntime<'conversation.input.dock'>) {
        useEffect(() => {
          editors.set(sessionId, inputActions);
          return () => {
            if (editors.get(sessionId) === inputActions) {
              editors.delete(sessionId);
            }
          };
        }, [sessionId, inputActions]);
        return null;
      }

      function ScienceRightPaneTab({
        sessionId,
        useTabInfo,
      }: PropsRuntime<'sidebar.right.pane.tab'>) {
        const { tab } = useTabInfo();
        const { view, status } = useSessionSciencePack(sessionId, tab.visible);
        // Retry only on open, never as a reaction to a failed response.
        useEffect(() => {
          if (tab.visible) retryPackRead(sessionId, view);
        }, [sessionId, tab.visible, view]);
        const parsed = parseScienceBundleResourceAddress(tab.contentId);
        const boardScope = useMemo(
          () =>
            view ? boardScopeFromView(view, workbench.loginSessionId) : null,
          [view],
        );
        const employeeInstanceId = boardScope?.employeeInstanceId;
        const workspaceId = boardScope?.workspaceId;
        const resolveRasterUrl = useCallback(
          (version: ScienceBundleVersionClient) =>
            employeeInstanceId && workspaceId
              ? buildScienceRasterUrl(
                  { employeeInstanceId, workspaceId },
                  version.preview.rasterObjectId,
                )
              : undefined,
          [employeeInstanceId, workspaceId],
        );

        const handleInsertDraft = useCallback(
          (draft: RevisionDraftClientResponse) => {
            const currentView = activeViewForSession(sessionId);
            if (
              !currentView ||
              !view ||
              !sameActiveTarget(currentView.root.target, view.root.target)
            ) {
              return {
                inserted: false,
                message: '当前会话或员工已切换，已取消填入草稿。',
              };
            }
            const binding = native.sessions.binding(sessionId);
            const inputController = binding
              ? native.conversation.input.for(binding.ctx)
              : undefined;
            const res = insertScienceRevisionDraftText(
              {
                inputActions: editors.get(sessionId),
                focusInput: () => inputController?.focus(),
                requestDraftInit: binding
                  ? (prompt) =>
                      native.conversation.input.requestDraftInitialization(
                        binding,
                        { prompt, clearPreviousDraft: false },
                      ) === 'applied'
                  : undefined,
              },
              draft.draftText,
            );
            return { inserted: res.inserted };
          },
          [sessionId, view],
        );

        const handleAccessLost = useCallback((reason: string | null) => {
          if (reason !== null) return onAuthorityAbort();
          sharedScienceReviewBoardCache.switchScope(null);
          notifyPackState();
        }, []);

        if (!tab.visible || parsed?.sessionId !== sessionId) return null;
        if (status === 'failed') {
          const canRetry = packRead === 'failed' && !readAuthority?.aborted;
          return (
            <div className={css.surface}>
              <div className={css.emptyState}>
                <StatusNotice tone="danger">
                  <div className={css.noticeContent}>
                    <strong>暂时无法读取材料科研能力包状态</strong>
                    <span>
                      {canRetry
                        ? '请重试加载，或关闭后重新打开评审板。'
                        : '请刷新页面，确认你仍有权访问此员工。'}
                    </span>
                  </div>
                </StatusNotice>
                {canRetry && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => retryPackRead(sessionId, view)}
                  >
                    重试加载
                  </Button>
                )}
              </div>
            </div>
          );
        }
        if (!view || status !== 'enabled' || !boardScope) {
          return (
            <div className={css.surface}>
              <div
                className={css.emptyState}
                role={status === 'loading' ? 'status' : undefined}
              >
                <p className={css.emptyTitle}>
                  {status === 'disabled'
                    ? '当前员工未启用材料科研能力包'
                    : '正在加载科研评审板…'}
                </p>
                {status === 'disabled' && (
                  <p className={css.emptyBody}>
                    启用材料科研行业包后，可在此审阅图表、计算仿真与表征谱图产物。
                  </p>
                )}
              </div>
            </div>
          );
        }

        return (
          <ScienceReviewBoardView
            scope={boardScope}
            cache={sharedScienceReviewBoardCache}
            threadId={view.root.target.threadId}
            initialSeriesId={parsed.requestId ? undefined : parsed.seriesId}
            initialVersionId={parsed.requestId ? undefined : parsed.versionId}
            initialRequestId={parsed?.requestId}
            navigationRevision={
              parsed.requestId || parsed.seriesId
                ? tab.navigation?.revision
                : undefined
            }
            deliveryTabId={tab.id}
            tabLifetime={tab.signal}
            rasterUrlResolver={resolveRasterUrl}
            onInsertDraft={handleInsertDraft}
            onAccessLost={handleAccessLost}
          />
        );
      }

      native.effect(() =>
        native.sidebarRightTabs.register({
          id: SCIENCE_REVIEW_BOARD_TAB,
          kind: SCIENCE_REVIEW_BOARD_TAB,
          patterns: ['dsh-resource://allrice-science-bundle/[\\s\\S]+'],
          priority: 'extension',
          title: () => '科研评审板',
        }),
      );

      native.slots.inject('sidebar.right.pane.tab', () =>
        native.slots.register(
          { name: 'sidebar.right.pane.tab', key: SCIENCE_REVIEW_BOARD_TAB },
          ScienceRightPaneTab,
        ),
      );

      native.slots.inject('conversation.input.dock', () =>
        native.slots.register(
          {
            name: 'conversation.input.dock',
            id: 'allrice-science-review-board.input-capture',
          },
          CaptureInputActions,
        ),
      );

      native.effect(() => () => {
        offSelection();
        offPanelAccess?.();
        offDirectory();
        offPackChanges();
        readAuthority?.removeEventListener('abort', onAuthorityAbort);
        editors.clear();
        lifetime.abort();
        active.removeEventListener('abort', onAuthorityAbort);
      });
    },
  );
}
