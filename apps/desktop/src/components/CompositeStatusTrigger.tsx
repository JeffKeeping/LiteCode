import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { BrandReasoningTierIcon } from './BrandIcons';
import { VendorBrandIcon } from './VendorBrandIcon';
import { useActivePopover, usePresence } from './Presence';
import {
  computeClampedPopoverPosition,
  resolveCanvasBoundaryLeft,
  type ClampedPopoverPosition,
} from '../utils/popoverPosition';
import {
  buildContextWindowPresets,
  computeCascadingSideCardPosition,
  formatCompactContextWindow,
  isContextPresetActive,
  resolveModelMaxContextWindow,
  type SidePopoverPosition,
} from '../utils/contextWindowPresets';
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
  onSelectContextWindow: (providerId: ProviderId, modelId: string, contextWindow: number) => void;
  onScanProvider: (providerId: ProviderId) => Promise<void>;
  onOpenModelSettings: () => void;
}

interface HoveredModelInfo {
  providerId: ProviderId;
  providerLabel: string;
  modelId: string;
  rowTopViewport: number;
}

export const CompositeStatusTrigger: React.FC<CompositeStatusTriggerProps> = ({
  providers,
  activeProviderId,
  activeModelId,
  reasoningEffort,
  onSelectModel,
  onSelectEffort,
  onSelectContextWindow,
  onScanProvider,
  onOpenModelSettings,
}) => {
  const { t, effortLabel } = useI18n();
  const { open, setOpen, toggle } = useActivePopover('model-selector');
  const mainPresence = usePresence(open, 130);

  // Round-23 Item 1: Strictly initialize hoveredModel to `null` — NEVER open subcard on initial click!
  const [hoveredModel, setHoveredModel] = useState<HoveredModelInfo | null>(null);
  const lastHoveredRef = useRef<HoveredModelInfo | null>(null);
  const [ctxMenuOpen, setCtxMenuOpen] = useState(false);
  const [scanningId, setScanningId] = useState<ProviderId | null>(null);

  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const mainPanelRef = useRef<HTMLDivElement>(null);
  const detailCardRef = useRef<HTMLDivElement>(null);
  const ctxTriggerRef = useRef<HTMLButtonElement>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  const hoverEnterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverLeaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ctxHoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [flyoutPos, setFlyoutPos] = useState<ClampedPopoverPosition | null>(null);
  const [detailPos, setDetailPos] = useState<SidePopoverPosition | null>(null);
  const [ctxMenuPos, setCtxMenuPos] = useState<SidePopoverPosition | null>(null);

  if (hoveredModel) {
    lastHoveredRef.current = hoveredModel;
  }

  const subcardOpen = open && hoveredModel !== null;
  const subcardPresence = usePresence(subcardOpen, 120);
  const ctxMenuPresence = usePresence(subcardOpen && ctxMenuOpen, 110);
  const displayedRef = hoveredModel ?? lastHoveredRef.current;

  // Always resolve the freshest model object from live `providers` prop so context edits reflect instantaneously!
  const displayedSubcard = useMemo(() => {
    if (!displayedRef) return null;
    const prov = providers.find((p) => p.id === displayedRef.providerId);
    const mod = prov?.models.find((m) => m.id === displayedRef.modelId);
    if (!prov || !mod) return null;
    return {
      providerId: prov.id,
      providerLabel: prov.label,
      model: mod,
      rowTopViewport: displayedRef.rowTopViewport,
    };
  }, [displayedRef, providers]);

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
    if (ctxHoverCloseTimerRef.current) {
      clearTimeout(ctxHoverCloseTimerRef.current);
      ctxHoverCloseTimerRef.current = null;
    }
  }, []);

  const cancelLeaveTimers = useCallback(() => {
    if (hoverLeaveTimerRef.current) {
      clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
    if (ctxHoverCloseTimerRef.current) {
      clearTimeout(ctxHoverCloseTimerRef.current);
      ctxHoverCloseTimerRef.current = null;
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
      setCtxMenuOpen(false);
      setHoveredModel(null);
    }, 140);
  }, []);

  const scheduleCtxMenuClose = useCallback(() => {
    if (ctxHoverCloseTimerRef.current) {
      clearTimeout(ctxHoverCloseTimerRef.current);
    }
    ctxHoverCloseTimerRef.current = setTimeout(() => {
      ctxHoverCloseTimerRef.current = null;
      setCtxMenuOpen(false);
    }, 120);
  }, []);

  // Reset hovered model & context submenu cleanly whenever the popover closes
  useEffect(() => {
    if (!open) {
      clearHoverTimers();
      setCtxMenuOpen(false);
      setHoveredModel(null);
    }
  }, [open, clearHoverTimers]);

  useEffect(() => {
    return () => clearHoverTimers();
  }, [clearHoverTimers]);

  const updateFlyoutPosition = useCallback(() => {
    const anchor = triggerRef.current ?? wrapRef.current;
    if (!anchor || typeof window === 'undefined') return;
    const rect = anchor.getBoundingClientRect();
    const measuredW = mainPanelRef.current?.offsetWidth || 268;
    const measuredH = mainPanelRef.current?.offsetHeight || 280;
    setFlyoutPos(
      computeClampedPopoverPosition({
        anchorRect: rect,
        popoverWidth: measuredW,
        popoverHeight: measuredH,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        boundaryLeft: resolveCanvasBoundaryLeft(anchor),
        align: 'end',
        gap: 8,
        padding: 12,
      })
    );
  }, []);

  const updateDetailPosition = useCallback(() => {
    const panel = mainPanelRef.current;
    if (!panel || !displayedSubcard || typeof window === 'undefined') return;
    const panelRect = panel.getBoundingClientRect();
    const cardW = detailCardRef.current?.offsetWidth || 244;
    const cardH = detailCardRef.current?.offsetHeight || 204;
    setDetailPos(
      computeCascadingSideCardPosition({
        anchorRect: panelRect,
        preferredTop: displayedSubcard.rowTopViewport - 12,
        cardWidth: cardW,
        cardHeight: cardH,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        preferredSide: 'right',
        gap: 8,
        padding: 12,
      })
    );
  }, [displayedSubcard]);

  const updateCtxMenuPosition = useCallback(() => {
    const rowEl = ctxTriggerRef.current;
    const detailEl = detailCardRef.current;
    if (!rowEl || !detailEl || typeof window === 'undefined') return;
    const rowRect = rowEl.getBoundingClientRect();
    const detailRect = detailEl.getBoundingClientRect();
    const menuW = ctxMenuRef.current?.offsetWidth || 124;
    const menuH = ctxMenuRef.current?.offsetHeight || 116;
    setCtxMenuPos(
      computeCascadingSideCardPosition({
        anchorRect: {
          left: detailRect.left,
          right: detailRect.right,
          top: rowRect.top,
          bottom: rowRect.bottom,
          width: detailRect.width,
          height: rowRect.height,
        },
        preferredTop: rowRect.top - 6,
        cardWidth: menuW,
        cardHeight: menuH,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        preferredSide: detailPos?.side ?? 'right',
        gap: 6,
        padding: 12,
      })
    );
  }, [detailPos?.side]);

  useLayoutEffect(() => {
    if (!mainPresence.present) return;
    updateFlyoutPosition();
    const rafId = requestAnimationFrame(updateFlyoutPosition);
    const onReposition = () => {
      updateFlyoutPosition();
      updateDetailPosition();
      updateCtxMenuPosition();
    };
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    const canvas = (triggerRef.current ?? wrapRef.current)?.closest('.canvas-area') as HTMLElement | null;
    const ro =
      typeof ResizeObserver !== 'undefined' && canvas
        ? new ResizeObserver(onReposition)
        : null;
    if (ro && canvas) ro.observe(canvas);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
      ro?.disconnect();
    };
  }, [mainPresence.present, open, updateFlyoutPosition, updateDetailPosition, updateCtxMenuPosition]);

  useLayoutEffect(() => {
    if (!subcardPresence.present || !displayedSubcard) return;
    updateDetailPosition();
    const rafId = requestAnimationFrame(updateDetailPosition);
    return () => cancelAnimationFrame(rafId);
  }, [subcardPresence.present, displayedSubcard, flyoutPos, updateDetailPosition]);

  useLayoutEffect(() => {
    if (!ctxMenuPresence.present) return;
    updateCtxMenuPosition();
    const rafId = requestAnimationFrame(updateCtxMenuPosition);
    return () => cancelAnimationFrame(rafId);
  }, [ctxMenuPresence.present, detailPos, updateCtxMenuPosition]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        wrapRef.current &&
        !wrapRef.current.contains(target) &&
        (!mainPanelRef.current || !mainPanelRef.current.contains(target)) &&
        (!detailCardRef.current || !detailCardRef.current.contains(target)) &&
        (!ctxMenuRef.current || !ctxMenuRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (ctxMenuOpen) {
          setCtxMenuOpen(false);
        } else {
          setOpen(false);
        }
      }
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, ctxMenuOpen, setOpen]);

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

  const detailContextPresets = useMemo(() => {
    if (!displayedSubcard) return [];
    const maxCtx = resolveModelMaxContextWindow(displayedSubcard.model);
    return buildContextWindowPresets(maxCtx, displayedSubcard.model.contextWindow);
  }, [displayedSubcard]);

  const handleRowMouseEnter = (
    e: React.MouseEvent<HTMLButtonElement>,
    provider: ProviderRouteConfig,
    model: ModelCatalogEntry
  ) => {
    cancelLeaveTimers();
    const rowRect = e.currentTarget.getBoundingClientRect();
    const sameRow =
      hoveredModel?.providerId === provider.id && hoveredModel?.modelId === model.id;
    if (!sameRow) {
      setCtxMenuOpen(false);
    }
    if (hoverEnterTimerRef.current) clearTimeout(hoverEnterTimerRef.current);
    hoverEnterTimerRef.current = setTimeout(() => {
      hoverEnterTimerRef.current = null;
      setHoveredModel({
        providerId: provider.id,
        providerLabel: provider.label,
        modelId: model.id,
        rowTopViewport: rowRect.top,
      });
    }, 50);
  };

  return (
    <div className="composite-trigger-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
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

      {mainPresence.present &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={mainPanelRef}
            className="cascading-root-popover model-flyout-main composer-popover-portal"
            data-state={mainPresence.state}
            onAnimationEnd={mainPresence.onAnimationEnd}
            style={{
              position: 'fixed',
              left: flyoutPos?.left ?? 12,
              ...(flyoutPos?.placement === 'bottom'
                ? { top: flyoutPos.top, bottom: 'auto' }
                : { bottom: flyoutPos?.bottom ?? 72, top: 'auto' }),
              right: 'auto',
              zIndex: 1200,
              visibility: flyoutPos ? 'visible' : 'hidden',
            }}
            role="menu"
            onMouseLeave={scheduleHoverClear}
            onMouseEnter={cancelLeaveTimers}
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
                          hoveredModel?.modelId === m.id;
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
                                {formatCompactContextWindow(m.contextWindow)}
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
          </div>,
          document.body
        )}

      {/* Round-37 Item 3: Portaled Model Detail Card with anti-overflow flip & cascading Context Window row */}
      {subcardPresence.present &&
        displayedSubcard &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={detailCardRef}
            className={`model-flyout-detail portal-side-card side-${detailPos?.side ?? 'right'}`}
            data-state={subcardPresence.state}
            onAnimationEnd={subcardPresence.onAnimationEnd}
            style={{
              position: 'fixed',
              left: detailPos?.left ?? 12,
              top: detailPos?.top ?? 12,
              bottom: 'auto',
              right: 'auto',
              zIndex: 1210,
              visibility: detailPos ? 'visible' : 'hidden',
            }}
            role="region"
            aria-label={displayedSubcard.model.name}
            onMouseEnter={cancelLeaveTimers}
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
                {formatCompactContextWindow(displayedSubcard.model.contextWindow)}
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

            {/* Round-37 Item 3: Bottom Context Window cascading selector row */}
            <div className="model-detail-ctx-section">
              <button
                ref={ctxTriggerRef}
                type="button"
                className={`model-detail-ctx-trigger ${ctxMenuOpen ? 'open' : ''}`}
                aria-haspopup="menu"
                aria-expanded={ctxMenuOpen}
                onMouseEnter={() => {
                  cancelLeaveTimers();
                  setCtxMenuOpen(true);
                }}
                onMouseLeave={scheduleCtxMenuClose}
                onClick={(e) => {
                  e.stopPropagation();
                  cancelLeaveTimers();
                  setCtxMenuOpen((v) => !v);
                }}
              >
                <span className="model-detail-ctx-label">{t('modelFlyoutContextRowLabel')}</span>
                <span className="model-detail-ctx-value-wrap">
                  <span className="model-detail-ctx-value">
                    {formatCompactContextWindow(displayedSubcard.model.contextWindow)}
                  </span>
                  <ChevronRight size={13} strokeWidth={1.7} className="model-detail-ctx-arrow" />
                </span>
              </button>
            </div>
          </div>,
          document.body
        )}

      {/* Round-37 Item 3: Portaled Cascading Context Window Tier Submenu */}
      {ctxMenuPresence.present &&
        displayedSubcard &&
        detailContextPresets.length > 0 &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={ctxMenuRef}
            className={`model-ctx-submenu side-${ctxMenuPos?.side ?? 'right'}`}
            data-state={ctxMenuPresence.state}
            onAnimationEnd={ctxMenuPresence.onAnimationEnd}
            style={{
              position: 'fixed',
              left: ctxMenuPos?.left ?? 12,
              top: ctxMenuPos?.top ?? 12,
              zIndex: 1220,
              visibility: ctxMenuPos ? 'visible' : 'hidden',
            }}
            role="menu"
            aria-label={t('modelFlyoutContextRowLabel')}
            onMouseEnter={cancelLeaveTimers}
            onMouseLeave={() => {
              scheduleCtxMenuClose();
              scheduleHoverClear();
            }}
          >
            {detailContextPresets.map((preset) => {
              const checked = isContextPresetActive(
                preset.tokens,
                displayedSubcard.model.contextWindow
              );
              return (
                <button
                  key={preset.tokens}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  className={`model-ctx-option ${checked ? 'selected' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectContextWindow(
                      displayedSubcard.providerId,
                      displayedSubcard.model.id,
                      preset.tokens
                    );
                    setCtxMenuOpen(false);
                  }}
                >
                  <span className="model-ctx-option-label">{preset.label}</span>
                  {checked && <Check size={13.5} strokeWidth={2.2} className="model-ctx-option-check" />}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </div>
  );
};
