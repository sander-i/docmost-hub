import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import * as zlib from 'zlib';
import { v7 as uuid7 } from 'uuid';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { getMimeType, generateSlugId, sanitizeFileName } from '../../../common/helpers';
import { jsonToText } from '../../../collaboration/collaboration.util';
import { ImportService } from './import.service';
import { StorageService } from '../../storage/storage.service';
import { AttachmentType } from '../../../core/attachment/attachment.constants';
import { getAttachmentFolderPath } from '../../../core/attachment/attachment.utils';
import { boardToDrawioXml, drawioXmlToSvg } from '../utils/lakeboard-drawio';

type LakebookFile = { name: string; data: Buffer };

type TocItem = {
  type?: string;
  title?: string;
  uuid?: string;
  url?: string;
  parent_uuid?: string;
  child_uuid?: string;
  level?: string | number;
  doc_id?: string | number;
};

type YuqueDoc = {
  slug: string;
  title: string;
  format: string;
  body: string;
  bodyAsl?: string;
  bodyDraft?: string;
  wordCount: number;
};

export type LakebookBoardMode = 'drawio' | 'mermaid' | 'text' | 'skip' | 'stub';

export type LakebookImportOptions = {
  boards?: LakebookBoardMode;
  parentPageId?: string;
};

export type LakebookImportResult = {
  fileName: string;
  bookTitle: string;
  created: { id: string; title: string; slugId: string }[];
  skipped: { title: string; reason: string }[];
  failed: { title: string; reason: string }[];
};

@Injectable()
export class YuqueImportService {
  private readonly logger = new Logger(YuqueImportService.name);

  constructor(
    private readonly importService: ImportService,
    private readonly pageRepo: PageRepo,
    private readonly storageService: StorageService,
    @InjectKysely() private readonly db: KyselyDB,
  ) {}

  async importLakebookBuffer(
    buffer: Buffer,
    fileName: string,
    userId: string,
    spaceId: string,
    workspaceId: string,
    opts: LakebookImportOptions = {},
  ): Promise<LakebookImportResult> {
    let parsed: ReturnType<typeof parseLakebook>;
    try {
      parsed = parseLakebook(buffer);
    } catch (err: any) {
      this.logger.error(`Failed to parse lakebook: ${err?.message}`);
      throw new BadRequestException('Invalid .lakebook file');
    }

    const result: LakebookImportResult = {
      fileName,
      bookTitle: parsed.bookTitle,
      created: [],
      skipped: [],
      failed: [],
    };

    const uuidToPageId = new Map<string, string>();
    const boardMode: LakebookBoardMode = opts.boards ?? 'drawio';

    for (const node of parsed.toc) {
      const doc = parsed.docs.get(node.url || '');
      if (!doc) {
        result.skipped.push({ title: node.title || '', reason: 'missing-body' });
        continue;
      }
      if (doc.format === 'lakeboard' && boardMode === 'skip') {
        result.skipped.push({ title: node.title || '', reason: 'board-skipped' });
        continue;
      }

      try {
        const pageId = uuid7();
        let html: string;
        let artifacts: DrawioArtifact[] = [];

        if (doc.format === 'lakeboard') {
          const built = buildBoardDocument(
            doc,
            node.title || doc.title,
            boardMode,
          );
          html = built.html;
          artifacts = built.artifact ? [built.artifact] : [];
        } else if (doc.format === 'lake' && /<card\b/i.test(doc.bodyAsl || '')) {
          const built = buildLakeDocFromAsl(
            doc,
            node.title || doc.title,
            boardMode,
          );
          html = built.html;
          artifacts = built.artifacts;
        } else {
          html = renderDocHtml(doc, node.title || doc.title, 'text');
        }

        const prosemirrorState = await this.importService.processHTML(
          await this.localizeImages(html, pageId, spaceId, workspaceId, userId),
        );

        const { prosemirrorJson } =
          this.importService.extractTitleAndRemoveHeading(prosemirrorState, {
            anyHeadingLevel: true,
          });

        const parentUuid = node.parent_uuid || null;
        const resolvedParentId =
          (parentUuid && uuidToPageId.get(parentUuid)) ||
          opts.parentPageId ||
          undefined;

        const position = await this.importService.getNewPagePosition(
          spaceId,
          resolvedParentId,
        );

        const title = (node.title || doc.title || '无标题').trim();

        const created = await this.pageRepo.insertPage({
          id: pageId,
          slugId: generateSlugId(),
          title,
          content: prosemirrorJson,
          textContent: jsonToText(prosemirrorJson as any),
          ydoc: await this.importService.createYdoc(prosemirrorJson),
          position,
          parentPageId: resolvedParentId,
          spaceId,
          creatorId: userId,
          workspaceId,
          lastUpdatedById: userId,
        });

        for (const artifact of artifacts) {
          await this.storeDrawioAttachment(
            artifact,
            pageId,
            spaceId,
            workspaceId,
            userId,
          );
        }

        if (node.uuid) uuidToPageId.set(node.uuid, created.id);
        result.created.push({
          id: created.id,
          title: created.title,
          slugId: created.slugId,
        });
      } catch (err: any) {
        this.logger.error(
          `Failed to import yuque page "${node.title}": ${err?.message}`,
        );
        result.failed.push({
          title: node.title || '',
          reason: err?.message || 'unknown',
        });
      }
    }

    return result;
  }

