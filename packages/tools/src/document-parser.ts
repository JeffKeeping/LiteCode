import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export type DetectedFileCategory = 'image' | 'video' | 'office' | 'pdf' | 'text';

export interface ParsedDocumentResult {
  category: DetectedFileCategory;
  mimeType: string;
  text: string;
  pageCount?: number;
  width?: number;
  height?: number;
  imageBase64?: string;
  durationSec?: number;
  formatLabel: string;
}

const IMAGE_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

const VIDEO_MIME_MAP: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.m4v': 'video/x-m4v',
};

const OFFICE_EXTS = new Set(['.docx', '.doc', '.pptx', '.ppt']);

export function classifyFileExtension(filePath: string): {
  category: DetectedFileCategory;
  mimeType: string;
  ext: string;
} {
  const ext = path.extname(filePath).toLowerCase();
  if (ext in IMAGE_MIME_MAP) {
    return { category: 'image', mimeType: IMAGE_MIME_MAP[ext]!, ext };
  }
  if (ext in VIDEO_MIME_MAP) {
    return { category: 'video', mimeType: VIDEO_MIME_MAP[ext]!, ext };
  }
  if (ext === '.pdf') {
    return { category: 'pdf', mimeType: 'application/pdf', ext };
  }
  if (OFFICE_EXTS.has(ext)) {
    const mime =
      ext === '.docx'
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        : ext === '.pptx'
          ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
          : ext === '.doc'
            ? 'application/msword'
            : 'application/vnd.ms-powerpoint';
    return { category: 'office', mimeType: mime, ext };
  }
  const textMime =
    ext === '.md' || ext === '.markdown'
      ? 'text/markdown'
      : ext === '.json'
        ? 'application/json'
        : ext === '.html' || ext === '.htm'
          ? 'text/html'
          : 'text/plain';
  return { category: 'text', mimeType: textMime, ext };
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    });
}

/**
 * Pure-Node ZIP Central Directory reader (supports Store 0 & Deflate 8 via built-in node:zlib).
 * Zero external binary dependencies — bundles cleanly into Electron ASAR.
 */
function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end
  const minPos = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return entries;

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length) break;
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;

    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const entryName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (entryName.endsWith('/')) continue;
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    if (dataStart + compSize > buf.length) continue;

    const rawSlice = buf.subarray(dataStart, dataStart + compSize);
    try {
      if (method === 0) {
        entries.set(entryName, Buffer.from(rawSlice));
      } else if (method === 8) {
        entries.set(entryName, zlib.inflateRawSync(rawSlice));
      }
    } catch {
      // skip corrupt or encrypted entry
    }
  }
  return entries;
}

function parseDocxBuffer(buf: Buffer): { text: string; pageCount?: number } {
  const entries = readZipEntries(buf);
  const docXmlBuf = entries.get('word/document.xml');
  if (!docXmlBuf) {
    return { text: '[Unable to locate word/document.xml inside .docx archive]' };
  }
  const xml = docXmlBuf.toString('utf8');
  const lines: string[] = [];

  // Extract tables and paragraphs cleanly while keeping document reading order
  const blockRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(xml)) !== null) {
    const block = match[0];
    if (block.startsWith('<w:tbl')) {
      const rowRe = /<w:tr\b[\s\S]*?<\/w:tr>/g;
      let rMatch: RegExpExecArray | null;
      while ((rMatch = rowRe.exec(block)) !== null) {
        const cellRe = /<w:tc\b[\s\S]*?<\/w:tc>/g;
        const cells: string[] = [];
        let cMatch: RegExpExecArray | null;
        while ((cMatch = cellRe.exec(rMatch[0])) !== null) {
          const cellText = Array.from(cMatch[0].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g))
            .map((m) => decodeXmlEntities(m[1] ?? ''))
            .join('')
            .replace(/\s+/g, ' ')
            .trim();
          cells.push(cellText);
        }
        if (cells.some(Boolean)) {
          lines.push(`| ${cells.join(' | ')} |`);
        }
      }
      lines.push('');
    } else {
      const styleMatch = block.match(/<w:pStyle\s+w:val="([^"]+)"/i);
      const isHeading = styleMatch && /heading|title|标题/i.test(styleMatch[1]!);
      const withBreaks = block.replace(/<w:tab\s*\/>/g, '\t').replace(/<w:br\b[^>]*\/>/g, '\n');
      const paraText = Array.from(withBreaks.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g))
        .map((m) => decodeXmlEntities(m[1] ?? ''))
        .join('')
        .trim();
      if (paraText) {
        lines.push(isHeading ? `## ${paraText}` : paraText);
      }
    }
  }

  // Optional app.xml page count
  let pageCount: number | undefined;
  const appXml = entries.get('docProps/app.xml')?.toString('utf8');
  const pagesMatch = appXml?.match(/<Pages>(\d+)<\/Pages>/i);
  if (pagesMatch) pageCount = Number(pagesMatch[1]);

  return { text: lines.join('\n').trim() || '(Empty Word document)', pageCount };
}

