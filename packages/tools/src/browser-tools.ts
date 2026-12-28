import { buildTool } from './factory.js';
import type {
  BrowserActionResult,
  BrowserControlBridge,
  BrowserOpenResult,
  BrowserScreenshotResult,
  BrowserSnapshotResult,
  BuiltTool,
  ToolRunContext,
} from './types.js';

export const BROWSER_TOOL_NAMES = [
  'browser_open',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_scroll',
  'browser_screenshot',
] as const;

function requireBridge(ctx: ToolRunContext): BrowserControlBridge {
  const bridge = ctx.browserControl;
  if (!bridge || !bridge.isEnabled()) {
    throw new Error(
      '后台浏览器控制未开启：请在「设置 -> 工具与编排 -> 浏览器插件」中开启并连接 Chrome / Edge 扩展程序。'
    );
  }
  return bridge;
}

function formatSnapshotForModel(snap: BrowserSnapshotResult): string {
  const lines: string[] = [
    `Browser Snapshot [tabId=${snap.tabId}]`,
    `Title: ${snap.title || '(untitled)'}`,
    `URL: ${snap.url}`,
    `Viewport: ${snap.viewport?.width ?? 1280}x${snap.viewport?.height ?? 800} | Scroll: (${snap.scroll?.x ?? 0}, ${snap.scroll?.y ?? 0}) / height=${snap.scroll?.scrollHeight ?? 0}`,
    `Interactive Elements (${snap.elements.length}):`,
  ];
  for (const el of snap.elements) {
    const attrs: string[] = [];
    if (el.href) attrs.push(`href="${el.href}"`);
    if (el.value) attrs.push(`value="${el.value}"`);
    if (typeof el.checked === 'boolean') attrs.push(`checked=${el.checked}`);
    if (el.disabled) attrs.push('disabled');
    const nameStr = el.name ? ` "${el.name}"` : '';
    const attrStr = attrs.length > 0 ? ` (${attrs.join(', ')})` : '';
    lines.push(`- [${el.refId}] ${el.role}${nameStr} <${el.tag}>${attrStr} @(${el.x},${el.y})`);
  }
  if (snap.textExcerpt) {
    lines.push('', 'Visible Text Excerpt:', snap.textExcerpt);
  }
  return lines.join('\n');
}