  private async storeDrawioAttachment(
    artifact: DrawioArtifact,
    pageId: string,
    spaceId: string,
    workspaceId: string,
    userId: string,
  ): Promise<void> {
    const folder = getAttachmentFolderPath(AttachmentType.File, workspaceId);
    const storagePath = `${folder}/${artifact.attachmentId}/${artifact.fileName}`;

    await this.storageService.upload(storagePath, artifact.buffer);

    await this.db
      .insertInto('attachments')
      .values({
        id: artifact.attachmentId,
        filePath: storagePath,
        fileName: artifact.fileName,
        fileSize: artifact.buffer.length,
        mimeType: 'image/svg+xml',
        type: 'file',
        fileExt: '.drawio.svg',
        creatorId: userId,
        workspaceId,
        pageId,
        spaceId,
      })
      .execute();
  }

  /**
   * 语雀图床有防盗链：带 Referer 的浏览器请求返回 403。
   * 导入时把外链图片下载下来，转成 Docmost 附件，避免页面上一片空白。
   */
  private async localizeImages(
    html: string,
    pageId: string,
    spaceId: string,
    workspaceId: string,
    userId: string,
  ): Promise<string> {
    const imgTags = html.match(/<img\b[^>]*>/gi);
    if (!imgTags || !imgTags.length) return html;

    const folder = getAttachmentFolderPath(AttachmentType.File, workspaceId);
    const cache = new Map<string, string | null>();
    let index = 0;

    for (const tag of imgTags) {
      const srcMatch = tag.match(/src="([^"]+)"/i);
      const src = srcMatch ? decodeHtmlEntitiesLocal(srcMatch[1]) : '';
      if (!/^https?:\/\//i.test(src)) continue;
      if (index >= 200) break;

      if (!cache.has(src)) {
        cache.set(src, await this.downloadImageAsAttachment(
          src,
          pageId,
          spaceId,
          workspaceId,
          userId,
          folder,
          index,
        ));
        index += 1;
      }

      const replacement = cache.get(src);
      if (replacement) {
        html = html.split(tag).join(tag.replace(src, replacement));
      }
    }

    return html;
  }

  private async downloadImageAsAttachment(
    url: string,
    pageId: string,
    spaceId: string,
    workspaceId: string,
    userId: string,
    folder: string,
    index: number,
  ): Promise<string | null> {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) {
        this.logger.warn(`Image download failed (${response.status}): ${url}`);
        return null;
      }

      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      if (!buffer.length || buffer.length > 30 * 1024 * 1024) return null;

      const contentType = response.headers.get('content-type') || 'image/jpeg';
      const ext = extFromContentType(contentType, url);
      const fileName = sanitizeFileName(`image-${index + 1}${ext}`);
      const attachmentId = uuid7();
      const storagePath = `${folder}/${attachmentId}/${fileName}`;

      await this.storageService.upload(storagePath, buffer);

      await this.db
        .insertInto('attachments')
        .values({
          id: attachmentId,
          filePath: storagePath,
          fileName,
          fileSize: buffer.length,
          mimeType: contentType.split(';')[0].trim(),
          type: 'file',
          fileExt: ext,
          creatorId: userId,
          workspaceId,
          pageId,
          spaceId,
        })
        .execute();

