export type VendorBrandId =
  | 'deepseek'
  | 'claude'
  | 'gemini'
  | 'openai'
  | 'zhipu'
  | 'kimi'
  | 'minimax'
  | 'qwen'
  | 'stepfun'
  | 'doubao'
  | 'grok';

/**
 * Exact monochrome SVG source filenames extracted verbatim from
 * `@lobehub/icons-static-svg/icons/` (MIT license, zero hand-drawn paths).
 */
export const VENDOR_BRAND_SVG_FILES: Readonly<Record<VendorBrandId, string>> = {
  deepseek: 'deepseek.svg',
  claude: 'claude.svg',
  gemini: 'gemini.svg',
  openai: 'openai.svg',
  zhipu: 'zhipu.svg',
  kimi: 'kimi.svg',
  minimax: 'minimax.svg',
  qwen: 'qwen.svg',
  stepfun: 'stepfun.svg',
  doubao: 'doubao.svg',
  grok: 'grok.svg',
};

const OPENAI_O_SERIES_RE = /(?:^|[\s/_:-])o[134](?:$|[\s/_:.-]|-mini|-pro|-preview)/i;
const STEP_MODEL_RE = /(?:^|[\s/_:-])step(?:fun|\d|[-_]|$)/i;
const XAI_TOKEN_RE = /(?:^|[\s/_:-])x-?ai(?:$|[\s/_:-])/i;

/**
 * Resolves a model's authentic upstream vendor brand icon from its model ID (and optional display name),
 * independent of aggregator / relay provider names (e.g., OpenCode Go, OpenRouter, SiliconFlow).
 */
export function resolveVendorBrandId(
  modelId: string,
  modelName?: string
): VendorBrandId | null {
  const candidates = [modelId, modelName].filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0
  );

  for (const raw of candidates) {
    const s = raw.trim().toLowerCase();
    if (!s) continue;

    if (s.includes('deepseek')) return 'deepseek';
    if (s.includes('claude') || s.includes('anthropic')) return 'claude';
    if (s.includes('gemini')) return 'gemini';
    if (s.includes('glm') || s.includes('chatglm') || s.includes('zhipu')) return 'zhipu';
    if (s.includes('kimi') || s.includes('moonshot')) return 'kimi';
    if (s.includes('minimax') || s.includes('abab')) return 'minimax';
    if (s.includes('qwen') || s.includes('qwq')) return 'qwen';
    if (s.includes('stepfun') || STEP_MODEL_RE.test(s)) return 'stepfun';
    if (s.includes('doubao') || s.includes('bytedance')) return 'doubao';
    if (s.includes('grok') || XAI_TOKEN_RE.test(s)) return 'grok';
    if (s.includes('gpt') || s.includes('chatgpt') || OPENAI_O_SERIES_RE.test(s)) return 'openai';
    if (s.includes('google')) return 'gemini';
    if (s.includes('openai')) return 'openai';
  }

  return null;
}
