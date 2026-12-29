import crypto from 'node:crypto';

export const LITE_CODE_APP_VERSION = '0.5.1';

/**
 * Round-30 P0: Explicit client User-Agent header so requests to OpenCode Go and other
 * strict gateways never send empty UA or generic library UAs (`undici`, `node-fetch`, `OpenAI/JS`).
 */
export function buildClientUserAgent(appVersion = LITE_CODE_APP_VERSION): string {
  const ver = String(appVersion || LITE_CODE_APP_VERSION).trim() || LITE_CODE_APP_VERSION;
  return `LiteCode/${ver}`;
}

/**
 * Round-30 P0: Dynamic hostname match for OpenCode Go / Zen endpoints.
 * Matches `opencode.ai` and any subdomain (`*.opencode.ai`) regardless of user's custom provider name.
 */
export function isOpenCodeEndpoint(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return hostname === 'opencode.ai' || hostname.endsWith('.opencode.ai');
  } catch {
    return false;
  }
}

/**
 * Round-30 P0: Deterministic single-session `x-opencode-session` value (`ses_<32 lowercase hex>`).
 * - Identical across every turn & background auxiliary request within the same session
 * - Distinct for every new session
 */
export function deriveOpenCodeSessionHeader(sessionId: string): string {
  const clean = String(sessionId ?? '').trim();
  const digest = crypto.createHash('sha256').update(clean || 'default', 'utf8').digest('hex');
  return `ses_${digest.slice(0, 32)}`;
}

/**
 * Constructs protocol HTTP headers with explicit `User-Agent` and automatic
 * `x-opencode-session` injection for all `opencode.ai` / `*.opencode.ai` endpoints.
 */
export function buildProtocolRequestHeaders(params: {
  url: string;
  baseHeaders: Record<string, string>;
  sessionId?: string;
  fallbackScope?: string;
  appVersion?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    ...params.baseHeaders,
    'User-Agent': buildClientUserAgent(params.appVersion),
  };

  if (isOpenCodeEndpoint(params.url)) {
    const seed = params.sessionId?.trim() || params.fallbackScope?.trim() || '';
    if (seed) {
      headers['x-opencode-session'] = deriveOpenCodeSessionHeader(seed);
    }
  }

  return headers;
}

export interface FormattedLlmError {
  summary: string;
  rawDetail?: string;
  errorType?: string;
  errorCode?: string;
}

function extractFirstString(candidates: unknown[]): string {
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function stripHtmlErrorPage(raw: string): string {
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch && titleMatch[1]?.trim()) {
    return titleMatch[1].replace(/\s+/g, ' ').trim();
  }
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Round-30 P1: Unified API error parser & formatter.
 * - Parses JSON error bodies (`error.message`, `message`, `detail`, `msg`, `error_description`)
 * - Produces clean, untruncated human-readable error summaries
 * - Preserves full pretty-printed raw JSON in `rawDetail` for collapsible UI inspection
 */
export function formatLlmError(status: number, rawBody: string): FormattedLlmError {
  const trimmed = String(rawBody ?? '').replace(/^\uFEFF/, '').trim();
  const statusLabel = Number.isFinite(status) && status > 0 ? String(status) : 'unknown';

  let extractedMsg = '';
  let errorType = '';
  let errorCode = '';
  let prettyRaw: string | undefined;

  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, any>;
      if (parsed && typeof parsed === 'object') {
        const errObj =
          parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
            ? (parsed.error as Record<string, any>)
            : null;
        extractedMsg = extractFirstString([
          errObj?.message,
          errObj?.detail,
          errObj?.msg,
          typeof parsed.error === 'string' ? parsed.error : undefined,
          parsed.message,
          parsed.detail,
          parsed.msg,
          parsed.error_description,
          Array.isArray(parsed.errors) && parsed.errors[0]
            ? (parsed.errors[0].message ?? parsed.errors[0].detail)
            : undefined,
        ]);
        errorType = extractFirstString([errObj?.type, parsed.type]);
        errorCode = extractFirstString([
          errObj?.code !== undefined && errObj?.code !== null ? String(errObj.code) : '',
          parsed.code !== undefined && parsed.code !== null ? String(parsed.code) : '',
        ]);
        prettyRaw = JSON.stringify(parsed, null, 2).slice(0, 16_384);
      }
    } catch {
      // Non-JSON body (plain text or HTML gateway error)
      if (/<!doctype\s+html|<html[\s>]/i.test(trimmed)) {
        extractedMsg = stripHtmlErrorPage(trimmed);
        prettyRaw = trimmed.slice(0, 16_384);
      } else {
        extractedMsg = trimmed.replace(/\s+/g, ' ');
        if (trimmed.length > 320 || trimmed.includes('\n')) {
          prettyRaw = trimmed.slice(0, 16_384);
        }
      }
    }
  }

  const codeTag = errorCode || errorType;
  let coreMsg = extractedMsg;
  if (!coreMsg) {
    if (status === 401) coreMsg = 'API 密钥无效或未授权，请检查密钥配置';
    else if (status === 402) coreMsg = '当前模型需使用余额计费，请切换至可用订阅模型或充值';
    else if (status === 403) coreMsg = '无权访问该模型或端点，请检查账户权限与套餐状态';
    else if (status === 404) coreMsg = '请求的模型或接口路径不存在，请核对 Base URL 与模型 ID';
    else if (status === 429) coreMsg = '触发速率限制，请稍后重试';
    else if (status >= 500) coreMsg = '上游模型服务暂时不可用，请稍后重试';
    else coreMsg = '上游接口返回异常响应';
  } else if (
    status === 402 &&
    /balance|credit|payment|billing|add_balance|insufficient|plan/i.test(coreMsg)
  ) {
    coreMsg = `当前模型需使用余额计费，请切换至可用订阅模型或充值（${coreMsg}）`;
  } else if (
    codeTag &&
    !coreMsg.toLowerCase().includes(codeTag.toLowerCase()) &&
    !/^(?:error|invalid_request_error|api_error)$/i.test(codeTag)
  ) {
    coreMsg = `[${codeTag}] ${coreMsg}`;
  }

  let prefix = `请求失败 (${statusLabel})`;
  if (status === 401 || status === 403) prefix = `鉴权失败 (${statusLabel})`;
  else if (status === 429) prefix = `请求过于频繁 (${statusLabel})`;

  return {
    summary: `${prefix}：${coreMsg}`,
    rawDetail: prettyRaw,
    errorType: errorType || undefined,
    errorCode: errorCode || undefined,
  };
}