function parsePptxBuffer(buf: Buffer): { text: string; pageCount: number } {
  const entries = readZipEntries(buf);
  const slideNames = Array.from(entries.keys())
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
      const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] ?? 0);
      return na - nb;
    });

  const sections: string[] = [];
  for (let i = 0; i < slideNames.length; i++) {
    const sName = slideNames[i]!;
    const slideNum = Number(sName.match(/slide(\d+)\.xml/i)?.[1] ?? i + 1);
    const xml = entries.get(sName)!.toString('utf8');
    const paraLines: string[] = [];
    const pRe = /<a:p\b[\s\S]*?<\/a:p>/g;
    let pMatch: RegExpExecArray | null;
    while ((pMatch = pRe.exec(xml)) !== null) {
      const txt = Array.from(pMatch[0].matchAll(/<a:t>([\s\S]*?)<\/a:t>/g))
        .map((m) => decodeXmlEntities(m[1] ?? ''))
        .join('')
        .trim();
      if (txt) paraLines.push(txt);
    }

    const notesKey = `ppt/notesSlides/notesSlide${slideNum}.xml`;
    const notesXml = entries.get(notesKey)?.toString('utf8');
    let notesText = '';
    if (notesXml) {
      notesText = Array.from(notesXml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g))
        .map((m) => decodeXmlEntities(m[1] ?? ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
    }

    const block = [`## Slide ${slideNum}`, ...paraLines];
    if (notesText) block.push(`[Notes] ${notesText}`);
    sections.push(block.join('\n'));
  }

  return {
    text: sections.join('\n\n').trim() || '(Empty PowerPoint presentation)',
    pageCount: slideNames.length,
  };
}

function unescapePdfLiteral(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === '(' || next === ')' || next === '\\') out += next;
    else if (/[0-7]/.test(next)) {
      let oct = next;
      if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1]!)) oct += raw[++i]!;
      if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1]!)) oct += raw[++i]!;
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += next;
    }
  }
  return out;
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length < 2) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = Buffer.from(padded, 'hex');
  // UTF-16BE BOM or 2-byte CJK/Unicode sequence
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let s = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      s += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return s;
  }
  const utf8 = bytes.toString('utf8');
  return utf8;
}

function extractTextFromPdfStream(streamText: string): string[] {
  const chunks: string[] = [];
  const btRe = /BT[\s\S]*?ET/g;
  let btMatch: RegExpExecArray | null;
  while ((btMatch = btRe.exec(streamText)) !== null) {
    const block = btMatch[0];
    const lineParts: string[] = [];
    const opRe = /\(((?:\\.|[^\\()])*)\)\s*Tj|\[((?:\\.|[^\]])*?)\]\s*TJ|<([0-9A-Fa-f\s]+)>\s*Tj/g;
    let opMatch: RegExpExecArray | null;
    while ((opMatch = opRe.exec(block)) !== null) {
      if (opMatch[1] !== undefined) {
        lineParts.push(unescapePdfLiteral(opMatch[1]));
      } else if (opMatch[2] !== undefined) {
        const innerRe = /\(((?:\\.|[^\\()])*)\)|<([0-9A-Fa-f\s]+)>/g;
        let inM: RegExpExecArray | null;
        while ((inM = innerRe.exec(opMatch[2])) !== null) {
          if (inM[1] !== undefined) lineParts.push(unescapePdfLiteral(inM[1]));
          else if (inM[2] !== undefined) lineParts.push(decodePdfHexString(inM[2]));
        }
      } else if (opMatch[3] !== undefined) {
        lineParts.push(decodePdfHexString(opMatch[3]));
      }
    }
    const joined = lineParts.join('').replace(/\s+/g, ' ').trim();
    if (joined && /[\p{L}\p{N}]/u.test(joined)) {
      chunks.push(joined);
    }
  }
  return chunks;
}

