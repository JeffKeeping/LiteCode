import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Minus, X } from 'lucide-react';
import { BrandStepSearchIcon } from './BrandIcons';
import { VendorBrandIcon } from './VendorBrandIcon';
import { usePresence } from './Presence';
import { useI18n } from '../i18n';
import {
  computeSelectAllState,
  filterModelCandidates,
  toggleSelectAllVisible,
  type FetchedModelCandidate,
} from '../utils/modelPickerMerge';

export interface ModelPickerModalProps {
  open: boolean;
  models: FetchedModelCandidate[];
  existingIds: string[];
  onConfirm: (selectedIds: Set<string>) => void;
  onClose: () => void;
}

/**
 * Round-29 Full-List Multi-Select Model Picker Modal:
 * - Zero truncation: renders every model returned by `/v1/models`
 * - Real-time search filtering + scope-aware Select-All / Indeterminate / Deselect-All
 * - Pre-checks models already configured on the provider with an "已添加" badge
 * - Unified Presence enter/exit animations & restrained 1px cool-gray focus styling
 */
export const ModelPickerModal: React.FC<ModelPickerModalProps> = ({
  open,
  models,
  existingIds,
  onConfirm,
  onClose,
}) => {
  const { t } = useI18n();
  const presence = usePresence(open, 170);
  const [query, setQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const searchInputRef = useRef<HTMLInputElement>(null);
  const selectAllInputRef = useRef<HTMLInputElement>(null);

  const existingIdSet = useMemo(() => new Set(existingIds.map((id) => id.trim()).filter(Boolean)), [existingIds]);

  // Snapshot models/existingIds while exiting so closing animation never empties the list
  const [snapshotModels, setSnapshotModels] = useState<FetchedModelCandidate[]>(models);
  const [snapshotExisting, setSnapshotExisting] = useState<Set<string>>(existingIdSet);

  useEffect(() => {
    if (!open) return;
    setSnapshotModels(models);
    setSnapshotExisting(existingIdSet);
    const initial = new Set<string>();
    for (const m of models) {
      if (existingIdSet.has(m.id)) {
        initial.add(m.id);
      }
    }
    setSelectedIds(initial);
    setQuery('');
    const raf = requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open, models, existingIdSet]);

  // Capture Escape before parent SettingsModal so Esc closes ONLY the Model Picker
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  const displayedModels = open ? models : snapshotModels;
  const displayedExisting = open ? existingIdSet : snapshotExisting;
  const filteredModels = useMemo(
    () => filterModelCandidates(displayedModels, query),
    [displayedModels, query]
  );
  const visibleIds = useMemo(() => filteredModels.map((m) => m.id), [filteredModels]);
  const selectAllState = useMemo(
    () => computeSelectAllState(visibleIds, selectedIds),
    [visibleIds, selectedIds]
  );

  useEffect(() => {
    if (selectAllInputRef.current) {
      selectAllInputRef.current.indeterminate = selectAllState.indeterminate;
    }
  }, [selectAllState.indeterminate]);

  if (!presence.present) return null;

  const isFiltering = query.trim().length > 0;
  const totalCount = displayedModels.length;
  const selectedCount = selectedIds.size;

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleToggleAll = () => {
    setSelectedIds((prev) => toggleSelectAllVisible(visibleIds, prev));
  };

  const modalNode = (
    <div
      className="model-picker-scrim"
      data-state={presence.state}
      onAnimationEnd={presence.onAnimationEnd}
      role="dialog"
      aria-modal="true"
      aria-label={t('modelPickerTitle')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="model-picker-modal">
        {/* Header */}
        <div className="model-picker-header">
          <div className="model-picker-title-wrap">
            <h3 className="model-picker-title">{t('modelPickerTitle')}</h3>
            <span className="model-picker-total-badge">
              {t('modelPickerTotalBadge').replace('{count}', String(totalCount))}
            </span>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={t('close')}
            onClick={onClose}
          >
            <X size={15.5} strokeWidth={1.65} />
          </button>
        </div>

        {/* Toolbar: Search + Select All */}
        <div className="model-picker-toolbar">
          <div className="model-picker-search-wrap">
            <BrandStepSearchIcon size={13.5} strokeWidth={1.65} className="model-picker-search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              className="model-picker-search-input"
              placeholder={t('modelPickerSearchPlaceholder')}
              aria-label={t('modelPickerSearchPlaceholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="model-picker-search-clear"
                aria-label={t('close')}
                onClick={() => {
                  setQuery('');
                  searchInputRef.current?.focus();
                }}
              >
                <X size={12.5} strokeWidth={1.8} />
              </button>
            )}
          </div>

          <label className="model-picker-select-all">
            <input
              ref={selectAllInputRef}
              type="checkbox"
              className="model-picker-native-checkbox"
              checked={selectAllState.checked}
              disabled={visibleIds.length === 0}
              onChange={handleToggleAll}
            />
            <span
              className={`model-picker-checkbox-box ${
                selectAllState.checked || selectAllState.indeterminate ? 'active' : ''
              }`}
              aria-hidden="true"
            >
              {selectAllState.indeterminate ? (
                <Minus size={11} strokeWidth={2.6} />
              ) : selectAllState.checked ? (
                <Check size={11} strokeWidth={2.6} />
              ) : null}
            </span>
            <span className="model-picker-select-all-label">
              {isFiltering ? t('modelPickerSelectAllFiltered') : t('modelPickerSelectAll')}
            </span>
          </label>
        </div>

        {/* Full Scrollable Model List (Zero Truncation) */}
        <div className="model-picker-list" role="listbox" aria-multiselectable="true">
          {filteredModels.length === 0 ? (
            <div className="model-picker-empty">{t('modelPickerNoMatches')}</div>
          ) : (
            filteredModels.map((model) => {
              const isChecked = selectedIds.has(model.id);
              const isAdded = displayedExisting.has(model.id);
              return (
                <div
                  key={model.id}
                  role="option"
                  aria-selected={isChecked}
                  tabIndex={0}
                  className={`model-picker-row ${isChecked ? 'selected' : ''}`}
                  onClick={() => toggleOne(model.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      toggleOne(model.id);
                    }
                  }}
                >
                  <span
                    className={`model-picker-checkbox-box ${isChecked ? 'active' : ''}`}
                    aria-hidden="true"
                  >
                    {isChecked && <Check size={11} strokeWidth={2.6} />}
                  </span>
                  <VendorBrandIcon
                    modelId={model.id}
                    modelName={model.name}
                    size={14}
                    className={isChecked ? 'active' : undefined}
                  />
                  <span className="model-picker-row-id" title={model.id}>
                    {model.id}
                  </span>
                  {isAdded && (
                    <span className="model-picker-added-tag">{t('modelPickerAddedTag')}</span>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="model-picker-footer">
          <span className="model-picker-count">
            {t('modelPickerSelectedCount')
              .replace('{selected}', String(selectedCount))
              .replace('{total}', String(totalCount))}
          </span>
          <div className="model-picker-footer-actions">
            <button type="button" className="btn-outline" onClick={onClose}>
              {t('cancel')}
            </button>
            <button
              type="button"
              className="model-picker-confirm-btn"
              onClick={() => onConfirm(new Set(selectedIds))}
            >
              {t('confirm')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
};
