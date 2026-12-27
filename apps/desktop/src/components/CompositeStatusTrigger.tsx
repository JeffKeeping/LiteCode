import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  BrandModelCoreIcon,
  BrandReasoningTierIcon,
} from './BrandIcons';
import type {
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
  const [submenu, setSubmenu] = useState<'models' | 'effort' | null>(null);
  const [scanningId, setScanningId] = useState<ProviderId | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const openPopover = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setClosing(false);
    setRendered(true);
    setOpen(true);
  };

  const closePopover = () => {
    if (!open && !rendered) return;
    setOpen(false);
    setSubmenu(null);
    setClosing(true);
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setRendered(false);
      setClosing(false);
    }, POPOVER_EXIT_MS);
  };

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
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
  }, [rendered, open]);

  const currentProvider = activeProviderId
    ? providers.find((p) => p.id === activeProviderId)
    : undefined;
  const currentModel =
    currentProvider && activeModelId
      ? currentProvider.models.find((m) => m.id === activeModelId)
      : undefined;

  const isConfigured = Boolean(currentProvider && currentModel);
  const availableEfforts = currentModel?.reasoningEfforts ?? ['off', 'low', 'high', 'max'];
  const effortText = effortLabel(reasoningEffort);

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
          className="cascading-root-popover"
          data-state={closing ? 'closing' : 'open'}
          style={{ left: 'auto', right: 0 }}
          role="menu"
        >
          {/* Row 1: Model -> Grouped Single-Select Submenu */}
          <div style={{ position: 'relative' }} onMouseEnter={() => setSubmenu('models')}>
            <button
              type="button"
              className={`popover-item ${submenu === 'models' ? 'hovered' : ''}`}
              onClick={() => setSubmenu('models')}
            >
              <span className="popover-item-left">
                <BrandModelCoreIcon size={14.5} strokeWidth={1.65} />
                <span>{t('model')}</span>
              </span>
              <span className="popover-item-right">
                <span>{isConfigured ? currentModel!.name : t('selectModelPlaceholder')}</span>
                <ChevronRight size={13} strokeWidth={1.5} />
              </span>
            </button>

            {submenu === 'models' && (
              <div
                className="cascading-submenu"
                style={{ left: 'auto', right: 'calc(100% + 6px)' }}
                role="menu"
              >
                {providers.length === 0 ? (
                  <div style={{ padding: '10px 8px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <span className="muted-note">{t('noConfiguredModels')}</span>
                    <button
                      type="button"
                      className="btn-pill-primary"
                      style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}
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
                          return (
                            <button
                              key={`${provider.id}:${m.id}`}
                              type="button"
                              className="popover-item"
                              onClick={() => {
                                const nextEffort = m.reasoningEfforts.includes(reasoningEffort)
                                  ? reasoningEffort
                                  : m.defaultEffort;
                                onSelectModel(provider.id, m.id, nextEffort);
                                closePopover();
                              }}
                            >
                              <span>{m.name}</span>
                              <span className="popover-item-right">
                                {isSelected && (
                                  <Check size={14} strokeWidth={2} color="var(--text-primary)" />
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </React.Fragment>
                    ))}
                    <div className="popover-divider" />
                    <button
                      type="button"
                      className="popover-item"
                      onClick={() => {
                        closePopover();
                        onOpenModelSettings();
                      }}
                    >
                      <span className="popover-item-left">
                        <Plus size={13} strokeWidth={1.6} />
                        <span>{t('addModelInSettings')}</span>
                      </span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Row 2: Reasoning Level -> Compact Discrete Tier Picker */}
          {isConfigured && (
            <div style={{ position: 'relative' }} onMouseEnter={() => setSubmenu('effort')}>
              <button
                type="button"
                className={`popover-item ${submenu === 'effort' ? 'hovered' : ''}`}
                onClick={() => setSubmenu('effort')}
              >
                <span className="popover-item-left">
                  <BrandReasoningTierIcon size={14.5} strokeWidth={1.65} />
                  <span>{t('reasoningLevel')}</span>
                </span>
                <span className="popover-item-right">
                  <span>{effortText}</span>
                  <ChevronRight size={13} strokeWidth={1.5} />
                </span>
              </button>

              {submenu === 'effort' && (
                <div
                  className="cascading-submenu compact"
                  style={{ left: 'auto', right: 'calc(100% + 6px)' }}
                  role="menu"
                >
                  {availableEfforts.map((tier) => {
                    const selected = tier === reasoningEffort;
                    return (
                      <button
                        key={tier}
                        type="button"
                        className="popover-item"
                        onClick={() => {
                          onSelectEffort(tier);
                          closePopover();
                        }}
                      >
                        <span>{effortLabel(tier)}</span>
                        <span className="popover-item-right">
                          {selected && (
                            <Check size={14} strokeWidth={2} color="var(--text-primary)" />
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