      return `/api/files/${attachmentId}/${fileName}`;
    } catch (err: any) {
      this.logger.warn(`Image download error (${url}): ${err?.message}`);
      return null;
    }
  }
}

function decodeHtmlEntitiesLocal(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extFromContentType(contentType: string, url: string): string {
  const type = contentType.split(';')[0].trim().toLowerCase();
  const byType: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/svg+xml': '.svg',
    'image/bmp': '.bmp',
    'image/avif': '.avif',
  };
  if (byType[type]) return byType[type];

  const match = url.split('?')[0].match(/\.(jpe?g|png|gif|webp|svg|bmp|avif)$/i);
  return match ? `.${match[1].toLowerCase().replace('jpeg', 'jpg')}` : '.jpg';
}

type DrawioArtifact = {
  attachmentId: string;
  fileName: string;
  buffer: Buffer;
};

function drawioArtifactFromDiagram(
  diagramData: any,
): { html: string; artifact: DrawioArtifact } | null {
  const xml = boardToDrawioXml(diagramData);
  if (!xml) return null;

  const attachmentId = uuid7();
  const fileName = 'diagram.drawio.svg';
  const src = `/api/files/${attachmentId}/${fileName}`;

  return {
    html:
      `<div data-type="drawio" data-src="${src}" ` +
      `data-attachment-id="${attachmentId}" data-title="diagram" ` +
      `data-width="100%" data-align="center"></div>`,
    artifact: {
      attachmentId,
      fileName,
      buffer: drawioXmlToSvg(xml),
    },
  };
}

function boardToHtmlFromDiagram(
  diagramData: any,
  title: string,
  mode: 'text' | 'stub',
): string {
  const syntheticDoc: YuqueDoc = {
    slug: 'inline',
    title,
    format: 'lakeboard',
    body: JSON.stringify({ format: 'lakeboard', diagramData }),
    wordCount: 0,
  };
  return boardToHtml(syntheticDoc, title, mode);
}

function buildBoardDocument(
  doc: YuqueDoc,
  title: string,
  mode: LakebookBoardMode,
): { html: string; artifact: DrawioArtifact | null } {
  const fallbackMode = mode === 'stub' ? 'stub' : 'text';

  if (mode === 'drawio') {
    try {
      const parsed = JSON.parse(doc.body);
      const built = drawioArtifactFromDiagram(parsed?.diagramData);
      if (built) return built;
    } catch {
      // 转换失败回退到 mermaid
    }
    return { html: boardToHtml(doc, title, 'text'), artifact: null };
  }

  if (mode === 'mermaid' || mode === 'text') {
    return { html: boardToHtml(doc, title, 'text'), artifact: null };
  }

  return { html: boardToHtml(doc, title, fallbackMode), artifact: null };
}

/* ------------------------------------------------------------------ */
/* Lake XML (body_asl) 中的内嵌卡片                                     */
/* ------------------------------------------------------------------ */

type InlineCard = {
  type: string;
  name: string;
  value: any;
};

/**
 * body_asl 是语雀的 Lake XML。普通文档的 body(HTML) 会把内嵌画板/表格
 * 渲染成图片，只有 body_asl 里的 <card type="block" name="board"
 * value="data:{...}"> 才带着可编辑的 diagramData。
 */
export function aslToHtml(asl: string): { html: string; cards: InlineCard[] } {
  const cards: InlineCard[] = [];

  let html = asl
    .replace(/<!doctype[^>]*>/gi, '')
    .replace(/<meta\b[^>]*>/gi, '');

  html = html.replace(
    /<card\b([^>]*?)\/>|<card\b([^>]*?)>([\s\S]*?)<\/card>/gi,
    (_match, selfClosing, withBody) => {
      const attrs = parseAttrs(selfClosing || withBody || '');
      let value: any = null;
      const rawValue = attrs.value || '';
      if (rawValue.startsWith('data:')) {
        try {
          value = JSON.parse(decodeURIComponent(rawValue.slice(5)));
        } catch {
          value = null;
        }
      }
      const index = cards.length;
      cards.push({
        type: String(attrs.type || '').toLowerCase(),
        name: String(attrs.name || '').toLowerCase(),
        value,
      });
      return `@@YUQUE_CARD_${index}@@`;
    },
  );

  return { html, cards };
}

