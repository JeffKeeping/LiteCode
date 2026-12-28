import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { BrandReasoningTierIcon } from './BrandIcons';
import { VendorBrandIcon } from './VendorBrandIcon';
import { useActivePopover, usePresence } from './Presence';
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
  alignTopPx: number;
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
  const { open, setOpen, toggle } = useActivePopover('model-selector');
  const mainPresence = usePresence(open, 130);

  // Round-23 Item 1: Strictly initialize hoveredModel to `null` — NEVER open subcard on initial click!
  const [hoveredModel, setHoveredModel] = useState<HoveredModelInfo | null>(null);
  const lastHoveredRef = useRef<HoveredModelInfo | null>(null);
  const [detailSide, setDetailSide] = useState<'right' | 'left'>('right');
  const [scanningId, setScanningId] = useState<ProviderId | null>(null);

  const wrapRef = useRef<HTMLDivElement>(null);
  const mainPanelRef = useRef<HTMLDivElement>(null);
  const hoverEnterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverLeaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  if (hoveredModel) {
    lastHoveredRef.current = hoveredModel;
  }

  const subcardOpen = open && hoveredModel !== null;
  const subcardPresence = usePresence(subcardOpen, 120);
  const displayedSubcard = hoveredModel ?? lastHoveredRef.current;

  const currentProvider = activeProviderId
    ? providers.find((p) => p.id === activeProviderId)
    : undefined;
  const currentModel =
    currentProvider && activeModelId
      ? currentProvider.models.find((m) => m.id === activeModelId)
      : undefined;

  const clearHoverTimers = useCallback(() => {
    if (hoverEnterTimerRef.current) {
      clearTimeout(hoverEnterTimerRef.current);
      hoverEnterTimerRef.current = null;
    }
    if (hoverLeaveTimerRef.current) {
      clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
  }, []);

  const scheduleHoverClear = useCallback(() => {
    if (hoverEnterTimerRef.current) {
      clearTimeout(hoverEnterTimerRef.current);
      hoverEnterTimerRef.current = null;
    }
    if (hoverLeaveTimerRef.current) {
      clearTimeout(hoverLeaveTimerRef.current);
    }
    hoverLeaveTimerRef.current = setTimeout(() => {
      hoverLeaveTimerRef.current = null;
      setHoveredModel(null);
    }, 120);
  }, []);

  const computeDetailSide = useCallback(() => {
    const panel = mainPanelRef.current ?? wrapRef.current;
    if (!panel || typeof window === 'undefined') return;
    const rect = panel.getBoundingClientRect();
    const spaceRight = window.innerWidth - rect.right;
    setDetailSide(spaceRight >= 252 ? 'right' : 'left');
  }, []);

  // Reset hovered model cleanly whenever the popover closes
  useEffect(() => {
    if (!open) {
      clearHoverTimers();
      setHoveredModel(null);
    }
  }, [open, clearHoverTimers]);

  useEffect(() => {
    return () => clearHoverTimers();
  }, [clearHoverTimers]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, setOpen]);

  const isConfigured = Boolean(currentProvider && currentModel);
  const effortText = effortLabel(reasoningEffort);

  const detailEfforts = useMemo<ReasoningEffort[]>(() => {
    if (!displayedSubcard) return [];
    const list = displayedSubcard.model.reasoningEfforts;
    if (Array.isArray(list) && list.length > 0) return list;
    return ['low', 'medium', 'high', 'max'];
  }, [displayedSubcard]);

  const activeDetailEffort: ReasoningEffort | null = useMemo(() => {
    if (!displayedSubcard) return null;
    const isSame =
      displayedSubcard.providerId === activeProviderId &&
      displayedSubcard.model.id === activeModelId;
    return isSame ? reasoningEffort : displayedSubcard.model.defaultEffort;
  }, [activeModelId, activeProviderId, displayedSubcard, reasoningEffort]);

  const handleRowMouseEnter = (
    e: React.MouseEvent<HTMLButtonElement>,
    provider: ProviderRouteConfig,
    model: ModelCatalogEntry
  ) => {
    if (hoverLeaveTimerRef.current) {
      clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
    const rowEl = e.currentTarget;
    const panelEl = mainPanelRef.current;
    let alignTopPx = 0;
    if (panelEl) {
      const pRect = panelEl.getBoundingClientRect();
      const rRect = rowEl.getBoundingClientRect();
      // Keep subcard aligned with the hovered row while clamping cleanly within panel height
      const rawTop = rRect.top - pRect.top - 8;
      const maxTop = Math.max(0, pRect.height - 148);
      alignTopPx = Math.max(0, Math.min(maxTop, rawTop));
    }
    if (hoverEnterTimerRef.current) clearTimeout(hoverEnterTimerRef.current);
    hoverEnterTimerRef.current = setTimeout(() => {
      hoverEnterTimerRef.current = null;
      computeDetailSide();
      setHoveredModel({
        providerId: provider.id,
        providerLabel: provider.label,
        model,
        alignTopPx,
      });
    }, 50);
  };

  return (
    <div className="composite-trigger-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`model-trigger-inline ${open ? 'open' : ''} ${!isConfigured ? 'placeholder' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => toggle()}
      >
        {isConfigured ? (
          <>
            <VendorBrandIcon
              modelId={currentModel!.id}
              modelName={currentModel!.name}
              size={14}
              className="model-trigger-vendor-icon"
            />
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

      {mainPresence.present && (
        <div
          ref={mainPanelRef}
          className="cascading-root-popover model-flyout-main"
          data-state={mainPresence.state}
          onAnimationEnd={mainPresence.onAnimationEnd}
          style={{ left: 'auto', right: 0 }}
          role="menu"
          onMouseLeave={scheduleHoverClear}
          onMouseEnter={() => {
            if (hoverLeaveTimerRef.current) {
              clearTimeout(hoverLeaveTimerRef.current);
              hoverLeaveTimerRef.current = null;
            }
          }}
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
                  setOpen(false);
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
                          onMouseEnter={(e) => handleRowMouseEnter(e, provider, m)}
                          onClick={() => {
                            const nextEffort = m.reasoningEfforts.includes(reasoningEffort)
                              ? reasoningEffort
                              : m.defaultEffort;
                            onSelectModel(provider.id, m.id, nextEffort);
                            setOpen(false);
                          }}
                        >
                          <span className="popover-item-left">
                            <VendorBrandIcon
                              modelId={m.id}
                              modelName={m.name}
                              size={14}
                              className={isSelected ? 'active' : undefined}
                            />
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
                  setOpen(false);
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

          {/* Round-23 Item 1 & 6: Presence-driven Cascading Detail Subcard (only after genuine row hover!) */}
          {subcardPresence.present && displayedSubcard && (
            <div
              className={`model-flyout-detail side-${detailSide}`}
              data-state={subcardPresence.state}
              onAnimationEnd={subcardPresence.onAnimationEnd}
              style={{ top: displayedSubcard.alignTopPx, bottom: 'auto' }}
              role="region"
              aria-label={displayedSubcard.model.name}
              onMouseEnter={() => {
                if (hoverLeaveTimerRef.current) {
                  clearTimeout(hoverLeaveTimerRef.current);
                  hoverLeaveTimerRef.current = null;
                }
              }}
              onMouseLeave={scheduleHoverClear}
            >
              <div className="model-flyout-detail-head">
                <span className="model-flyout-detail-name">{displayedSubcard.model.name}</span>
                <span className="model-flyout-detail-provider">
                  {displayedSubcard.providerLabel}
                </span>
              </div>
              <div className="model-flyout-detail-caps">
                <span className="model-cap-tag">
                  {t('modelFlyoutContextLabel')}{' '}
                  {formatCompactContext(displayedSubcard.model.contextWindow)}
                </span>
                <span className="model-cap-tag">{t('modelFlyoutTextTag')}</span>
                {displayedSubcard.model.supportsVision && (
                  <span className="model-cap-tag accent">{t('modelFlyoutVisionTag')}</span>
                )}
                {displayedSubcard.model.supportsVideo && (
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
                            displayedSubcard.providerId === activeProviderId &&
                            displayedSubcard.model.id === activeModelId;
                          if (isSame) {
                            onSelectEffort(tier);
                          } else {
                            onSelectModel(
                              displayedSubcard.providerId,
                              displayedSubcard.model.id,
                              tier
                            );
                          }
                          setOpen(false);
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
