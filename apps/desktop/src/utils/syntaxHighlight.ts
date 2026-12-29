/**
 * Shared language-aware single-line code syntax tokenizer & line-range parser.
 * Reused across DiffInspectorDrawer (diff & fallback source), InspectorPane (pure file preview),
 * and FilePreviewModal so every code view shares identical highlighting & color semantics.
 */

export type CodeLanguage =
  | 'js'
  | 'html'
  | 'css'
  | 'json'
  | 'python'
  | 'shell'
  | 'markdown'
  | 'clike'
  | 'plain';

export type SyntaxTokenKind = 'plain' | 'kw' | 'str' | 'num' | 'comment' | 'tag' | 'prop';

export interface SyntaxToken {
  kind: SyntaxTokenKind;
  text: string;
}

export interface PreviewLineRange {
  startLine: number;
  endLine?: number;
}

export function detectCodeLanguage(filePath?: string): CodeLanguage {
  if (!filePath) return 'plain';
  const clean = filePath.split(/[?#]/)[0] ?? filePath;
  const dot = clean.lastIndexOf('.');
  if (dot < 0) return 'plain';
  const ext = clean.slice(dot + 1).toLowerCase();
  if (/^(?:js|mjs|cjs|jsx|ts|tsx|mts|cts)$/.test(ext)) return 'js';
  if (/^(?:html|htm|xml|svg|vue|xhtml)$/.test(ext)) return 'html';
  if (/^(?:css|scss|sass|less)$/.test(ext)) return 'css';
  if (/^(?:json|jsonc|json5)$/.test(ext)) return 'json';
  if (/^(?:py|pyi|pyw)$/.test(ext)) return 'python';
  if (/^(?:sh|bash|zsh|ps1|psm1|bat|cmd|yaml|yml|toml|ini|env|conf)$/.test(ext)) return 'shell';
  if (/^(?:md|mdx|markdown)$/.test(ext)) return 'markdown';
  if (/^(?:c|h|cpp|cc|cxx|hpp|rs|go|java|kt|kts|cs|swift|php|sql|wgsl|glsl|dart)$/.test(ext)) return 'clike';
  return 'plain';
}

/**
 * Parses trailing line range syntax (`file.js#L18-34`, `file.js#L18-L34`, `file.js#L18`, `file.js:18-34`)
 * without corrupting Windows drive prefixes like `C:\path\file.js`.
 */
export function parseFilePathLineRange(rawPath: string): {
  filePath: string;
  lineRange?: PreviewLineRange;
} {
  const trimmed = String(rawPath ?? '').trim();
  const hashMatch = trimmed.match(/^(.*?)#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch && hashMatch[1]) {
    const startLine = Math.max(1, Number.parseInt(hashMatch[2]!, 10));
    const endRaw = hashMatch[3] ? Number.parseInt(hashMatch[3], 10) : undefined;
    const endLine = endRaw && endRaw >= startLine ? endRaw : undefined;
    return { filePath: hashMatch[1], lineRange: { startLine, endLine } };
  }
  const colonMatch = trimmed.match(/^((?:[a-zA-Z]:)?[^:]+):(\d+)(?:-(\d+))?$/);
  if (colonMatch && colonMatch[1]) {
    const startLine = Math.max(1, Number.parseInt(colonMatch[2]!, 10));
    const endRaw = colonMatch[3] ? Number.parseInt(colonMatch[3], 10) : undefined;
    const endLine = endRaw && endRaw >= startLine ? endRaw : undefined;
    return { filePath: colonMatch[1], lineRange: { startLine, endLine } };
  }
  return { filePath: trimmed };
}

const JS_CLIKE_RE =
  /(\/\/.*$|\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|<\/?[A-Za-z][A-Za-z0-9-]*\b|\b(?:import|export|from|default|const|let|var|function|return|async|await|if|else|for|while|do|switch|case|break|continue|try|catch|finally|throw|new|class|extends|implements|interface|type|enum|public|private|protected|readonly|static|true|false|null|undefined|void|typeof|instanceof|in|of|as|is|keyof|infer|declare|namespace|module|struct|fn|pub|mut|match|impl|use|mod|package|func|defer|go|chan|select|range|SELECT|FROM|WHERE|INSERT|INTO|UPDATE|DELETE|CREATE|TABLE|INDEX|JOIN|LEFT|RIGHT|INNER|ON|GROUP|ORDER|BY|LIMIT|AND|OR|NOT)\b|\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b)/g;

const HTML_RE =
  /(<!--[\s\S]*?-->|<\/?[A-Za-z][A-Za-z0-9:-]*\b|\/?>|\b[A-Za-z_:][A-Za-z0-9_.:-]*(?==)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;

const CSS_RE =
  /(\/\*[\s\S]*?\*\/|@[A-Za-z-]+|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|--[A-Za-z0-9_-]+|\b[a-z-]+(?=\s*:)|#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|ms|s|deg|fr)?\b|\b(?:!important|var|calc|min|max|clamp|rgba?|hsla?|linear-gradient|radial-gradient|none|auto|inherit|transparent|solid|flex|grid|block|inline-flex|relative|absolute|fixed|sticky)\b)/g;

const JSON_RE =
  /(\/\/.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;

const PYTHON_SHELL_RE =
  /(#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b[A-Za-z_][A-Za-z0-9_.-]*(?=\s*:\s)|\$[A-Za-z_][A-Za-z0-9_]*|\b(?:def|class|import|from|return|async|await|if|elif|else|for|while|break|continue|pass|try|except|finally|raise|with|as|in|is|not|and|or|lambda|yield|global|nonlocal|assert|del|True|False|None|function|local|export|unset|then|fi|done|esac|foreach|param|if|elseif|switch)\b|\b\d+(?:\.\d+)?\b)/g;

const MARKDOWN_RE =
  /(^#{1,6}\s+.*$|`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g;

function pushToken(out: SyntaxToken[], kind: SyntaxTokenKind, text: string): void {
  if (!text) return;
  const prev = out[out.length - 1];
  if (prev && prev.kind === kind) {
    prev.text += text;
  } else {
    out.push({ kind, text });
  }
}

export function tokenizeCodeLine(line: string, filePath?: string): SyntaxToken[] {
  if (!line) return [{ kind: 'plain', text: '\u00A0' }];
  if (line.length > 1000) return [{ kind: 'plain', text: line }];

  const lang = detectCodeLanguage(filePath);
  const trimmed = line.trimStart();

  // Whole-line `#` comment heuristic for Python/Shell/YAML/generic files
  if (
    (lang === 'python' || lang === 'shell' || lang === 'plain') &&
    trimmed.startsWith('#') &&
    !trimmed.startsWith('#include') &&
    !trimmed.startsWith('#!')
  ) {
    return [{ kind: 'comment', text: line }];
  }

  let regex: RegExp;
  switch (lang) {
    case 'html':
      regex = HTML_RE;
      break;
    case 'css':
      regex = CSS_RE;
      break;
    case 'json':
      regex = JSON_RE;
      break;
    case 'python':
    case 'shell':
      regex = PYTHON_SHELL_RE;
      break;
    case 'markdown':
      regex = MARKDOWN_RE;
      break;
    default:
      regex = JS_CLIKE_RE;
      break;
  }

  const tokens: SyntaxToken[] = [];
  let lastIndex = 0;
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      pushToken(tokens, 'plain', line.slice(lastIndex, match.index));
    }
    const tok = match[0];
    let kind: SyntaxTokenKind = 'kw';

    if (lang === 'html') {
      if (tok.startsWith('<!--')) kind = 'comment';
      else if (tok.startsWith('<') || tok === '>' || tok === '/>') kind = 'tag';
      else if (tok.startsWith('"') || tok.startsWith("'")) kind = 'str';
      else kind = 'prop';
    } else if (lang === 'css') {
      if (tok.startsWith('/*')) kind = 'comment';
      else if (tok.startsWith('@')) kind = 'kw';
      else if (tok.startsWith('"') || tok.startsWith("'")) kind = 'str';
      else if (tok.startsWith('--') || /^[a-z-]+$/.test(tok)) {
        const after = line.slice(regex.lastIndex);
        kind = /^\s*:/.test(after) || tok.startsWith('--') ? 'prop' : 'kw';
      } else if (tok.startsWith('#') || /^\d/.test(tok)) kind = 'num';
      else kind = 'kw';
    } else if (lang === 'json') {
      if (tok.startsWith('//') || tok.startsWith('/*')) kind = 'comment';
      else if (tok.startsWith('"')) {
        const after = line.slice(regex.lastIndex);
        kind = /^\s*:/.test(after) ? 'prop' : 'str';
      } else if (/^-?\d/.test(tok)) kind = 'num';
      else kind = 'kw';
    } else if (lang === 'python' || lang === 'shell') {
      if (tok.startsWith('#')) kind = 'comment';
      else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) kind = 'str';
      else if (tok.startsWith('$')) kind = 'prop';
      else if (/^\d/.test(tok)) kind = 'num';
      else {
        const after = line.slice(regex.lastIndex);
        kind = /^\s*:\s/.test(after) ? 'prop' : 'kw';
      }
    } else if (lang === 'markdown') {
      if (tok.startsWith('#')) kind = 'kw';
      else if (tok.startsWith('`')) kind = 'str';
      else if (tok.startsWith('[')) kind = 'tag';
      else kind = 'prop';
    } else {
      if (tok.startsWith('//') || tok.startsWith('/*') || tok.startsWith('<!--')) kind = 'comment';
      else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) kind = 'str';
      else if (tok.startsWith('<')) kind = 'tag';
      else if (/^(?:0x|\d)/.test(tok)) kind = 'num';
      else kind = 'kw';
    }

    pushToken(tokens, kind, tok);
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < line.length) {
    pushToken(tokens, 'plain', line.slice(lastIndex));
  }
  return tokens.length > 0 ? tokens : [{ kind: 'plain', text: line }];
}