function renderInlineCard(
  card: InlineCard,
  title: string,
  mode: LakebookBoardMode,
): { html: string; artifact: DrawioArtifact | null } {
  const { type, name, value } = card;

  const isBoard =
    name === 'board' ||
    name === 'mindmap' ||
    name === 'flowchart' ||
    name === 'diagram' ||
    (value && (value.diagramData || value.format === 'lakeboard'));

  if (isBoard) {
    if (mode === 'skip') return { html: '', artifact: null };
    if (mode === 'stub') {
      return { html: '<p>（原文档为语雀画板，未迁移内容）</p>', artifact: null };
    }
    if (mode === 'drawio') {
      const built = drawioArtifactFromDiagram(
        value?.diagramData ?? value,
      );
      if (built) return built;
    }
    return {
      html: boardToHtmlFromDiagram(value?.diagramData ?? value, title, 'text'),
      artifact: null,
    };
  }

  const isSheet =
    name === 'sheet' ||
    name === 'table' ||
    type === 'sheet' ||
    (value && value.format === 'lakesheet');

  if (isSheet) {
    const syntheticDoc: YuqueDoc = {
      slug: 'inline-sheet',
      title,
      format: 'lakesheet',
      body: JSON.stringify(value ?? {}),
      wordCount: 0,
    };
    return { html: sheetToHtml(syntheticDoc), artifact: null };
  }

  if ((name === 'image' || type === 'image') && value?.src) {
    return {
      html: `<img src="${escapeHtml(String(value.src))}" alt="" />`,
      artifact: null,
    };
  }

  if (name === 'checkbox') {
    return { html: value ? '☑' : '☐', artifact: null };
  }

  if (name === 'label') {
    const labelText = String(value?.label ?? '');
    return { html: `<code>${escapeHtml(labelText)}</code>`, artifact: null };
  }

  if (name === 'hr') {
    return { html: '<hr>', artifact: null };
  }

  if (name === 'codeblock') {
    const code = String(value?.code ?? '');
    const mode = String(value?.mode ?? '').toLowerCase();
    const langClass =
      mode && mode !== 'plain' ? ` class="language-${escapeHtml(mode)}"` : '';
    return {
      html: `<pre><code${langClass}>${escapeHtml(code)}</code></pre>`,
      artifact: null,
    };
  }

  if (name === 'diagram') {
    const code = String(value?.code ?? '');
    const kind = String(value?.type || 'mermaid').toLowerCase();
    const langClass = kind ? ` class="language-${escapeHtml(kind)}"` : '';
    return {
      html: `<pre><code${langClass}>${escapeHtml(code)}</code></pre>`,
      artifact: null,
    };
  }

  return {
    html: `<p>（未支持的语雀卡片：${escapeHtml(`${type}/${name}`)}）</p>`,
    artifact: null,
  };
}