function parsePdfBuffer(buf: Buffer): { text: string; pageCount: number } {
  const latin1 = buf.toString('latin1');
  const pageMatches = latin1.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = pageMatches ? pageMatches.length : 1;

  const titleMatch = latin1.match(/\/Title\s*\(((?:\\.|[^\\()])*)\)/);
  const extractedLines: string[] = [];
  if (titleMatch?.[1]) {
    extractedLines.push(`# ${unescapePdfLiteral(titleMatch[1])}`);
  }

  // Locate and decode all stream ... endstream objects
  const streamRe = /<<([\s\S]*?)>>\s*stream\r?\n/g;
  let sMatch: RegExpExecArray | null;
  let inspectedStreams = 0;
  while ((sMatch = streamRe.exec(latin1)) !== null && inspectedStreams < 200) {
    inspectedStreams++;
    const dict = sMatch[1] ?? '';
    const dataStart = sMatch.index + sMatch[0].length;
    const endIdx = latin1.indexOf('endstream', dataStart);
    if (endIdx === -1) break;
    streamRe.lastIndex = endIdx + 9;

    const rawBytes = buf.subarray(dataStart, endIdx);
    let decodedStr: string | null = null;
    if (/\/FlateDecode\b/.test(dict)) {
      try {
        decodedStr = zlib.inflateSync(rawBytes).toString('latin1');
      } catch {
        try {
          decodedStr = zlib.inflateRawSync(rawBytes).toString('latin1');
        } catch {
          decodedStr = null;
        }
      }
    } else if (!/\/DCTDecode|\/JPXDecode|\/CCITTFaxDecode/.test(dict)) {
      decodedStr = rawBytes.toString('latin1');
    }

    if (decodedStr) {
      const pieces = extractTextFromPdfStream(decodedStr);
      if (pieces.length > 0) extractedLines.push(...pieces);
    }
  }

  // Also inspect uncompressed inline BT...ET outside streams if needed
  if (extractedLines.length <= 1) {
    extractedLines.push(...extractTextFromPdfStream(latin1));
  }

  const text = extractedLines.join('\n').trim();
  return {
    pageCount,
    text:
      text ||
      `[PDF document (${pageCount} page(s), ${buf.byteLength} bytes): contains scanned images or custom font encoding with no extractable raw text layer]`,
  };
}

function parseLegacyOfficeBinary(buf: Buffer, ext: string): string {
  // Extract readable UTF-16LE and ASCII text runs from legacy .doc/.ppt binary OLE files
  const runs: string[] = [];
  const utf16 = buf.toString('utf16le');
  const utf16Matches = utf16.match(/[\u4e00-\u9fffA-Za-z0-9 ,.;:!?()\-_/]{6,}/g);
  if (utf16Matches) {
    for (const r of utf16Matches.slice(0, 300)) {
      const clean = r.trim();
      if (clean.length >= 6) runs.push(clean);
    }
  }
  if (runs.length === 0) {
    const ascii = buf.toString('latin1').match(/[A-Za-z0-9 ,.;:!?()\-_/]{8,}/g);
    if (ascii) runs.push(...ascii.slice(0, 200).map((s) => s.trim()));
  }
  return runs.length > 0
    ? runs.join('\n')
    : `[Legacy binary ${ext} document (${buf.byteLength} bytes)]`;
}

