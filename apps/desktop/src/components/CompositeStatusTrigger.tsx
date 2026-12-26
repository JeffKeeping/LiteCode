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
  BrandMultiAgentIcon,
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
  multiAgentEnabled: boolean;
  activeSubagentCount: number;
  onSelectModel: (providerId: ProviderId, modelId: string, nextEffort: ReasoningEffort) => void;
  onSelectEffort: (effort: ReasoningEffort) => void;
  onToggleMultiAgent: (enabled: boolean) => void;
  onScanProvider: (providerId: ProviderId) => Promise<void>;
  onOpenModelSettings: () => void;
}

export const CompositeStatusTrigger: React.FC<CompositeStatusTriggerProps> = ({
  providers,
  activeProviderId,
  activeModelId,
  reasoningEffort,
  multiAgentEnabled,
  activeSubagentCount,
  onSelectModel,
  onSelectEffort,
  onToggleMultiAgent,
  onScanProvider,
  onOpenModelSettings,
}) => {
  const { t, effortLabel } = useI18n();
  const [open, setOpen] = useState(false);
  const [submenu, setSubmenu] = useState<'models' | 'effort' | null>(null);
  const [scanningId, setScanningId] = useState<ProviderId | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setSubmenu(null);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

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
      {/* Item 5 & 7: Inline Model Selector beside Submit button — no version badge (1214), shows "请选择模型" when unconfigured */}
      <button
        type="button"
        className={`model-trigger-inline ${open ? 'open' : ''} ${!isConfigured ? 'placeholder' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => !v);
          if (open) setSubmenu(null);
        }}
      >
        {isConfigured ? (
          <>
            <span className="composite-model-name">{currentModel!.name}</span>
            {multiAgentEnabled && (
              <span className="composite-blue-flag" title={t('multiAgent')}>
                <BrandMultiAgentIcon size={13.5} strokeWidth={1.65} />
                {activeSubagentCount > 0 && <span>{activeSubagentCount}</span>}
              </span>
            )}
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

      {/* Item 6: Pruned Model Popover — "工具模式" removed; "多智能体" upgraded to inline Toggle Switch */}
      {open && (
        <div
          className="cascading-root-popover"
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
                        setOpen(false);
                        setSubmenu(null);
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
                                setOpen(false);
                                setSubmenu(null);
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
                        setOpen(false);
                        setSubmenu(null);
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
                          setOpen(false);
                          setSubmenu(null);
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

          {/* Row 3: Multi-Agent with Inline Toggle Switch (Item 6) */}
          <div
            className="popover-item"
            style={{ cursor: 'pointer' }}
            onMouseEnter={() => setSubmenu(null)}
            onClick={() => onToggleMultiAgent(!multiAgentEnabled)}
          >
            <span className="popover-item-left">
              <BrandMultiAgentIcon size={14.5} strokeWidth={1.65} />
              <span>{t('multiAgent')}</span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={multiAgentEnabled}
              aria-label={t('multiAgent')}
              className={`toggle-switch sm ${multiAgentEnabled ? 'on' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                onToggleMultiAgent(!multiAgentEnabled);
              }}
            >
              <span className="toggle-thumb" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