export function createBrowserTools(): BuiltTool<any, any>[] {
  const browserOpenTool = buildTool({
    name: 'browser_open',
    description:
      'Open or navigate to an http/https URL inside a silent background browser tab via the connected Chrome/Edge extension without stealing window focus or physical mouse.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Target http/https URL to open in a background tab',
        },
        newTab: {
          type: 'boolean',
          description: 'When true, open a brand-new background tab instead of reusing the current managed background tab',
        },
        timeoutMs: {
          type: 'number',
          description: 'Page load wait timeout in milliseconds (default 15000, max 30000)',
        },
      },
      required: ['url'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    isDestructive: () => false,
    allowRemote: true,
    timeoutMs: 35_000,
    async execute(args, ctx) {
      const bridge = requireBridge(ctx);
      const url = String(args.url ?? '').trim();
      if (!url) throw new Error('url is required');
      const res: BrowserOpenResult = await bridge.open(
        {
          url,
          newTab: Boolean(args.newTab),
          timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        },
        ctx.signal
      );
      return res as any;
    },
    renderForModel(_args, out: any) {
      return [
        {
          type: 'text',
          text: `Opened background tab [${out.tabId}]: ${out.title || '(untitled)'} (${out.url})`,
        },
      ];
    },
    presentCall(args) {
      return {
        kind: 'web',
        title: '后台打开网页',
        url: String(args.url ?? ''),
        subtitle: String(args.url ?? ''),
      };
    },
    presentResult(_args, meta: any) {
      return {
        kind: 'web',
        title: '后台打开网页',
        status: meta?.ok ? 'ok' : 'error',
        url: String(meta?.url ?? ''),
        summary: meta?.title ? `${meta.title} (${meta.url})` : String(meta?.url ?? ''),
        content: `tabId=${meta?.tabId ?? ''}\n${meta?.title ?? ''}\n${meta?.url ?? ''}`,
      };
    },
  });

  const browserSnapshotTool = buildTool({
    name: 'browser_snapshot',
    description:
      'Capture a concise accessibility & interactive DOM snapshot of the background browser tab, returning stable ref_id handles (e1, e2, ...) for subsequent browser_click, browser_type, and browser_scroll actions.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Optional specific managed tab ID' },
        maxElements: {
          type: 'number',
          description: 'Maximum number of interactive elements to include (default 120, max 300)',
        },
        includeText: {
          type: 'boolean',
          description: 'Include visible page text excerpt (default true)',
        },
      },
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    isDestructive: () => false,
    allowRemote: false,
    timeoutMs: 25_000,
    async execute(args, ctx) {
      const bridge = requireBridge(ctx);
      const snap = await bridge.snapshot(
        {
          tabId: typeof args.tabId === 'number' ? args.tabId : undefined,
          maxElements: typeof args.maxElements === 'number' ? args.maxElements : undefined,
          includeText: typeof args.includeText === 'boolean' ? args.includeText : true,
        },
        ctx.signal
      );
      return snap as any;
    },
    renderForModel(_args, out: any) {
      return [{ type: 'text', text: formatSnapshotForModel(out as BrowserSnapshotResult) }];
    },
    presentCall() {
      return { kind: 'web', title: '获取页面无障碍快照' };
    },
    presentResult(_args, meta: any) {
      const count = Array.isArray(meta?.elements) ? meta.elements.length : 0;
      return {
        kind: 'web',
        title: '获取页面无障碍快照',
        status: meta?.ok ? 'ok' : 'error',
        url: String(meta?.url ?? ''),
        summary: `${meta?.title || meta?.url || '页面'} · ${count} 个可交互元素`,
        content: formatSnapshotForModel({
          ok: Boolean(meta?.ok),
          tabId: Number(meta?.tabId ?? 0),
          url: String(meta?.url ?? ''),
          title: String(meta?.title ?? ''),
          viewport: meta?.viewport ?? { width: 1280, height: 800 },
          scroll: meta?.scroll ?? { x: 0, y: 0, scrollHeight: 0 },
          elements: Array.isArray(meta?.elements) ? meta.elements : [],
          textExcerpt: typeof meta?.textExcerpt === 'string' ? meta.textExcerpt : '',
        }),
      };
    },
  });

  const browserClickTool = buildTool({
    name: 'browser_click',
    description:
      'Click an interactive element in the background browser tab by ref_id (from browser_snapshot) or viewport coordinates (x, y) using trusted CDP mouse events without moving the physical cursor.',
    inputSchema: {
      type: 'object',
      properties: {
        ref_id: {
          type: 'string',
          description: 'Stable element ref_id from browser_snapshot (e.g. "e12")',
        },
        x: { type: 'number', description: 'Optional viewport X coordinate if ref_id is omitted' },
        y: { type: 'number', description: 'Optional viewport Y coordinate if ref_id is omitted' },
        button: {
          type: 'string',
          enum: ['left', 'right', 'middle'],
          description: 'Mouse button (default "left")',
        },
        clickCount: {
          type: 'number',
          description: 'Click count (1 = single click, 2 = double click)',
        },
        tabId: { type: 'number', description: 'Optional specific managed tab ID' },
      },
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    isDestructive: () => false,
    allowRemote: true,
    timeoutMs: 25_000,
    async execute(args, ctx) {
      const bridge = requireBridge(ctx);
      const refId =
        typeof args.ref_id === 'string' && args.ref_id.trim()
          ? args.ref_id.trim()
          : typeof args.refId === 'string' && args.refId.trim()
            ? args.refId.trim()
            : undefined;
      const res: BrowserActionResult = await bridge.click(
        {
          refId,
          x: typeof args.x === 'number' ? args.x : undefined,
          y: typeof args.y === 'number' ? args.y : undefined,
          button:
            args.button === 'right' || args.button === 'middle' ? args.button : 'left',
          clickCount: typeof args.clickCount === 'number' ? args.clickCount : 1,
          tabId: typeof args.tabId === 'number' ? args.tabId : undefined,
        },
        ctx.signal
      );
      return res as any;
    },
    renderForModel(_args, out: any) {
      const target = out.refId ? `ref_id=${out.refId} (${out.x},${out.y})` : `(${out.x},${out.y})`;
      return [
        {
          type: 'text',
          text: `Clicked ${target} on "${out.title || ''}" (${out.url || ''})`,
        },
      ];
    },
    presentCall(args) {
      const ref = String(args.ref_id ?? args.refId ?? '');
      return {
        kind: 'web',
        title: '后台点击元素',
        subtitle: ref ? `ref=${ref}` : `(${args.x ?? 0}, ${args.y ?? 0})`,
      };
    },
    presentResult(_args, meta: any) {
      const target = meta?.refId ? `ref=${meta.refId}` : `(${meta?.x ?? 0}, ${meta?.y ?? 0})`;
      return {
        kind: 'web',
        title: '后台点击元素',
        status: meta?.ok ? 'ok' : 'error',
        url: String(meta?.url ?? ''),
        summary: `已点击 ${target} · ${meta?.title || meta?.url || ''}`,
      };
    },
  });

  const browserTypeTool = buildTool({
    name: 'browser_type',
    description:
      'Focus an input/textarea/contenteditable element by ref_id (optional) and insert text in the background browser tab via trusted CDP input events (works reliably on modern SPA inputs and CJK text).',
    inputSchema: {
      type: 'object',
      properties: {
        ref_id: {
          type: 'string',
          description: 'Optional ref_id from browser_snapshot to click & focus before typing',
        },
        text: { type: 'string', description: 'Text content to type into the active element' },
        clear: {
          type: 'boolean',
          description: 'Clear existing input contents before typing (default false)',
        },
        submit: {
          type: 'boolean',
          description: 'Press Enter after typing (default false)',
        },
        tabId: { type: 'number', description: 'Optional specific managed tab ID' },
      },
      required: ['text'],
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    isDestructive: () => false,
    allowRemote: true,
    timeoutMs: 25_000,
    async execute(args, ctx) {
      const bridge = requireBridge(ctx);
      const refId =
        typeof args.ref_id === 'string' && args.ref_id.trim()
          ? args.ref_id.trim()
          : typeof args.refId === 'string' && args.refId.trim()
            ? args.refId.trim()
            : undefined;
      const res = await bridge.type(
        {
          refId,
          text: String(args.text ?? ''),
          clear: Boolean(args.clear),
          submit: Boolean(args.submit),
          tabId: typeof args.tabId === 'number' ? args.tabId : undefined,
        },
        ctx.signal
      );
      return res as any;
    },
    renderForModel(_args, out: any) {
      return [
        {
          type: 'text',
          text: `Typed ${out.typedChars ?? 0} chars${out.refId ? ` into ${out.refId}` : ''}${out.submitted ? ' and pressed Enter' : ''} on ${out.url || ''}`,
        },
      ];
    },
    presentCall(args) {
      const ref = String(args.ref_id ?? args.refId ?? '');
      const preview = String(args.text ?? '').slice(0, 32);
      return {
        kind: 'web',
        title: '后台输入文本',
        subtitle: ref ? `${ref} · "${preview}"` : `"${preview}"`,
      };
    },
    presentResult(_args, meta: any) {
      return {
        kind: 'web',
        title: '后台输入文本',
        status: meta?.ok ? 'ok' : 'error',
        url: String(meta?.url ?? ''),
        summary: `已输入 ${meta?.typedChars ?? 0} 字符${meta?.submitted ? '并回车提交' : ''}`,
      };
    },
  });

  const browserScrollTool = buildTool({
    name: 'browser_scroll',
    description:
      'Scroll the background browser tab (or a specific container ref_id) via trusted CDP mouseWheel events.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: {
          type: 'string',
          enum: ['down', 'up', 'left', 'right'],
          description: 'Scroll direction (default "down")',
        },
        amount: {
          type: 'number',
          description: 'Scroll distance in CSS pixels (default 520, range 60-4000)',
        },
        ref_id: {
          type: 'string',
          description: 'Optional element ref_id to scroll over',
        },
        tabId: { type: 'number', description: 'Optional specific managed tab ID' },
      },
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    isDestructive: () => false,
    allowRemote: true,
    timeoutMs: 20_000,
    async execute(args, ctx) {
      const bridge = requireBridge(ctx);
      const refId =
        typeof args.ref_id === 'string' && args.ref_id.trim()
          ? args.ref_id.trim()
          : typeof args.refId === 'string' && args.refId.trim()
            ? args.refId.trim()
            : undefined;
      const dir =
        args.direction === 'up' || args.direction === 'left' || args.direction === 'right'
          ? args.direction
          : 'down';
      const res = await bridge.scroll(
        {
          direction: dir,
          amount: typeof args.amount === 'number' ? args.amount : 520,
          refId,
          tabId: typeof args.tabId === 'number' ? args.tabId : undefined,
        },
        ctx.signal
      );
      return res as any;
    },
    renderForModel(_args, out: any) {
      return [
        {
          type: 'text',
          text: `Scrolled ${out.direction || 'down'} by ${out.amount || 520}px -> scroll=(${out.scroll?.x ?? 0}, ${out.scroll?.y ?? 0}) / height=${out.scroll?.scrollHeight ?? 0}`,
        },
      ];
    },
    presentCall(args) {
      return {
        kind: 'web',
        title: '后台滚动页面',
        subtitle: `${String(args.direction ?? 'down')} ${Number(args.amount ?? 520)}px`,
      };
    },
    presentResult(_args, meta: any) {
      return {
        kind: 'web',
        title: '后台滚动页面',
        status: meta?.ok ? 'ok' : 'error',
        url: String(meta?.url ?? ''),
        summary: `已滚动至 (${meta?.scroll?.x ?? 0}, ${meta?.scroll?.y ?? 0})`,
      };
    },
  });

  const browserScreenshotTool = buildTool({
    name: 'browser_screenshot',
    description:
      'Capture a silent screenshot of the controlled background browser tab via trusted CDP Page.captureScreenshot without bringing the browser to the foreground.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Optional specific managed tab ID' },
        fullPage: {
          type: 'boolean',
          description: 'Capture full scrollable page beyond current viewport (default false)',
        },
        format: {
          type: 'string',
          enum: ['jpeg', 'png'],
          description: 'Image format (default "jpeg")',
        },
      },
    },
    outputSchema: { type: 'object' },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    isDestructive: () => false,
    allowRemote: false,
    timeoutMs: 30_000,
    async execute(args, ctx) {
      const bridge = requireBridge(ctx);
      const shot: BrowserScreenshotResult = await bridge.screenshot(
        {
          tabId: typeof args.tabId === 'number' ? args.tabId : undefined,
          fullPage: Boolean(args.fullPage),
          format: args.format === 'png' ? 'png' : 'jpeg',
        },
        ctx.signal
      );
      return shot as any;
    },
    renderForModel(_args, out: any) {
      const text = [
        `Browser Screenshot [tabId=${out.tabId ?? ''}] (${out.width ?? 1280}x${out.height ?? 800})`,
        `Title: ${out.title || '(untitled)'}`,
        `URL: ${out.url || ''}`,
      ].join('\n');
      const blocks: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; mimeType: string; base64: string; sourceTool?: string }
      > = [{ type: 'text', text }];
      if (typeof out.imageBase64 === 'string' && out.imageBase64.length > 0) {
        blocks.push({
          type: 'image',
          mimeType: out.mimeType || 'image/jpeg',
          base64: out.imageBase64,
          sourceTool: 'browser_screenshot',
        });
      }
      return blocks;
    },
    presentCall() {
      return { kind: 'web', title: '后台网页截图' };
    },
    presentResult(_args, meta: any) {
      const w = Number(meta?.width ?? 1280);
      const h = Number(meta?.height ?? 800);
      const cardMeta: Record<string, any> = {
        width: w,
        height: h,
      };
      if (typeof meta?.mimeType === 'string' && meta.mimeType) {
        cardMeta.captureMimeType = meta.mimeType;
      }
      if (typeof meta?.captureAttachmentId === 'string' && meta.captureAttachmentId) {
        cardMeta.captureAttachmentId = meta.captureAttachmentId;
      }
      if (typeof meta?.captureMediaUrl === 'string' && meta.captureMediaUrl) {
        cardMeta.captureMediaUrl = meta.captureMediaUrl;
      }
      if (typeof meta?.captureLocalPath === 'string' && meta.captureLocalPath) {
        cardMeta.captureLocalPath = meta.captureLocalPath;
      }
      if (typeof meta?.title === 'string' && meta.title) {
        cardMeta.pageTitle = meta.title;
      }
      return {
        kind: 'web',
        title: '后台网页截图',
        status: meta?.ok ? 'ok' : 'error',
        url: String(meta?.url ?? ''),
        summary: meta?.ok ? `截图完成 (${w}x${h}) · ${meta?.title || meta?.url || ''}` : '截图失败',
        meta: cardMeta,
      };
    },
  });

  return [
    browserOpenTool,
    browserSnapshotTool,
    browserClickTool,
    browserTypeTool,
    browserScrollTool,
    browserScreenshotTool,
  ];
}
