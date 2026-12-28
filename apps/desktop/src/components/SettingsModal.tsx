import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  ChevronDown,
  Copy,
  FolderOpen,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  BrandAppearanceIcon,
  BrandModelCoreIcon,
  BrandSettingsIcon,
  BrandStepSearchIcon,
  BrandToolsOrchestrationIcon,
} from './BrandIcons';
import { CustomSelect } from './CustomSelect';
import { ModelPickerModal } from './ModelPickerModal';
import { VendorBrandIcon } from './VendorBrandIcon';
import { usePresence } from './Presence';
import { UsageAnalyticsPanel } from './UsageAnalyticsPanel';
import { useI18n, type I18nKey } from '../i18n';
import {
  formatTokenCountCompact,
  mergePickedModelIdList,
  mergePickedModelRows,
  type FetchedModelCandidate,
} from '../utils/modelPickerMerge';
import type {
  BrowserBridgeStatus,
  DetectedTerminal,
  InputModality,
  LiteAgentSettings,
  ProviderRouteConfig,
  UsageAnalyticsSummary,
} from '../types';
import { slotRegistry } from '../slot-registry';

export type SettingsSectionId =
  | 'appearance'
  | 'models'
  | 'tools'
  | 'usage';

interface SettingsModalProps {
  open: boolean;
  initialSection?: SettingsSectionId;
  onClose: () => void;
  settings: LiteAgentSettings;
  providers: ProviderRouteConfig[];
  providerTemplates: ProviderRouteConfig[];
  availableTerminals: DetectedTerminal[];
  credentialsStatus: Record<string, { configured: boolean; preview: string }>;
  onPatchSettings: (patch: Partial<LiteAgentSettings>) => void;
  onAddProvider: (params: {
    mode: 'third-party' | 'custom';
    presetKey?: string;
    label: string;
    baseUrl: string;
    protocol: 'openai' | 'anthropic';
    apiKey?: string;
    models: Array<{
      id: string;
      name?: string;
      contextWindow?: number;
      maxOutputTokens?: number;
      supportsVision?: boolean;
      supportsVideo?: boolean;
      inputModalities?: InputModality[];
    }>;
  }) => Promise<void>;
  onUpdateProvider: (params: {
    providerId: string;
    label?: string;
    baseUrl?: string;
    protocol?: 'openai' | 'anthropic';
    apiKey?: string;
    models?: Array<{
      id: string;
      name?: string;
      contextWindow?: number;
      maxOutputTokens?: number;
      supportsVision?: boolean;
      supportsVideo?: boolean;
      inputModalities?: InputModality[];
    }>;
  }) => Promise<void>;
  onRemoveProvider: (providerId: string) => Promise<void>;
  onProbeEndpoint: (params: {
    baseUrl: string;
    protocol: 'openai' | 'anthropic';
    apiKey?: string;
    providerId?: string;
  }) => Promise<{
    models: Array<{
      id: string;
      name: string;
      contextWindow?: number;
      maxOutputTokens?: number;
      supportsVision?: boolean;
      supportsVideo?: boolean;
    }>;
    error?: string;
  }>;
  onFetchUsageAnalytics?: () => Promise<UsageAnalyticsSummary>;
  browserBridgeStatus?: BrowserBridgeStatus | null;
  onToggleBrowserControl?: (enabled: boolean) => Promise<void>;
  onOpenBrowserExtension?: () => Promise<void>;
  onNotify?: (tone: 'success' | 'info' | 'error', message: string) => void;
}

const RAIL_GROUPS: Array<
  Array<{ id: SettingsSectionId; labelKey: I18nKey; icon: React.ComponentType<any> }>
> = [
  [
    { id: 'appearance', labelKey: 'settingsAppearance', icon: BrandAppearanceIcon },
  ],
  [
    { id: 'models', labelKey: 'settingsModels', icon: BrandModelCoreIcon },
    { id: 'tools', labelKey: 'settingsTools', icon: BrandToolsOrchestrationIcon },
    { id: 'usage', labelKey: 'settingsUsage', icon: BarChart3 },
  ],
];

const THIRD_PARTY_PLATFORMS: Array<{
  id: string;
  label: string;
  baseUrl: string;
  protocol: 'openai' | 'anthropic';
  defaultModels: string;
}> = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    protocol: 'openai',
    defaultModels: 'deepseek-reasoner, deepseek-chat',
  },
  {
    id: 'qwen',
    label: 'Qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    protocol: 'openai',
    defaultModels: 'qwen3-coder-plus, qwen3-235b-a22b',
  },
  {
    id: 'glm',
    label: 'GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    protocol: 'openai',
    defaultModels: 'glm-4.5, glm-z1-air',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    protocol: 'openai',
    defaultModels: 'o3, gpt-4.1',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    protocol: 'anthropic',
    defaultModels: 'claude-sonnet-4-5',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    protocol: 'openai',
    defaultModels: 'deepseek/deepseek-r1, anthropic/claude-sonnet-4',
  },
  {
    id: 'moonshot',
    label: 'Moonshot',
    baseUrl: 'https://api.moonshot.cn/v1',
    protocol: 'openai',
    defaultModels: 'kimi-k2-0711-preview',
  },
  {
    id: 'siliconflow',
    label: 'SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    protocol: 'openai',
    defaultModels: 'deepseek-ai/DeepSeek-R1, Qwen/Qwen3-Coder-480B-A35B-Instruct',
  },
  {
    id: 'opencode-go',
    label: 'OpenCode Go',
    baseUrl: 'https://opencode.ai/zen/go/v1',
    protocol: 'openai',
    defaultModels: 'glm-5, kimi-k2.5, minimax-m2.5',
  },
];

