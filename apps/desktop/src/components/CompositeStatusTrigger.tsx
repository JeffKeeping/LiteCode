import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  BrandModelCoreIcon,
  BrandReasoningTierIcon,
} from './BrandIcons';
import type {
  ModelCatalogEntry,
  ProviderId,
  ProviderRouteConfig,
  ReasoningEffort,
} from '../types';

interface CompositeStatusTriggerProps {
  providers: ProviderRouteConfig[];
  activeProviderId: ProviderId | null;
  activeModelId: string | null;
  reasoningEffort: ReasoningEffort;
  onSelectModel: (providerId: ProviderId, modelId: string, nextEffort: ReasoningEffort) => void;
  onSelectEffort: (effort: ReasoningEffort) => void;
  onScanProvider: (providerId: ProviderId) => Promise<void>;
  onOpenModelSettings: () => void;
}

const POPOVER_EXIT_MS = 125;

function formatCompactContext(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '128K';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

interface HoveredModelInfo {
  providerId: ProviderId;
  providerLabel: string;
  model: ModelCatalogEntry;
}

export const CompositeStatusTrigger: React.FC<CompositeStatusTriggerProps> = ({
  providers,
  activeProviderId,
  activeModelId,
  reasoningEffort,
  onSelectModel,
  onSelectEffort,
  onScanProvider,
  onOpenModelSettings,
}) => {
  const { t, effortLabel } = useI18n();
  const [open, setOpen] = useState(false);
  const [rendered, setRendered] = useState(false);
  const [closing, setClosing] = useState(false);
  const [hoveredModel, setHoveredModel] = useState<HoveredModelInfo | null>(null);
  const [detailSide, setDetailSide] = useState<'right' | 'left'>('right');
  const [scanningId, setScanningId] = useState<ProviderId | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const mainPanelRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverLeaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const currentProvider = activeProviderId
    ? providers.find((p) => p.id === activeProviderId)
    : undefined;
  const currentModel =
    currentProvider && activeModelId
      ? currentProvider.models.find((m) => m.id === activeModelId)
      : undefined;

  const clearHoverLeave = useCallback(() => {
    if (hoverLeaveTimerRef.current) {
      clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
  }, []);

  const scheduleHoverClear = useCallback(() => {
    clearHoverLeave();
    hoverLeaveTimerRef.current = setTimeout(() => {
      hoverLeaveTimerRef.current = null;
      setHoveredModel(null);
    }, 120);
  }, [clearHoverLeave]);

  const computeDetailSide = useCallback(() => {
    const panel = mainPanelRef.current ?? wrapRef.current;
    if (!panel || typeof window === 'undefined') return;
    const rect = panel.getBoundingClientRect();
    const spaceRight = window.innerWidth - rect.right;
    setDetailSide(spaceRight >= 248 ? 'right' : 'left');
  }, []);

  const openPopover = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    clearHoverLeave();
    setClosing(false);
    setRendered(true);
    setOpen(true);
    if (currentProvider && currentModel) {
      setHoveredModel({
        providerId: currentProvider.id,
        providerLabel: currentProvider.label,
        model: currentModel,
      });
    } else {
      setHoveredModel(null);
    }
    requestAnimationFrame(computeDetailSide);
  };

  const closePopover = useCallback(() => {
    if (!open && !rendered) return;
    clearHoverLeave();
    setOpen(false);
    setClosing(true);
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setRendered(false);
      setClosing(false);
      setHoveredModel(null);
    }, POPOVER_EXIT_MS);
  }, [clearHoverLeave, open, rendered]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      if (hoverLeaveTimerRef.current) clearTimeout(hoverLeaveTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!rendered) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        closePopover();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closePopover();
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [rendered, closePopover]);

  const isConfigured = Boolean(currentProvider && currentModel);
  const effortText = effortLabel(reasoningEffort);

  const detailEfforts = useMemo<ReasoningEffort[]>(() => {
    if (!hoveredModel) return [];
    const list = hoveredModel.model.reasoningEfforts;
    if (Array.isArray(list) && list.length > 0) return list;
    return ['low', 'medium', 'high', 'max'];
  }, [hoveredModel]);

  const activeDetailEffort: ReasoningEffort | null = useMemo(() => {
    if (!hoveredModel) return null;
    const isSame =
      hoveredModel.providerId === activeProviderId && hoveredModel.model.id === activeModelId;
    return isSame ? reasoningEffort : hoveredModel.model.defaultEffort;
  }, [activeModelId, activeProviderId, hoveredModel, reasoningEffort]);

  return (
    <div className="composite-trigger-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`model-trigger-inline ${open ? 'open' : ''} ${!isConfigured ? 'placeholder' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? closePopover() : openPopover())}
      >
        {isConfigured ? (
          <>
            <span className="composite-model-name">{currentModel!.name}</span>
            <span className="composite-blue-flag">{effortText}</span>
          </>
        ) : (
          <span>{t('selectModelPlaceholder')}</span>
        )}
        <ChevronDown
          size={13}
          strokeWidth={1.6}
          className={`caret-rotate ${open ? 'inverted' : ''}`}
        />
      </button>

      {rendered && (
        <div
          ref={mainPanelRef}
          className="cascading-root-popover model-flyout-main"
          data-state={closing ? 'closing' : 'open'}
          style={{ left: 'auto', right: 0 }}
          role="menu"
          onMouseLeave={scheduleHoverClear}
          onMouseEnter={clearHoverLeave}
        >
          {providers.length === 0 ? (
            <div style={{ padding: '10px 8px', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <span className="muted-note">{t('noConfiguredModels')}</span>
              <button
                type="button"
                className="btn-pill-primary"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                }}
                onClick={() => {
                  closePopover();
                  onOpenModelSettings();
                }}
              >
                <Plus size={13} strokeWidth={1.8} />
                <span>{t('addModelInSettings')}</span>
              </button>
            </div>
          ) : (
            <>
              <div className="model-flyout-scroll">
                {providers.map((provider, pIdx) => (
                  <React.Fragment key={provider.id}>
                    {pIdx > 0 && <div className="popover-divider" />}
                    <div className="submenu-section-header">
                      <span>{provider.label}</span>
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ width: 20, height: 20 }}
                        title={t('scanModels')}
                        disabled={scanningId === provider.id}
                        onClick={async (e) => {
                          e.stopPropagation();
                          setScanningId(provider.id);
                          try {
                            await onScanProvider(provider.id);
                          } finally {
                            setScanningId(null);
                          }
                        }}
                      >
                        <RefreshCw size={11} strokeWidth={1.6} />
                      </button>
                    </div>
                    {provider.models.map((m) => {
                      const isSelected =
                        provider.id === activeProviderId && m.id === activeModelId;
                      const isHovered =
                        hoveredModel?.providerId === provider.id &&
                        hoveredModel?.model.id === m.id;
                      return (
                        <button
                          key={`${provider.id}:${m.id}`}
                          type="button"
                          className={`popover-item model-flyout-row ${isHovered ? 'hovered' : ''} ${isSelected ? 'selected' : ''}`}
                          onMouseEnter={() => {
                            clearHoverLeave();
                            computeDetailSide();
                            setHoveredModel({
                              providerId: provider.id,
                              providerLabel: provider.label,
                              model: m,
                            });
                          }}
                          onClick={() => {
                            const nextEffort = m.reasoningEfforts.includes(reasoningEffort)
                              ? reasoningEffort
                              : m.defaultEffort;
                            onSelectModel(provider.id, m.id, nextEffort);
                            closePopover();
                          }}
                        >
                          <span className="popover-item-left">
                            <span
                              style={{
                                display: 'inline-flex',
                                color: isSelected
                                  ? 'var(--brand-primary)'
                                  : 'var(--text-secondary)',
                              }}
                            >
                              <BrandModelCoreIcon size={14} strokeWidth={1.65} />
                            </span>
                            <span className="model-flyout-name">{m.name}</span>
                          </span>
                          <span className="popover-item-right">
                            <span className="model-flyout-ctx">
                              {formatCompactContext(m.contextWindow)}
                            </span>
                            {isSelected && (
                              <Check
                                size={14}
                                strokeWidth={2.2}
                                style={{ color: 'var(--brand-primary)' }}
                              />
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </React.Fragment>
                ))}
              </div>

              <div className="popover-divider" />
              <button
                type="button"
                className="popover-item"
                onMouseEnter={scheduleHoverClear}
                onClick={() => {
                  closePopover();
                  onOpenModelSettings();
                }}
              >
                <span className="popover-item-left">
                  <Plus size={13.5} strokeWidth={1.7} />
                  <span>{t('addModelInSettings')}</span>
                </span>
              </button>
            </>
          )}

          {/* Round-22 Section 2: Secondary Cascading Detail Flyout Card (120ms hover safe-triangle) */}
          {hoveredModel && !closing && (
            <div
              key={`${hoveredModel.providerId}:${hoveredModel.model.id}`}
              className={`model-flyout-detail side-${detailSide}`}
              role="region"
              aria-label={hoveredModel.model.name}
              onMouseEnter={clearHoverLeave}
              onMouseLeave={scheduleHoverClear}
            >
              <div className="model-flyout-detail-head">
                <span className="model-flyout-detail-name">{hoveredModel.model.name}</span>
                <span className="model-flyout-detail-provider">
                  {hoveredModel.providerLabel}
                </span>
              </div>
              <div className="model-flyout-detail-caps">
                <span className="model-cap-tag">
                  {t('modelFlyoutContextLabel')} {formatCompactContext(hoveredModel.model.contextWindow)}
                </span>
                <span className="model-cap-tag">{t('modelFlyoutTextTag')}</span>
                {hoveredModel.model.supportsVision && (
                  <span className="model-cap-tag accent">{t('modelFlyoutVisionTag')}</span>
                )}
                {hoveredModel.model.supportsVideo && (
                  <span className="model-cap-tag accent">{t('modelFlyoutVideoTag')}</span>
                )}
              </div>

              <div className="model-flyout-effort-section">
                <div className="model-flyout-effort-label">
                  <BrandReasoningTierIcon size={12.5} strokeWidth={1.7} />
                  <span>{t('modelFlyoutEffortTitle')}</span>
                </div>
                <div className="effort-segmented-track" role="radiogroup">
                  {detailEfforts.map((tier) => {
                    const isPicked = activeDetailEffort === tier;
                    return (
                      <button
                        key={tier}
                        type="button"
                        role="radio"
                        aria-checked={isPicked}
                        className={`effort-seg-btn ${isPicked ? 'active' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          const isSame =
                            hoveredModel.providerId === activeProviderId &&
                            hoveredModel.model.id === activeModelId;
                          if (isSame) {
                            onSelectEffort(tier);
                          } else {
                            onSelectModel(hoveredModel.providerId, hoveredModel.model.id, tier);
                          }
                          closePopover();
                        }}
                      >
                        {effortLabel(tier)}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