export function buildLakeDocFromAsl(
  doc: YuqueDoc,
  title: string,
  mode: LakebookBoardMode,
): { html: string; artifacts: DrawioArtifact[] } {
  const { html: rawHtml, cards } = aslToHtml(doc.bodyAsl || '');
  const artifacts: DrawioArtifact[] = [];

  const rendered = cards.map((card) => {
    const built = renderInlineCard(card, title, mode);
    if (built.artifact) artifacts.push(built.artifact);
    return built.html;
  });

  const sanitized = sanitizeLakeHtml(rawHtml);

  const replaceMarkers = (input: string) =>
    input.replace(/@@YUQUE_CARD_(\d+)@@/g, (_match, index) => {
      return rendered[Number(index)] ?? '';
    });

  // 语雀的待办清单：<ul class="lake-list"><li class="lake-list-task"><card checkbox>
  // 清洗后 class 没了，靠 checkbox 占位符识别，再还原成 Notion 风格待办列表，
  // 交给 docmost 的 notionFormatter 转成原生 taskList。
  const withLists = sanitized.replace(
    /<ul([^>]*)>([\s\S]*?)<\/ul>/g,
    (whole, _attrs, inner: string) => {
      const markers = [...inner.matchAll(/@@YUQUE_CARD_(\d+)@@/g)];
      const hasCheckbox = markers.some(
        (m) => cards[Number(m[1])]?.name === 'checkbox',
      );
      if (!hasCheckbox) return whole;

      const items = inner.replace(
        /<li([^>]*)>([\s\S]*?)<\/li>/g,
        (liWhole, _liAttrs, liInner: string) => {
          const match = liInner.match(/@@YUQUE_CARD_(\d+)@@/);
          if (!match || cards[Number(match[1])]?.name !== 'checkbox') {
            return liWhole;
          }
          const checked = Boolean(cards[Number(match[1])].value);
          const rest = replaceMarkers(liInner.replace(match[0], '')).trim();
          return (
            `<li><span class="checkbox${checked ? ' checkbox-on' : ''}"></span>` +
            `<span class="to-do-children-${checked ? 'checked' : 'unchecked'}">${rest}</span></li>`
          );
        },
      );

      return `<ul class="to-do-list">${items}</ul>`;
    },
  );

  // 段落内的行内 checkbox -> Docmost 的 taskList/taskItem
  const withTasks = withLists.replace(
    /<p([^>]*)>([\s\S]*?)<\/p>/g,
    (whole, _attrs, inner: string) => {
      const match = inner.match(/@@YUQUE_CARD_(\d+)@@/);
      if (!match) return whole;

      const card = cards[Number(match[1])];
      if (!card || card.name !== 'checkbox') return whole;

      const checked = Boolean(card.value);
      const rest = replaceMarkers(inner.replace(match[0], '')).trim();
      const body = rest ? `<p>${rest}</p>` : '<p></p>';

      return (
        `<ul data-type="taskList"><li data-type="taskItem" data-checked="${checked}">` +
        `<label><input type="checkbox"${checked ? ' checked=""' : ''}><span></span></label>` +
        `<div>${body}</div></li></ul>`
      );
    },
  );

  const html = replaceMarkers(withTasks);

  return { html, artifacts };
}

/* ------------------------------------------------------------------ */
/* .lakebook 解析                                                      */
/* ------------------------------------------------------------------ */

function cstr(buf: Buffer, start: number, end: number): string {
  const slice = buf.subarray(start, end);
  const zero = slice.indexOf(0);
  return slice.subarray(0, zero === -1 ? slice.length : zero).toString('utf8');
}

export function readTar(buf: Buffer): LakebookFile[] {
  const files: LakebookFile[] = [];
  let offset = 0;
  let longName: string | null = null;

  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    const name = cstr(header, 0, 100);
    const sizeStr = cstr(header, 124, 136).trim();
    const size = sizeStr ? parseInt(sizeStr, 8) : 0;
    const type = String.fromCharCode(header[156] || 48);
    const prefix = cstr(header, 345, 500);
    let fullName = prefix ? `${prefix}/${name}` : name;
    const data = buf.subarray(offset + 512, offset + 512 + size);

    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0+$/, '');
    } else if (type === '0' || type === '\0') {
      if (longName) {
        fullName = longName;
        longName = null;
      }
      if (!fullName.endsWith('/')) {
        files.push({ name: fullName, data: Buffer.from(data) });
      }
    } else if (type === 'x') {
      longName = null;
    }

    offset += 512 + Math.ceil(size / 512) * 512;
  }

  return files;
}

function unquote(value: string): string {
  const v = value.trim();
  if (
    (v.startsWith('"') && v.endsWith('"')) ||
    (v.startsWith("'") && v.endsWith("'"))
  ) {
    return v.slice(1, -1);
  }
  return v;
}

export function parseTocYml(text: string): TocItem[] {
  const items: TocItem[] = [];
  let current: TocItem | null = null;

  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const entry = raw.match(/^(\s*)-\s+([A-Za-z_]+):\s*(.*)$/);
    const kv = raw.match(/^\s+([A-Za-z_]+):\s*(.*)$/);

    if (entry) {
      current = { [entry[2]]: unquote(entry[3]) } as TocItem;
      items.push(current);
    } else if (kv && current) {
      (current as any)[kv[1]] = unquote(kv[2]);
    }
  }

  return items;
}

