import React from 'react';
import { Cpu } from 'lucide-react';
import deepseekSvg from '../assets/vendor-icons/deepseek.svg?raw';
import claudeSvg from '../assets/vendor-icons/claude.svg?raw';
import geminiSvg from '../assets/vendor-icons/gemini.svg?raw';
import openaiSvg from '../assets/vendor-icons/openai.svg?raw';
import zhipuSvg from '../assets/vendor-icons/zhipu.svg?raw';
import kimiSvg from '../assets/vendor-icons/kimi.svg?raw';
import minimaxSvg from '../assets/vendor-icons/minimax.svg?raw';
import qwenSvg from '../assets/vendor-icons/qwen.svg?raw';
import stepfunSvg from '../assets/vendor-icons/stepfun.svg?raw';
import doubaoSvg from '../assets/vendor-icons/doubao.svg?raw';
import grokSvg from '../assets/vendor-icons/grok.svg?raw';
import { resolveVendorBrandId, type VendorBrandId } from '../utils/vendorBrandIcon';

function normalizeStaticVendorSvg(raw: string): string {
  // Keep authentic @lobehub/icons-static-svg paths verbatim; strip <title> so row tooltips stay clean
  return raw
    .replace(/<title>[\s\S]*?<\/title>/gi, '')
    .replace('<svg ', '<svg aria-hidden="true" focusable="false" ');
}

const VENDOR_SVG_MARKUP: Readonly<Record<VendorBrandId, string>> = {
  deepseek: normalizeStaticVendorSvg(deepseekSvg),
  claude: normalizeStaticVendorSvg(claudeSvg),
  gemini: normalizeStaticVendorSvg(geminiSvg),
  openai: normalizeStaticVendorSvg(openaiSvg),
  zhipu: normalizeStaticVendorSvg(zhipuSvg),
  kimi: normalizeStaticVendorSvg(kimiSvg),
  minimax: normalizeStaticVendorSvg(minimaxSvg),
  qwen: normalizeStaticVendorSvg(qwenSvg),
  stepfun: normalizeStaticVendorSvg(stepfunSvg),
  doubao: normalizeStaticVendorSvg(doubaoSvg),
  grok: normalizeStaticVendorSvg(grokSvg),
};

export interface VendorBrandIconProps {
  modelId: string;
  modelName?: string;
  size?: number;
  className?: string;
}

/**
 * Renders the authentic monochrome vendor brand icon bundled offline from
 * `@lobehub/icons-static-svg` (14x14px, fill bound to currentColor).
 * Falls back to Lucide `Cpu` for unknown/private models (zero hand-drawn SVGs).
 */
export const VendorBrandIcon: React.FC<VendorBrandIconProps> = React.memo(
  ({ modelId, modelName, size = 14, className }) => {
    const vendorId = resolveVendorBrandId(modelId, modelName);

    if (!vendorId) {
      return (
        <span
          className={`vendor-brand-icon fallback ${className ?? ''}`}
          style={{ width: size, height: size }}
          aria-hidden="true"
        >
          <Cpu size={size} strokeWidth={1.65} />
        </span>
      );
    }

    return (
      <span
        className={`vendor-brand-icon ${className ?? ''}`}
        data-vendor={vendorId}
        style={{ width: size, height: size, fontSize: size }}
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: VENDOR_SVG_MARKUP[vendorId] }}
      />
    );
  }
);
