import React from 'react';
import {
  Minus,
  PanelLeftOpen,
  Square,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';

interface TitleBarProps {
  title: string;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
}

export const TitleBar: React.FC<TitleBarProps> = React.memo(({
  title,
  sidebarCollapsed,
  onExpandSidebar,
}) => {
  const { t } = useI18n();
  const electron = window.liteAgentElectron;

  return (
    <header className="title-bar">
      <div className="title-bar-left">
        {sidebarCollapsed && (
          <button
            className="icon-btn"
            title={t('expandSidebar')}
            onClick={onExpandSidebar}
            aria-label={t('expandSidebar')}
          >
            <PanelLeftOpen size={16} strokeWidth={1.5} />
          </button>
        )}
        <span className="title-context">{title}</span>
      </div>

      <div className="title-bar-right">
        <div className="window-controls">
          <button
            className="win-ctrl-btn"
            title={t('minimize')}
            onClick={() => void electron?.minimize()}
            aria-label={t('minimize')}
          >
            <Minus size={14} strokeWidth={1.5} />
          </button>
          <button
            className="win-ctrl-btn"
            title={t('maximize')}
            onClick={() => void electron?.toggleMaximize()}
            aria-label={t('maximize')}
          >
            <Square size={12} strokeWidth={1.5} />
          </button>
          <button
            className="win-ctrl-btn close"
            title={t('close')}
            onClick={() => void electron?.close()}
            aria-label={t('close')}
          >
            <X size={15} strokeWidth={1.5} />
          </button>
        </div>
      </div>
    </header>
  );
});