const ToggleControl: React.FC<{ checked: boolean; onChange: (val: boolean) => void; label: string }> = ({
  checked,
  onChange,
  label,
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    className={`toggle-switch ${checked ? 'on' : ''}`}
    onClick={() => onChange(!checked)}
  >
    <span className="toggle-thumb" />
  </button>
);

const GhostSelectControl: React.FC<{
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (val: string) => void;
}> = ({ value, options, onChange }) => (
  <CustomSelect value={value} options={options} onChange={onChange} />
);

const HelpTrigger: React.FC<{ text: string }> = ({ text }) => (
  <button type="button" className="help-trigger" aria-label={text}>
    ?
    <span className="help-tooltip" role="tooltip">
      {text}
    </span>
  </button>
);

interface SettingRowSpec {
  id: string;
  section: Exclude<SettingsSectionId, 'models' | 'usage'>;
  label: string;
  keywords: string;
  help?: string;
  control: React.ReactNode;
}

interface EditableModelRow {
  uid: string;
  id: string;
  name: string;
  contextWindowInput: string;
  maxOutputInput: string;
  inputModalities: InputModality[];
}

function parseTokenCountInput(raw: string, fallback: number): number {
  const clean = raw.trim().replace(/,/g, '').toUpperCase();
  if (!clean) return fallback;
  const m = clean.match(/^(\d+(?:\.\d+)?)\s*([KM])?$/);
  if (!m) {
    const n = Number(clean);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
  }
  const num = Number(m[1]);
  const unit = m[2];
  if (unit === 'M') return Math.round(num * 1_048_576);
  if (unit === 'K') return Math.round(num * 1024);
  return Math.round(num);
}

/* Item 6 & Bug#5 + Round-29 Full-List Model Picker: Minimalist Brand Card + Stacked Expandable Model Rows */
const ProviderAccordionCard: React.FC<{
  provider: ProviderRouteConfig;
  credentialStatus?: { configured: boolean; preview: string };
  onUpdate: SettingsModalProps['onUpdateProvider'];
  onRemove: (id: string) => Promise<void>;
  onProbe: SettingsModalProps['onProbeEndpoint'];
  onNotify?: SettingsModalProps['onNotify'];
}> = ({ provider, credentialStatus, onUpdate, onRemove, onProbe, onNotify }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [modelRows, setModelRows] = useState<EditableModelRow[]>(() =>
    provider.models.map((m, idx) => ({
      uid: `${m.id}_${idx}`,
      id: m.id,
      name: m.name || m.id,
      contextWindowInput: String(m.contextWindow ?? 262_144),
      maxOutputInput: formatTokenCountCompact(m.maxOutputTokens ?? 65_536),
      inputModalities:
        m.inputModalities && m.inputModalities.length > 0
          ? [...m.inputModalities]
          : [
              'text',
              ...(m.supportsVision ? (['image'] as InputModality[]) : []),
              ...(m.supportsVideo ? (['video'] as InputModality[]) : []),
            ],
    }))
  );
  const [expandedModelUids, setExpandedModelUids] = useState<Record<string, boolean>>({});
  const [probing, setProbing] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerModels, setPickerModels] = useState<FetchedModelCandidate[]>([]);
  const [statusMsg, setStatusMsg] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!expanded) {
      setBaseUrl(provider.baseUrl);
      setModelRows(
        provider.models.map((m, idx) => ({
          uid: `${m.id}_${idx}`,
          id: m.id,
          name: m.name || m.id,
          contextWindowInput: String(m.contextWindow ?? 262_144),
          maxOutputInput: formatTokenCountCompact(m.maxOutputTokens ?? 65_536),
          inputModalities:
            m.inputModalities && m.inputModalities.length > 0
              ? [...m.inputModalities]
              : [
                  'text',
                  ...(m.supportsVision ? (['image'] as InputModality[]) : []),
                  ...(m.supportsVideo ? (['video'] as InputModality[]) : []),
                ],
        }))
      );
      setExpandedModelUids({});
      setApiKeyDraft('');
      setStatusMsg('');
    }
  }, [expanded, provider]);

  const updateRow = (uid: string, patch: Partial<EditableModelRow>) => {
    setModelRows((prev) => prev.map((r) => (r.uid === uid ? { ...r, ...patch } : r)));
  };

  const toggleModality = (uid: string, mod: InputModality) => {
    setModelRows((prev) =>
      prev.map((r) => {
        if (r.uid !== uid) return r;
        const has = r.inputModalities.includes(mod);
        const next = has
          ? r.inputModalities.filter((x) => x !== mod)
          : [...r.inputModalities, mod];
        return { ...r, inputModalities: next.length > 0 ? next : ['text'] };
      })
    );
  };

  const handleAddEmptyModelRow = () => {
    const uid = `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    const newRow: EditableModelRow = {
      uid,
      id: '',
      name: '',
      contextWindowInput: '262144',
      maxOutputInput: '64K',
      inputModalities: ['text'],
    };
    setModelRows((prev) => [...prev, newRow]);
    setExpandedModelUids((prev) => ({ ...prev, [uid]: true }));
  };

  const handleProbe = async () => {
    if (!baseUrl.trim()) return;
    setProbing(true);
    setStatusMsg('');
    try {
      const res = await onProbe({
        baseUrl: baseUrl.trim(),
        protocol: provider.protocol,
        apiKey: apiKeyDraft.trim() || undefined,
        providerId: provider.id,
      });
      if (res.error) {
        setStatusMsg(`${t('probeFailed')}: ${res.error}`);
      } else if (res.models.length === 0) {
        onNotify?.('info', t('probeNoModelsToast'));
      } else {
        setPickerModels(res.models);
        setPickerOpen(true);
      }
    } finally {
      setProbing(false);
    }
  };

  const handleConfirmPickedModels = async (selectedIds: Set<string>) => {
    setPickerOpen(false);
    const mergedRows = mergePickedModelRows(modelRows, pickerModels, selectedIds);
    setModelRows(mergedRows);
    setStatusMsg('');
    onNotify?.('success', t('modelsSyncedToast').replace('{count}', String(selectedIds.size)));
    if (mergedRows.length > 0) {
      try {
        await onUpdate({
          providerId: provider.id,
          baseUrl: baseUrl.trim() || provider.baseUrl,
          apiKey: apiKeyDraft.trim() || undefined,
          models: mergedRows.map((r) => ({
            id: r.id.trim(),
            name: r.name.trim() || r.id.trim(),
            contextWindow: parseTokenCountInput(r.contextWindowInput, 262_144),
            maxOutputTokens: parseTokenCountInput(r.maxOutputInput, 65_536),
            supportsVision: r.inputModalities.includes('image'),
            supportsVideo: r.inputModalities.includes('video'),
            inputModalities: r.inputModalities,
          })),
        });
      } catch (err) {
        setStatusMsg(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleSave = async () => {
    const validRows = modelRows.filter((r) => r.id.trim().length > 0);
    if (validRows.length === 0) {
      setStatusMsg(t('providerModelsPlaceholder'));
      return;
    }
    setSaving(true);
    setStatusMsg('');
    try {
      await onUpdate({
        providerId: provider.id,
        baseUrl: baseUrl.trim() || provider.baseUrl,
        apiKey: apiKeyDraft.trim() || undefined,
        models: validRows.map((r) => ({
          id: r.id.trim(),
          name: r.name.trim() || r.id.trim(),
          contextWindow: parseTokenCountInput(r.contextWindowInput, 262_144),
          maxOutputTokens: parseTokenCountInput(r.maxOutputInput, 65_536),
          supportsVision: r.inputModalities.includes('image'),
          supportsVideo: r.inputModalities.includes('video'),
          inputModalities: r.inputModalities,
        })),
      });
      setExpanded(false);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={`brand-card ${expanded ? 'expanded' : ''}`}>
      <div className="brand-card-header">
        <span className="brand-card-name">{provider.label}</span>
        <button
          type="button"
          className="ghost-dropdown-btn"
          style={{ height: 28, fontSize: 12.5 }}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? t('collapseEditorBtn') : t('editProviderBtn')}
        </button>
      </div>

      {expanded && (
        <div className="brand-card-body">
          {/* Section 1: API Key */}
          <div className="accordion-section">
            <div className="accordion-section-head">
              <span className="accordion-section-title">{t('apiKeySectionTitle')}</span>
              <span className="pill-chip">
                {credentialStatus?.configured
                  ? credentialStatus.preview || t('keyConfigured')
                  : t('keyNotSet')}
              </span>
            </div>
            <div className="well-field">
              <label className="well-field-label">{t('providerApiKeyLabel')}</label>
              <input
                type="password"
                className="well-input"
                placeholder={t('apiKeyUpdatePlaceholder')}
                value={apiKeyDraft}
                onChange={(e) => setApiKeyDraft(e.target.value)}
              />
            </div>
            <div className="well-field">
              <label className="well-field-label">{t('providerBaseUrlLabel')}</label>
              <input
                type="text"
                className="well-input"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </div>
          </div>

          <div className="sidebar-hairline" />

          {/* Section 2: Stacked Expandable Model Rows (Bug #5 Redesign) */}
          <div className="accordion-section">
            <div className="accordion-section-head">
              <span className="accordion-section-title">{t('modelsSectionTitle')}</span>
              <button
                type="button"
                className="ghost-dropdown-btn"
                style={{ height: 24, fontSize: 12 }}
                disabled={probing}
                onClick={() => void handleProbe()}
              >
                <RefreshCw size={12} strokeWidth={1.6} className={probing ? 'btn-spin' : undefined} />
                <span>{probing ? t('probingModels') : t('probeModelsBtn')}</span>
              </button>
            </div>

            <div className="model-accordion-list">
              {modelRows.map((row) => {
                const isRowOpen = Boolean(expandedModelUids[row.uid]);
                return (
                  <div className={`model-row-card ${isRowOpen ? 'open' : ''}`} key={row.uid}>
                    {!isRowOpen ? (
                      /* Collapsed: 1px rounded full-width bar — Model ID + Display Name | Chevron > + Trash */
                      <div
                        className="model-row-header"
                        role="button"
                        tabIndex={0}
                        onClick={() =>
                          setExpandedModelUids((prev) => ({ ...prev, [row.uid]: true }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setExpandedModelUids((prev) => ({ ...prev, [row.uid]: true }));
                          }
                        }}
                      >
                        <div className="model-row-summary">
                          <VendorBrandIcon modelId={row.id} modelName={row.name} size={14} />
                          <span className="model-row-id">{row.id || t('modelIdField')}</span>
                          {row.name && row.name !== row.id && (
                            <span className="model-row-display">{row.name}</span>
                          )}
                        </div>
                        <div className="model-row-controls">
                          <span className="model-row-chevron">
                            <ChevronDown
                              size={14}
                              strokeWidth={1.6}
                              style={{ transform: 'rotate(-90deg)' }}
                            />
                          </span>
                          <button
                            type="button"
                            className="icon-btn"
                            style={{ width: 24, height: 24 }}
                            title={t('removeProviderBtn')}
                            aria-label={t('removeProviderBtn')}
                            onClick={(e) => {
                              e.stopPropagation();
                              setModelRows((prev) => prev.filter((r) => r.uid !== row.uid));
                            }}
                          >
                            <Trash2 size={13} strokeWidth={1.5} />
                          </button>
                        </div>
                      </div>
                    ) : (
                      /* Expanded: Inline 2-Column Parameter Form */
                      <div className="model-row-expanded">
                        {/* Row 1: Identity (Model ID + Display Name + Collapse v + Trash) */}
                        <div className="model-row-expanded-top">
                          <div className="model-row-grid" style={{ flex: 1 }}>
                            <div className="well-field">
                              <label className="well-field-label">{t('modelIdField')}</label>
                              <input
                                type="text"
                                className="well-input compact-field"
                                placeholder="deepseek-reasoner"
                                value={row.id}
                                onChange={(e) => updateRow(row.uid, { id: e.target.value })}
                              />
                            </div>
                            <div className="well-field">
                              <label className="well-field-label">{t('modelDisplayNameField')}</label>
                              <input
                                type="text"
                                className="well-input compact-field"
                                placeholder="DeepSeek R1"
                                value={row.name}
                                onChange={(e) => updateRow(row.uid, { name: e.target.value })}
                              />
                            </div>
                          </div>
                          <div className="model-row-controls" style={{ paddingTop: 20 }}>
                            <button
                              type="button"
                              className="icon-btn"
                              style={{ width: 24, height: 24 }}
                              title={t('collapseEditorBtn')}
                              onClick={() =>
                                setExpandedModelUids((prev) => ({ ...prev, [row.uid]: false }))
                              }
                            >
                              <ChevronDown size={14} strokeWidth={1.6} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              style={{ width: 24, height: 24 }}
                              title={t('removeProviderBtn')}
                              onClick={() =>
                                setModelRows((prev) => prev.filter((r) => r.uid !== row.uid))
                              }
                            >
                              <Trash2 size={13} strokeWidth={1.5} />
                            </button>
                          </div>
                        </div>

                        {/* Row 2: Context Window + Max Output Tokens */}
                        <div className="model-row-grid">
                          <div className="well-field">
                            <label className="well-field-label">{t('contextWindowField')}</label>
                            <input
                              type="text"
                              className="well-input compact-field"
                              placeholder="1048576"
                              value={row.contextWindowInput}
                              onChange={(e) =>
                                updateRow(row.uid, { contextWindowInput: e.target.value })
                              }
                            />
                          </div>
                          <div className="well-field">
                            <label className="well-field-label">{t('maxOutputTokensField')}</label>
                            <input
                              type="text"
                              className="well-input compact-field"
                              placeholder="64K"
                              value={row.maxOutputInput}
                              onChange={(e) =>
                                updateRow(row.uid, { maxOutputInput: e.target.value })
                              }
                            />
                          </div>
                        </div>

                        {/* Row 3: Input Modalities Checkbox Group */}
                        <div className="well-field">
                          <label className="well-field-label">{t('inputModalitiesField')}</label>
                          <div className="modality-checks">
                            <label className="modality-check-item">
                              <input
                                type="checkbox"
                                checked={row.inputModalities.includes('text')}
                                onChange={() => toggleModality(row.uid, 'text')}
                              />
                              <span>{t('modalityText')}</span>
                            </label>
                            <label className="modality-check-item">
                              <input
                                type="checkbox"
                                checked={row.inputModalities.includes('image')}
                                onChange={() => toggleModality(row.uid, 'image')}
                              />
                              <span>{t('modalityImage')}</span>
                            </label>
                            <label className="modality-check-item">
                              <input
                                type="checkbox"
                                checked={row.inputModalities.includes('video')}
                                onChange={() => toggleModality(row.uid, 'video')}
                              />
                              <span>{t('modalityVideo')}</span>
                            </label>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <button
              type="button"
              className="add-model-outline-btn"
              onClick={handleAddEmptyModelRow}
            >
              <Plus size={14} strokeWidth={1.7} />
              <span>{t('addModelBtn')}</span>
            </button>

            {statusMsg && <div className="muted-note">{statusMsg}</div>}
          </div>

          <div className="brand-card-actions">
            <button
              type="button"
              className="btn-pill-danger"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
              onClick={() => void onRemove(provider.id)}
            >
              <Trash2 size={13} strokeWidth={1.6} />
              <span>{t('deleteProviderBtn')}</span>
            </button>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn-outline"
                style={{ height: 30 }}
                onClick={() => setExpanded(false)}
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="btn-pill-primary"
                disabled={saving}
                onClick={() => void handleSave()}
              >
                {t('saveChangesBtn')}
              </button>
            </div>
          </div>
        </div>
      )}

      <ModelPickerModal
        open={pickerOpen}
        models={pickerModels}
        existingIds={modelRows.map((r) => r.id)}
        onConfirm={(ids) => void handleConfirmPickedModels(ids)}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );
};

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  initialSection = 'appearance',
  onClose,
  settings,
  providers,
  availableTerminals,
  credentialsStatus,
  onPatchSettings,
  onAddProvider,
  onUpdateProvider,
  onRemoveProvider,
  onProbeEndpoint,
  onFetchUsageAnalytics,
  browserBridgeStatus,
  onToggleBrowserControl,
  onOpenBrowserExtension,
  onNotify,
}) => {
  const { t } = useI18n();
  const modalPresence = usePresence(open, 170);
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(initialSection);
  const [filterQuery, setFilterQuery] = useState('');
  const [browserBusy, setBrowserBusy] = useState(false);
  const [analyticsData, setAnalyticsData] = useState<UsageAnalyticsSummary | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);

  const [addPanelOpen, setAddPanelOpen] = useState(false);
  const [addMode, setAddMode] = useState<'third-party' | 'custom'>('third-party');
  const [presetKey, setPresetKey] = useState<string>('deepseek');
  const [customName, setCustomName] = useState('');
  const [customProtocol, setCustomProtocol] = useState<'openai' | 'anthropic'>('openai');
  const [baseUrl, setBaseUrl] = useState(THIRD_PARTY_PLATFORMS[0]!.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [modelsText, setModelsText] = useState(THIRD_PARTY_PLATFORMS[0]!.defaultModels);
  const [probing, setProbing] = useState(false);
  const [addPickerOpen, setAddPickerOpen] = useState(false);
  const [addPickerModels, setAddPickerModels] = useState<FetchedModelCandidate[]>([]);
  const addProbedMetaRef = useRef<Map<string, FetchedModelCandidate>>(new Map());
  const [probeMsg, setProbeMsg] = useState('');
  const [formError, setFormError] = useState('');

  useEffect(() => {
    if (open) {
      setActiveSection(initialSection);
      setFilterQuery('');
    }
  }, [open, initialSection]);

  useEffect(() => {
    if (!open || activeSection !== 'usage' || !onFetchUsageAnalytics) return;
    let cancelled = false;
    setAnalyticsLoading(true);
    void onFetchUsageAnalytics()
      .then((res) => {
        if (!cancelled) setAnalyticsData(res);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setAnalyticsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeSection, onFetchUsageAnalytics]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const selectThirdPartyPreset = (key: string) => {
    setPresetKey(key);
    const preset = THIRD_PARTY_PLATFORMS.find((p) => p.id === key);
    if (preset) {
      setBaseUrl(preset.baseUrl);
      setCustomProtocol(preset.protocol);
      setModelsText(preset.defaultModels);
    }
    setProbeMsg('');
    setFormError('');
  };

  const switchAddMode = (mode: 'third-party' | 'custom') => {
    setAddMode(mode);
    setProbeMsg('');
    setFormError('');
    if (mode === 'third-party') {
      selectThirdPartyPreset(presetKey);
    } else {
      setBaseUrl('');
      setCustomName('');
      setModelsText('');
      setCustomProtocol('openai');
    }
  };

  const handleProbe = async () => {
    if (!baseUrl.trim()) return;
    setProbing(true);
    setProbeMsg('');
    try {
      const res = await onProbeEndpoint({
        baseUrl: baseUrl.trim(),
        protocol: customProtocol,
        apiKey: apiKey.trim() || undefined,
      });
      if (res.error) {
        setProbeMsg(`${t('probeFailed')}: ${res.error}`);
      } else if (res.models.length === 0) {
        onNotify?.('info', t('probeNoModelsToast'));
      } else {
        const metaMap = addProbedMetaRef.current;
        for (const m of res.models) {
          metaMap.set(m.id, m);
        }
        setAddPickerModels(res.models);
        setAddPickerOpen(true);
      }
    } finally {
      setProbing(false);
    }
  };

  const handleConfirmAddPickerModels = (selectedIds: Set<string>) => {
    setAddPickerOpen(false);
    const currentIds = modelsText
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const merged = mergePickedModelIdList(currentIds, addPickerModels, selectedIds);
    setModelsText(merged.join(', '));
    setProbeMsg('');
    onNotify?.('success', t('modelsSyncedToast').replace('{count}', String(selectedIds.size)));
  };

  const handleConfirmAddProvider = async () => {
    setFormError('');
    const parsedIds = modelsText
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!baseUrl.trim()) {
      setFormError(t('providerBaseUrlPlaceholder'));
      return;
    }
    if (parsedIds.length === 0) {
      setFormError(t('providerModelsPlaceholder'));
      return;
    }
    const preset = THIRD_PARTY_PLATFORMS.find((p) => p.id === presetKey);
    const label =
      addMode === 'third-party'
        ? preset?.label ?? presetKey
        : customName.trim() || baseUrl.trim();
    try {
      await onAddProvider({
        mode: addMode,
        presetKey: addMode === 'third-party' ? presetKey : undefined,
        label,
        baseUrl: baseUrl.trim(),
        protocol: customProtocol,
        apiKey: apiKey.trim() || undefined,
        models: parsedIds.map((id) => {
          const meta = addProbedMetaRef.current.get(id);
          return meta
            ? {
                id,
                name: meta.name || id,
                contextWindow: meta.contextWindow,
                maxOutputTokens: meta.maxOutputTokens,
                supportsVision: meta.supportsVision,
                supportsVideo: meta.supportsVideo,
              }
            : { id, name: id };
        }),
      });
      addProbedMetaRef.current.clear();
      setApiKey('');
      setProbeMsg('');
      setAddPanelOpen(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const allRows: SettingRowSpec[] = useMemo(
    () => [
      {
        id: 'general-call-as',
        section: 'appearance',
        label: t('settingCallAs'),
        keywords: `${t('settingCallAs')} name nickname call user`,
        control: (
          <input
            type="text"
            className="soft-filled-input"
            value={settings.account.callUserAs}
            placeholder={t('settingCallAsPlaceholder')}
            onChange={(e) =>
              onPatchSettings({
                account: {
                  ...settings.account,
                  callUserAs: e.target.value,
                },
              })
            }
          />
        ),
      },
      {
        id: 'general-language',
        section: 'appearance',
        label: t('settingLanguage'),
        keywords: `${t('settingLanguage')} language 中文 english`,
        control: (
          <GhostSelectControl
            value={settings.account.language}
            options={[
              { value: 'zh-CN', label: t('langZh') },
              { value: 'en-US', label: t('langEn') },
            ]}
            onChange={(v) =>
              onPatchSettings({
                account: { ...settings.account, language: v as 'zh-CN' | 'en-US' },
              })
            }
          />
        ),
      },
      {
        id: 'general-notifications',
        section: 'appearance',
        label: t('settingNotifications'),
        keywords: `${t('settingNotifications')} notifications`,
        control: (
          <ToggleControl
            checked={settings.account.desktopNotifications}
            label={t('settingNotifications')}
            onChange={(v) =>
              onPatchSettings({ account: { ...settings.account, desktopNotifications: v } })
            }
          />
        ),
      },
      {
        id: 'appearance-theme',
        section: 'appearance',
        label: t('settingTheme'),
        keywords: `${t('settingTheme')} dark light theme`,
        control: (
          <GhostSelectControl
            value={settings.appearance.theme}
            options={[
              { value: 'light', label: t('themeLightMode') },
              { value: 'dark', label: t('themeDarkMode') },
              { value: 'system', label: t('themeSystem') },
            ]}
            onChange={(v) =>
              onPatchSettings({
                appearance: { ...settings.appearance, theme: v as 'light' | 'dark' | 'system' },
              })
            }
          />
        ),
      },
      {
        id: 'appearance-font',
        section: 'appearance',
        label: t('settingFontSize'),
        keywords: `${t('settingFontSize')} font density`,
        control: (
          <GhostSelectControl
            value={settings.appearance.fontSize}
            options={[
              { value: 'compact', label: t('fontCompact') },
              { value: 'default', label: t('fontDefault') },
              { value: 'comfortable', label: t('fontComfortable') },
            ]}
            onChange={(v) =>
              onPatchSettings({
                appearance: { ...settings.appearance, fontSize: v as any },
              })
            }
          />
        ),
      },
      {
        id: 'appearance-thinking',
        section: 'appearance',
        label: t('settingShowThinking'),
        keywords: `${t('settingShowThinking')} reasoning thinking`,
        control: (
          <ToggleControl
            checked={settings.appearance.showThinkingProcess}
            label={t('settingShowThinking')}
            onChange={(v) =>
              onPatchSettings({ appearance: { ...settings.appearance, showThinkingProcess: v } })
            }
          />
        ),
      },
      {
        id: 'appearance-reduce-motion',
        section: 'appearance',
        label: t('settingReduceMotion'),
        keywords: `${t('settingReduceMotion')} motion animation reduce`,
        control: (
          <ToggleControl
            checked={Boolean(settings.appearance.reduceMotion)}
            label={t('settingReduceMotion')}
            onChange={(v) =>
              onPatchSettings({ appearance: { ...settings.appearance, reduceMotion: v } })
            }
          />
        ),
      },
      {
        id: 'tools-default-terminal',
        section: 'tools',
        label: t('settingDefaultTerminal'),
        keywords: `${t('settingDefaultTerminal')} terminal shell cmd powershell pwsh git bash zsh`,
        help: t('settingDefaultTerminalHelp'),
        control: (() => {
          const recommended = availableTerminals.find((term) => term.recommended) ?? availableTerminals[0];
          const options = [
            {
              value: 'auto',
              label: recommended
                ? `${t('terminalAutoOption')} (${recommended.label})`
                : t('terminalAutoOption'),
            },
            ...availableTerminals.map((term) => ({
              value: term.id,
              label: term.recommended
                ? `${term.label} (${t('terminalRecommendedTag')})`
                : term.label,
            })),
          ];
          const currentVal = settings.tools?.defaultTerminal ?? 'auto';
          const effectiveVal = options.some((o) => o.value === currentVal) ? currentVal : 'auto';
          return (
            <GhostSelectControl
              value={effectiveVal}
              options={options}
              onChange={(v) =>
                onPatchSettings({
                  tools: { ...(settings.tools ?? { defaultTerminal: 'auto' }), defaultTerminal: v },
                })
              }
            />
          );
        })(),
      },
      {
        id: 'tools-parallel-limit',
        section: 'tools',
        label: t('settingParallelLimit'),
        keywords: `${t('settingParallelLimit')} parallel`,
        control: (
          <GhostSelectControl
            value={String(settings.compaction.maxParallelToolCalls)}
            options={[
              { value: '4', label: `4 ${t('parallelSuffix')}` },
              { value: '10', label: `10 ${t('parallelSuffix')}` },
              { value: '16', label: `16 ${t('parallelSuffix')}` },
            ]}
            onChange={(v) =>
              onPatchSettings({
                compaction: { ...settings.compaction, maxParallelToolCalls: Number(v) },
              })
            }
          />
        ),
      },
    ],
    [settings, availableTerminals, onPatchSettings, t]
  );

  if (!modalPresence.present) return null;

  const trimmedQuery = filterQuery.trim().toLowerCase();
  const browserCardKeywords =
    `${t('browserPluginTitle')} ${t('browserPluginDesc')} browser plugin extension chrome edge 浏览器插件 扩展`.toLowerCase();
  const showBrowserPluginCard = trimmedQuery
    ? browserCardKeywords.includes(trimmedQuery)
    : activeSection === 'tools';
  const visibleRows = trimmedQuery
    ? allRows.filter(
        (r) =>
          r.label.toLowerCase().includes(trimmedQuery) ||
          r.keywords.toLowerCase().includes(trimmedQuery)
      )
    : activeSection === 'models' || activeSection === 'usage'
      ? []
      : allRows.filter((r) => r.section === activeSection);
  const browserEnabled = Boolean(
    browserBridgeStatus?.enabled ?? settings.tools?.browserControl?.enabled
  );
  const browserConnected = Boolean(browserBridgeStatus?.connected);
  const browserPaused = Boolean(browserBridgeStatus?.paused);

  const handleToggleBrowser = async (nextEnabled: boolean) => {
    if (!onToggleBrowserControl || browserBusy) return;
    setBrowserBusy(true);
    try {
      await onToggleBrowserControl(nextEnabled);
    } catch (err) {
      onNotify?.('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBrowserBusy(false);
    }
  };

  const handleCopyBrowserToken = () => {
    const token = browserBridgeStatus?.authToken;
    if (!token) return;
    void navigator.clipboard?.writeText(token).then(() => {
      onNotify?.('info', t('browserPluginTokenCopiedToast'));
    });
  };

  const browserPluginCardNode = showBrowserPluginCard ? (
    <div className="browser-plugin-card" data-enabled={browserEnabled ? 'true' : 'false'}>
      <div className="browser-plugin-card-main">
        <div className="browser-plugin-copy">
          <div className="browser-plugin-title-row">
            <span className="browser-plugin-title">{t('browserPluginTitle')}</span>
            {browserEnabled && (
              <span
                className={`browser-plugin-status ${
                  browserPaused
                    ? 'paused'
                    : browserConnected
                      ? 'connected'
                      : 'waiting'
                }`}
              >
                <span className="browser-plugin-status-dot" />
                <span>
                  {browserPaused
                    ? t('browserPluginPaused')
                    : browserConnected
                      ? t('browserPluginConnected')
                      : t('browserPluginWaiting')}
                </span>
              </span>
            )}
          </div>
          <p className="browser-plugin-desc">{t('browserPluginDesc')}</p>
          {browserEnabled && browserBridgeStatus && (
            <div className="browser-plugin-meta-row">
              <span className="browser-plugin-meta-item">
                {t('browserPluginPortMeta').replace('{port}', String(browserBridgeStatus.port))}
              </span>
              {browserBridgeStatus.authToken && (
                <button
                  type="button"
                  className="browser-plugin-token-btn"
                  onClick={handleCopyBrowserToken}
                >
                  <Copy size={11.5} strokeWidth={1.6} />
                  <span>{t('browserPluginCopyToken')}</span>
                </button>
              )}
            </div>
          )}
        </div>

        <div className="browser-plugin-actions">
          {!browserEnabled ? (
            <button
              type="button"
              className="browser-plugin-primary-btn"
              disabled={browserBusy}
              onClick={() => void handleToggleBrowser(true)}
            >
              {t('browserPluginEnableBtn')}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="browser-plugin-secondary-btn"
                onClick={() => void onOpenBrowserExtension?.()}
              >
                <FolderOpen size={13} strokeWidth={1.6} />
                <span>{t('browserPluginGetExtension')}</span>
              </button>
              <ToggleControl
                checked={browserEnabled}
                label={t('browserPluginTitle')}
                onChange={(v) => void handleToggleBrowser(v)}
              />
            </>
          )}
        </div>
      </div>
    </div>
  ) : null;

  const pluginSections = slotRegistry.getSlot('settings.section');

  const sectionTitleKey: Record<SettingsSectionId, I18nKey> = {
    appearance: 'settingsAppearance',
    models: 'settingsModels',
    tools: 'settingsTools',
    usage: 'settingsUsage',
  };

  return (
    <div
      className="modal-scrim"
      data-state={modalPresence.state}
      onAnimationEnd={modalPresence.onAnimationEnd}
      role="dialog"
      aria-modal="true"
      aria-label={t('settings')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="settings-modal">
        <div className="settings-header">
          <div className="settings-header-title">
            <BrandSettingsIcon size={16} strokeWidth={1.65} />
            <span>{t('settings')}</span>
          </div>
          <button type="button" className="icon-btn" aria-label={t('close')} onClick={onClose}>
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>

        <div className="settings-body">
          <nav className="settings-rail" aria-label={t('settings')}>
            <div className="search-input-container" style={{ marginBottom: 10 }}>
              <BrandStepSearchIcon size={14} strokeWidth={1.65} className="search-input-icon" />
              <input
                type="text"
                className="soft-search-input"
                aria-label={t('searchPlaceholder')}
                placeholder={t('searchPlaceholder')}
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
              />
            </div>

            {RAIL_GROUPS.map((group, gIdx) => (
              <React.Fragment key={gIdx}>
                {gIdx > 0 && <div className="settings-inset-divider" />}
                <div className="settings-rail-group">
                  {group.map((item) => {
                    const Icon = item.icon;
                    const active = !trimmedQuery && activeSection === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`settings-rail-item ${active ? 'active' : ''}`}
                        onClick={() => {
                          setFilterQuery('');
                          setActiveSection(item.id);
                        }}
                      >
                        <Icon size={15} strokeWidth={1.5} />
                        <span>{t(item.labelKey)}</span>
                      </button>
                    );
                  })}
                </div>
              </React.Fragment>
            ))}
          </nav>

          <div className="settings-detail">
            <div key={trimmedQuery ? 'search' : activeSection} className="viewport-enter">
            <h3 className="settings-section-title">
              {trimmedQuery
                ? `${t('settingsFilterResults')} (${visibleRows.length + (showBrowserPluginCard ? 1 : 0)})`
                : t(sectionTitleKey[activeSection])}
            </h3>

            {!trimmedQuery && activeSection === 'usage' ? (
              <UsageAnalyticsPanel data={analyticsData} loading={analyticsLoading} />
            ) : !trimmedQuery && activeSection === 'models' ? (
              <div>
                {providers.length === 0 ? (
                  <div className="local-empty-state" style={{ marginBottom: 14 }}>
                    {t('configuredProvidersEmpty')}
                  </div>
                ) : (
                  <div className="provider-list">
                    {providers.map((p) => (
                      <ProviderAccordionCard
                        key={p.id}
                        provider={p}
                        credentialStatus={credentialsStatus[p.apiKeyEnv]}
                        onUpdate={onUpdateProvider}
                        onRemove={onRemoveProvider}
                        onProbe={onProbeEndpoint}
                        onNotify={onNotify}
                      />
                    ))}
                  </div>
                )}

                {!addPanelOpen ? (
                  <button
                    type="button"
                    className="btn-pill-primary"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 34 }}
                    onClick={() => setAddPanelOpen(true)}
                  >
                    <Plus size={15} strokeWidth={1.8} />
                    <span>{t('addProviderBtn')}</span>
                  </button>
                ) : (
                  <div className="provider-well">
                    <div className="segmented-track" role="tablist">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={addMode === 'third-party'}
                        className={`segmented-btn ${addMode === 'third-party' ? 'active' : ''}`}
                        onClick={() => switchAddMode('third-party')}
                      >
                        {t('tabThirdParty')}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={addMode === 'custom'}
                        className={`segmented-btn ${addMode === 'custom' ? 'active' : ''}`}
                        onClick={() => switchAddMode('custom')}
                      >
                        {t('tabCustomApi')}
                      </button>
                    </div>

                    {addMode === 'third-party' ? (
                      <div className="well-field">
                        <label className="well-field-label">{t('providerSelectLabel')}</label>
                        <CustomSelect
                          fullWidth
                          value={presetKey}
                          options={THIRD_PARTY_PLATFORMS.map((opt) => ({
                            value: opt.id,
                            label: opt.label,
                          }))}
                          onChange={(val) => selectThirdPartyPreset(val)}
                        />
                      </div>
                    ) : (
                      <>
                        <div className="well-field">
                          <label className="well-field-label">{t('providerNameLabel')}</label>
                          <input
                            type="text"
                            className="well-input"
                            placeholder={t('providerNamePlaceholder')}
                            value={customName}
                            onChange={(e) => setCustomName(e.target.value)}
                          />
                        </div>
                        <div className="well-field">
                          <label className="well-field-label">{t('providerProtocolLabel')}</label>
                          <CustomSelect
                            fullWidth
                            value={customProtocol}
                            options={[
                              { value: 'openai', label: t('protocolOpenAI') },
                              { value: 'anthropic', label: t('protocolAnthropic') },
                            ]}
                            onChange={(val) =>
                              setCustomProtocol(val as 'openai' | 'anthropic')
                            }
                          />
                        </div>
                      </>
                    )}

                    <div className="well-field">
                      <label className="well-field-label">{t('providerBaseUrlLabel')}</label>
                      <input
                        type="text"
                        className="well-input"
                        placeholder={t('providerBaseUrlPlaceholder')}
                        value={baseUrl}
                        onChange={(e) => setBaseUrl(e.target.value)}
                      />
                    </div>

                    <div className="well-field">
                      <label className="well-field-label">{t('providerApiKeyLabel')}</label>
                      <input
                        type="password"
                        className="well-input"
                        placeholder={t('providerApiKeyPlaceholder')}
                        value={apiKey}
                        onChange={(e) => setApiKey(e.target.value)}
                      />
                    </div>

                    <div className="well-field">
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                        }}
                      >
                        <label className="well-field-label">{t('providerModelsLabel')}</label>
                        <button
                          type="button"
                          className="ghost-dropdown-btn"
                          style={{ height: 24, fontSize: 12 }}
                          disabled={probing || !baseUrl.trim()}
                          onClick={() => void handleProbe()}
                        >
                          <RefreshCw size={12} strokeWidth={1.6} className={probing ? 'btn-spin' : undefined} />
                          <span>{probing ? t('probingModels') : t('probeModelsBtn')}</span>
                        </button>
                      </div>
                      <input
                        type="text"
                        className="well-input"
                        placeholder={t('providerModelsPlaceholder')}
                        value={modelsText}
                        onChange={(e) => setModelsText(e.target.value)}
                      />
                      {probeMsg && <span className="muted-note">{probeMsg}</span>}
                    </div>

                    {formError && (
                      <div style={{ color: 'var(--status-danger)', fontSize: 12 }}>{formError}</div>
                    )}

                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                      <button
                        type="button"
                        className="btn-outline"
                        onClick={() => {
                          setAddPanelOpen(false);
                          setFormError('');
                        }}
                      >
                        {t('cancel')}
                      </button>
                      <button
                        type="button"
                        className="btn-pill-primary"
                        style={{ height: 32 }}
                        onClick={() => void handleConfirmAddProvider()}
                      >
                        {t('saveProviderBtn')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : visibleRows.length === 0 && !browserPluginCardNode ? (
              <div className="local-empty-state">{t('settingsNoMatches')}</div>
            ) : (
              <>
                {browserPluginCardNode}
                {visibleRows.length > 0 && (
                  <div className="settings-list">
                    {visibleRows.map((row) => (
                      <div className="settings-row" key={row.id}>
                        <div className="settings-row-label-wrap">
                          <span className="settings-row-label">{row.label}</span>
                          {row.help && <HelpTrigger text={row.help} />}
                        </div>
                        <div>{row.control}</div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}

            {!trimmedQuery &&
              pluginSections.map((slot) => (
                <div key={slot.id} style={{ marginTop: 20 }}>
                  <h3 className="settings-section-title">{slot.title}</h3>
                  {slot.render({ settings, onPatchSettings })}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <ModelPickerModal
        open={addPickerOpen}
        models={addPickerModels}
        existingIds={modelsText
          .split(/[,，\n]+/)
          .map((s) => s.trim())
          .filter(Boolean)}
        onConfirm={handleConfirmAddPickerModels}
        onClose={() => setAddPickerOpen(false)}
      />
    </div>
  );
};