export function parseLakebook(buffer: Buffer) {
  const files = readTar(buffer);

  const metaEntry = files.find(
    (f) => f.name.endsWith('/$meta.json') || f.name === '$meta.json',
  );
  if (!metaEntry) throw new Error('missing $meta.json');

  const metaWrap = JSON.parse(metaEntry.data.toString('utf8'));
  const meta =
    typeof metaWrap.meta === 'string' ? JSON.parse(metaWrap.meta) : metaWrap.meta;
  const book = meta.book || {};
  const bookTitle: string = book.name || book.title || 'Yuque';

  const toc = parseTocYml(book.tocYml || '').filter(
    (item) => String(item.type || '').toUpperCase() === 'DOC',
  );

  const docs = new Map<string, YuqueDoc>();
  for (const f of files) {
    const base = f.name.split('/').pop() || '';
    if (!/\.json$/i.test(base) || base === '$meta.json') continue;
    const slug = base.replace(/\.json$/i, '');
    try {
      const rec = JSON.parse(f.data.toString('utf8')).doc;
      if (!rec) continue;
      docs.set(slug, {
        slug,
        title: rec.title || '',
        format: String(rec.format || '').toLowerCase(),
        body: rec.body || '',
        bodyAsl: rec.body_asl || '',
        bodyDraft: rec.body_draft || '',
        wordCount: rec.word_count || 0,
      });
    } catch {
      // 跳过无法解析的文档
    }
  }

  return { bookTitle, toc, docs };
}

/* ------------------------------------------------------------------ */
/* 正文渲染                                                            */
/* ------------------------------------------------------------------ */

const ZERO_WIDTH = [0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0xfeff];

function stripText(input: string): string {
  let out = String(input || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, '');
  out = [...out]
    .filter((c) => !ZERO_WIDTH.includes(c.codePointAt(0) as number))
    .join('');
  return out.trim();
}

function escapeHtml(input: string): string {
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const ALLOWED_ATTR: Record<string, string[]> = {
  a: ['href', 'title'],
  img: ['src', 'alt', 'width', 'height'],
  td: ['colspan', 'rowspan'],
  th: ['colspan', 'rowspan'],
  col: ['style', 'span'],
  ol: ['start'],
  code: ['class'],
};

const VOID_TAGS = new Set(['br', 'img', 'hr', 'meta', 'link', 'input', 'col']);
const DROP_TAGS = new Set(['meta', 'link', 'style', 'script', 'title', 'head']);
const LAKE_WRAPPER = /^<div class="lake-content"[^>]*>([\s\S]*)<\/div>\s*$/;

function parseAttrs(input: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input))) {
    attrs[match[1]] = match[3] ?? match[4] ?? match[5] ?? '';
  }
  return attrs;
}

function cardToHtml(card: string): string | null {
  const attrs = parseAttrs(card);
  const value = attrs.value;
  if (!value || !value.startsWith('data:')) return null;
  try {
    const obj = JSON.parse(decodeURIComponent(value.slice(5)));
    if (obj?.src) return `<img src="${obj.src}" alt="" />`;
    if (obj?.text) return `<p>${escapeHtml(String(obj.text))}</p>`;
  } catch {
    return null;
  }
  return null;
}

