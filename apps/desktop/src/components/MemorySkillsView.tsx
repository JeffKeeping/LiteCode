import React, { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { useI18n } from '../i18n';
import type { MemoryRecord, SkillDefinition } from '../types';
import { BrandMemorySkillsIcon, BrandThinkingIcon } from './BrandIcons';

interface MemorySkillsViewProps {
  memories: MemoryRecord[];
  skills: SkillDefinition[];
  onSaveMemory: (input: {
    category: 'user' | 'feedback' | 'project' | 'reference';
    title: string;
    description: string;
    body: string;
  }) => Promise<void>;
  onDeleteMemory: (id: string) => Promise<void>;
  onRunAutoDream: () => Promise<void>;
  onToggleSkill: (id: string, enabled: boolean) => Promise<void>;
}

export const MemorySkillsView: React.FC<MemorySkillsViewProps> = ({
  memories,
  skills,
  onSaveMemory,
  onDeleteMemory,
  onRunAutoDream,
  onToggleSkill,
}) => {
  const { t } = useI18n();
  const [category, setCategory] = useState<'user' | 'feedback' | 'project' | 'reference'>('user');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [dreamStatus, setDreamStatus] = useState('');

  const categoryLabel = (cat: MemoryRecord['category']) => {
    switch (cat) {
      case 'user':
        return t('memoryCatUser');
      case 'feedback':
        return t('memoryCatFeedback');
      case 'project':
        return t('memoryCatProject');
      case 'reference':
        return t('memoryCatReference');
    }
  };

  const scopeLabel = (scope: SkillDefinition['scope']) => {
    switch (scope) {
      case 'global':
        return t('scopeGlobal');
      case 'project':
        return t('scopeProject');
      case 'agent':
        return t('scopeAgent');
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !body.trim()) return;
    await onSaveMemory({
      category,
      title: title.trim(),
      description: body.trim().slice(0, 100),
      body: body.trim(),
    });
    setTitle('');
    setBody('');
  };

  return (
    <div className="conversation-scroll">
      <div className="conversation-inner" style={{ maxWidth: 800 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>{t('memoryHeading')}</h2>
          <button
            type="button"
            className="btn-pill-secondary"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            onClick={async () => {
              setDreamStatus(t('memoryAutoDreamRunning'));
              await onRunAutoDream();
              setDreamStatus(t('memoryAutoDreamDone'));
              setTimeout(() => setDreamStatus(''), 2500);
            }}
          >
            <BrandThinkingIcon size={14.5} strokeWidth={1.65} />
            <span>{t('memoryAutoDream')}</span>
          </button>
        </div>

        {dreamStatus && <div className="muted-note">{dreamStatus}</div>}

        <form
          onSubmit={(e) => void handleAdd(e)}
          style={{
            padding: 14,
            borderRadius: 12,
            border: '1px solid var(--hairline-strong)',
            background: 'var(--bg-composer)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', gap: 8 }}>
            <select
              className="soft-filled-input"
              style={{ width: 132 }}
              value={category}
              onChange={(e) => setCategory(e.target.value as any)}
            >
              <option value="user">{t('memoryCatUser')}</option>
              <option value="feedback">{t('memoryCatFeedback')}</option>
              <option value="project">{t('memoryCatProject')}</option>
              <option value="reference">{t('memoryCatReference')}</option>
            </select>
            <input
              type="text"
              className="soft-filled-input"
              style={{ flex: 1 }}
              placeholder={t('memoryTitlePlaceholder')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <button
              type="submit"
              className="btn-pill-primary"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            >
              <Plus size={14} />
              <span>{t('memoryAdd')}</span>
            </button>
          </div>
          <textarea
            className="soft-filled-input"
            style={{ width: '100%', height: 64, padding: 10, resize: 'vertical' }}
            placeholder={t('memoryBodyPlaceholder')}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
        </form>

        <div>
          <h3 className="settings-section-title">
            {t('memoryListHeading')} ({memories.length})
          </h3>
          {memories.length === 0 ? (
            <div className="local-empty-state">{t('memoryEmpty')}</div>
          ) : (
            <div className="settings-list">
              {memories.map((m) => (
                <div className="settings-row" key={m.id}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="tonal-meta-chip">{categoryLabel(m.category)}</span>
                      <span style={{ fontWeight: 500 }}>{m.title}</span>
                    </div>
                    <div className="muted-note" style={{ marginTop: 4 }}>
                      {m.body.slice(0, 180)}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => void onDeleteMemory(m.id)}
                  >
                    <Trash2 size={14} strokeWidth={1.5} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div>
          <h3 className="settings-section-title">
            {t('skillsListHeading')} ({skills.length})
          </h3>
          <div className="settings-list">
            {skills.map((s) => (
              <div className="settings-row" key={s.id}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <BrandMemorySkillsIcon size={14.5} strokeWidth={1.65} color="var(--text-secondary)" />
                    <span style={{ fontWeight: 500 }}>{s.name}</span>
                    <span className="tonal-meta-chip">{scopeLabel(s.scope)}</span>
                  </div>
                  <div className="muted-note" style={{ marginTop: 3 }}>
                    {s.description}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={s.enabled}
                  className={`toggle-switch ${s.enabled ? 'on' : ''}`}
                  onClick={() => void onToggleSkill(s.id, !s.enabled)}
                >
                  <span className="toggle-thumb" />
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