function probeImageDimensions(buf: Buffer, ext: string): { width?: number; height?: number } {
  try {
    if (ext === '.png' && buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (ext === '.gif' && buf.length >= 10) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if ((ext === '.jpg' || ext === '.jpeg') && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) {
          i++;
          continue;
        }
        const marker = buf[i + 1]!;
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        const segLen = buf.readUInt16BE(i + 2);
        if (segLen < 2) break;
        i += 2 + segLen;
      }
    }
  } catch {
    // ignore dimension probe errors
  }
  return {};
}

function probeMp4DurationSec(buf: Buffer): number | undefined {
  try {
    const idx = buf.indexOf(Buffer.from('mvhd'));
    if (idx === -1 || idx + 24 > buf.length) return undefined;
    const version = buf[idx + 4];
    if (version === 0 && idx + 24 <= buf.length) {
      const timescale = buf.readUInt32BE(idx + 16);
      const duration = buf.readUInt32BE(idx + 20);
      if (timescale > 0) return Math.round((duration / timescale) * 10) / 10;
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Parses ANY supported file type (Image, Video, Word .docx/.doc, PPT .pptx/.ppt, PDF, Markdown/Code/Text)
 * into structured text + optional multimodal image payload for LLM understanding.
 */
export function parseAnyDocumentOrMedia(filePath: string): ParsedDocumentResult {
  const { category, mimeType, ext } = classifyFileExtension(filePath);
  const stat = fs.statSync(filePath);

  if (category === 'image') {
    const buf = fs.readFileSync(filePath);
    const dims = probeImageDimensions(buf, ext);
    const dimLabel = dims.width && dims.height ? `${dims.width}x${dims.height}` : 'unknown dimensions';
    const maxInlineBytes = 8 * 1024 * 1024;
    return {
      category: 'image',
      mimeType,
      width: dims.width,
      height: dims.height,
      imageBase64: buf.byteLength <= maxInlineBytes ? buf.toString('base64') : undefined,
      formatLabel: ext.replace(/^\./, '').toUpperCase(),
      text: `Image file: ${path.basename(filePath)} (${dimLabel}, ${(stat.size / 1024).toFixed(1)} KB, ${mimeType})`,
    };
  }

  if (category === 'video') {
    const headSize = Math.min(stat.size, 256 * 1024);
    const fd = fs.openSync(filePath, 'r');
    const headBuf = Buffer.alloc(headSize);
    try {
      fs.readSync(fd, headBuf, 0, headSize, 0);
    } finally {
      fs.closeSync(fd);
    }
    const durationSec = ext === '.mp4' || ext === '.m4v' || ext === '.mov' ? probeMp4DurationSec(headBuf) : undefined;
    return {
      category: 'video',
      mimeType,
      durationSec,
      formatLabel: ext.replace(/^\./, '').toUpperCase(),
      text: [
        `Video file: ${path.basename(filePath)}`,
        `Absolute path: ${filePath}`,
        `Format: ${mimeType}, Size: ${(stat.size / (1024 * 1024)).toFixed(2)} MB${durationSec ? `, Duration: ${durationSec}s` : ''}`,
      ].join('\n'),
    };
  }

  if (category === 'office') {
    const buf = fs.readFileSync(filePath);
    if (ext === '.docx') {
      const res = parseDocxBuffer(buf);
      return {
        category: 'office',
        mimeType,
        text: res.text,
        pageCount: res.pageCount,
        formatLabel: 'DOCX',
      };
    }
    if (ext === '.pptx') {
      const res = parsePptxBuffer(buf);
      return {
        category: 'office',
        mimeType,
        text: res.text,
        pageCount: res.pageCount,
        formatLabel: 'PPTX',
      };
    }
    return {
      category: 'office',
      mimeType,
      text: parseLegacyOfficeBinary(buf, ext),
      formatLabel: ext.replace(/^\./, '').toUpperCase(),
    };
  }

  if (category === 'pdf') {
    const buf = fs.readFileSync(filePath);
    const res = parsePdfBuffer(buf);
    return {
      category: 'pdf',
      mimeType,
      text: res.text,
      pageCount: res.pageCount,
      formatLabel: 'PDF',
    };
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  return {
    category: 'text',
    mimeType,
    text: raw,
    formatLabel: ext ? ext.replace(/^\./, '').toUpperCase() : 'TEXT',
  };
}