export function sanitizeLakeHtml(html: string): string {
  const wrapper = html.match(LAKE_WRAPPER);
  let body = wrapper ? wrapper[1] : html;
  body = body.replace(/<!doctype[^>]*>/gi, '');

  body = body.replace(/<card\b([^>]*?)\/?>/gi, (_m, rest) => {
    const converted = cardToHtml(`<card ${rest}>`);
    return converted ?? '';
  });

  body = body.replace(
    /<\/?([A-Za-z][A-Za-z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g,
    (whole, name: string, rest: string) => {
      const tag = name.toLowerCase();
      if (DROP_TAGS.has(tag)) return '';
      if (!/^[a-z][a-z0-9-]*$/.test(tag)) return '';
      if (whole.startsWith('</')) return `</${tag}>`;

      const attrs = parseAttrs(rest);
      const allowed = ALLOWED_ATTR[tag] || [];
      const kept = allowed
        .filter((key) => attrs[key] !== undefined && attrs[key] !== '')
        .map((key) => ` ${key}="${attrs[key].replace(/"/g, '&quot;')}"`)
        .join('');

      return `<${tag}${kept}${VOID_TAGS.has(tag) ? ' /' : ''}>`;
    },
  );

  return body.replace(/<!--[\s\S]*?-->/g, '').trim();
}

function mermaidSafeLabel(input: string): string {
  return stripText(input)
    .replace(/[<>"'`[\]{}()|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function boardToHtml(
  doc: YuqueDoc,
  fallbackTitle: string,
  mode: 'text' | 'stub',
): string {
  if (mode === 'stub') return '<p>（原文档为语雀画板，未迁移内容）</p>';

  let parsed: any;
  try {
    parsed = JSON.parse(doc.body);
  } catch {
    return '<p>（原文档为画板，无法解析）</p>';
  }

  const nodes: any[] = parsed?.diagramData?.body || [];
  const mindmapRoots = nodes.filter((n) => n?.type === 'mindmap');

  if (mindmapRoots.length) {
    const lines: string[] = ['mindmap'];
    const rootLabel = mermaidSafeLabel(fallbackTitle) || '思维导图';
    lines.push(`  root((${rootLabel}))`);
    const walk = (list: any[], depth: number) => {
      if (!Array.isArray(list) || depth > 12) return;
      for (const node of list) {
        const label = mermaidSafeLabel(node?.html);
        if (label) lines.push(`${'  '.repeat(depth + 1)}${label}`);
        walk(node?.children || [], depth + 1);
      }
    };
    for (const root of mindmapRoots) walk(root.children || [], 1);
    if (lines.length > 2) {
      return `<pre><code class="language-mermaid">${escapeHtml(lines.join('\n'))}</code></pre>`;
    }
  }

  const lines = nodes.filter((n) => n?.type === 'line');
  const linkedIds = new Set<string>();
  for (const line of lines) {
    if (line?.source?.id) linkedIds.add(line.source.id);
    if (line?.target?.id) linkedIds.add(line.target.id);
  }

  // 保留有文字的图形；无文字但参与连线的图形也保留，否则连线会整条丢失
  const geom = nodes.filter(
    (n) =>
      n?.type === 'geometry' &&
      (mermaidSafeLabel(n?.html) || linkedIds.has(n.id)),
  );
  const labelById = new Map<string, string>();
  geom.forEach((n, index) =>
    labelById.set(
      n.id,
      mermaidSafeLabel(n.html) || `图形${index + 1}`,
    ),
  );

  if (geom.length) {
    const graph: string[] = ['flowchart TD'];
    const ids = new Map<string, string>();
    geom.forEach((n, index) => {
      const id = `n${index}`;
      ids.set(n.id, id);
      graph.push(`  ${id}["${labelById.get(n.id)}"]`);
    });
    for (const line of lines) {
      const from = ids.get(line?.source?.id);
      const to = ids.get(line?.target?.id);
      if (from && to) graph.push(`  ${from} --> ${to}`);
    }
    return `<pre><code class="language-mermaid">${escapeHtml(graph.join('\n'))}</code></pre>`;
  }

  return '<p>（原文档为语雀画板，无可提取的文字内容）</p>';
}

type MergeCell = { r: number; c: number; rowspan: number; colspan: number };

function parseMergeCells(raw: any): Map<string, MergeCell> {
  const merges = new Map<string, MergeCell>();
  const push = (r: number, c: number, rowspan: number, colspan: number) => {
    if (!Number.isFinite(r) || !Number.isFinite(c)) return;
    const rs = Math.max(1, Number(rowspan) || 1);
    const cs = Math.max(1, Number(colspan) || 1);
    if (rs === 1 && cs === 1) return;
    merges.set(`${r},${c}`, { r, c, rowspan: rs, colspan: cs });
  };

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (Array.isArray(item)) {
        push(Number(item[0]), Number(item[1]), Number(item[2]), Number(item[3]));
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const r = Number(item.row ?? item.r ?? item.rowIndex);
      const c = Number(item.col ?? item.c ?? item.colIndex ?? item.column);
      push(
        r,
        c,
        Number(item.rowspan ?? item.rs ?? item.rowSpan),
        Number(item.colspan ?? item.cs ?? item.colSpan),
      );
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (!value || typeof value !== 'object') continue;
      const v: any = value;
      const parsedKey = key.split(/[-,:]/).map(Number);
      const r = Number(v.row ?? v.r ?? parsedKey[0]);
      const c = Number(v.col ?? v.c ?? parsedKey[1]);
      push(
        r,
        c,
        Number(v.rowspan ?? v.rs ?? v.rowSpan),
        Number(v.colspan ?? v.cs ?? v.colSpan),
      );
    }
  }

  return merges;
}

function readColumnWidths(
  columns: any,
  minCol: number,
  maxCol: number,
): (number | null)[] | null {
  if (!columns || typeof columns !== 'object') return null;

  const widths: (number | null)[] = [];
  let found = false;
  for (let c = minCol; c <= maxCol; c++) {
    const col = columns[c] ?? columns[String(c)];
    const width = Number(col?.width ?? col?.w ?? col?.colWidth);
    if (Number.isFinite(width) && width > 0) {
      widths.push(Math.round(width));
      found = true;
    } else {
      widths.push(null);
    }
  }
  return found ? widths : null;
}

export function sheetToHtml(doc: YuqueDoc): string {
  let payload: any;
  try {
    payload = JSON.parse(doc.body);
  } catch {
    return '<p>（原文档为语雀表格，无法解析）</p>';
  }

  let sheets: any[] = [];
  try {
    if (typeof payload.sheet === 'string') {
      const inflated = zlib.inflateSync(Buffer.from(payload.sheet, 'latin1'));
      sheets = JSON.parse(inflated.toString('utf8'));
    } else if (Array.isArray(payload.sheets)) {
      sheets = payload.sheets;
    }
  } catch {
    return '<p>（原文档为语雀表格，解压失败）</p>';
  }

  const blocks: string[] = [];
  for (const sheet of sheets) {
    const rows = sheet?.data || {};
    const rowIndexes = Object.keys(rows)
      .map(Number)
      .sort((a, b) => a - b);
    if (!rowIndexes.length) continue;

    const merges = parseMergeCells(sheet?.mergeCells);
    const covered = new Set<string>();
    for (const { r, c, rowspan, colspan } of merges.values()) {
      for (let rr = r; rr < r + rowspan; rr++) {
        for (let cc = c; cc < c + colspan; cc++) {
          if (rr !== r || cc !== c) covered.add(`${rr},${cc}`);
        }
      }
    }

    const minCol = Math.min(
      ...rowIndexes.flatMap((r) =>
        Object.keys(rows[r] || {}).map(Number),
      ),
    );
    const maxCol = Math.max(
      ...rowIndexes.flatMap((r) =>
        Object.keys(rows[r] || {}).map(Number),
      ),
    );

    const colWidths = readColumnWidths(sheet?.columns, minCol, maxCol);
    const colgroup = colWidths
      ? `<colgroup>${colWidths
          .map((w) => (w ? `<col style="width:${w}px" />` : '<col />'))
          .join('')}</colgroup>`
      : '';

    const body = rowIndexes
      .map((r) => {
        const cells: string[] = [];
        for (let c = minCol; c <= maxCol; c++) {
          const key = `${r},${c}`;
          if (covered.has(key)) continue;

          const merge = merges.get(key);
          const spanAttrs =
            (merge && merge.colspan > 1 ? ` colspan="${merge.colspan}"` : '') +
            (merge && merge.rowspan > 1 ? ` rowspan="${merge.rowspan}"` : '');

          const cell = rows[r]?.[c] || {};
          const value = stripText(String(cell.v ?? cell.f ?? ''));
          cells.push(`<td${spanAttrs}>${escapeHtml(value)}</td>`);
        }
        return `<tr>${cells.join('')}</tr>`;
      })
      .join('');

    const sheetName = stripText(String(sheet?.name || ''));
    blocks.push(
      (sheetName ? `<p><strong>${escapeHtml(sheetName)}</strong></p>` : '') +
        `<table>${colgroup}<tbody>${body}</tbody></table>`,
    );
  }

  return blocks.length ? blocks.join('\n') : '<p>（原文档为语雀表格，内容为空）</p>';
}

export function renderDocHtml(
  doc: YuqueDoc,
  tocTitle: string,
  boardMode: 'text' | 'stub',
): string {
  const format = doc.format || sniffFormat(doc.body);

  if (format === 'lakeboard') return boardToHtml(doc, tocTitle, boardMode);
  if (format === 'lakesheet') return sheetToHtml(doc);

  const raw = doc.body || doc.bodyDraft || '';
  const html = sanitizeLakeHtml(raw);
  return html || '<p></p>';
}

function sniffFormat(body: string): string {
  const trimmed = (body || '').trim();
  if (trimmed.startsWith('{')) {
    if (/"format"\s*:\s*"lakeboard"/.test(trimmed)) return 'lakeboard';
    if (/"format"\s*:\s*"lakesheet"/.test(trimmed)) return 'lakesheet';
  }
  return 'lake';
}
