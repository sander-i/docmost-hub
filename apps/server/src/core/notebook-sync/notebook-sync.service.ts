import { Injectable, Logger } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { createHash } from 'crypto';
import slugify from '@sindresorhus/slugify';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { jsonToMarkdown } from '../../collaboration/collaboration.util';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import {
  NotebookSyncManifestDto,
  NotebookSyncPagesDto,
} from './dto/notebook-sync.dto';

type TimestampValue = Date | string;

interface LiveSpaceRow {
  id: string;
  name: string | null;
  slug: string;
  description: string | null;
}

interface LivePageRow {
  id: string;
  slugId: string;
  title: string | null;
  spaceId: string;
  parentPageId: string | null;
  position: string | null;
  createdAt: TimestampValue;
  updatedAt: TimestampValue;
}

interface PageContentRow {
  id: string;
  content: unknown;
}

export interface NotebookSyncManifestSpace {
  id: string;
  name: string;
  slug: string;
  description: string;
}

export interface NotebookSyncPageMetadata {
  id: string;
  slugId: string;
  title: string;
  spaceId: string;
  spaceSlug: string;
  spaceName: string;
  parentPageId: string | null;
  position: string | null;
  path: string[];
  url: string;
  createdAt: string;
  updatedAt: string;
}

export interface NotebookSyncManifestResponse {
  generatedAt: string;
  workspaceId: string;
  spaces: NotebookSyncManifestSpace[];
  pages: NotebookSyncPageMetadata[];
}

export interface NotebookSyncPageContent extends NotebookSyncPageMetadata {
  markdown: string;
  contentHash: string;
}

export interface NotebookSyncPagesResponse {
  generatedAt: string;
  pages: NotebookSyncPageContent[];
  missingPageIds: string[];
}

const UNTITLED_PAGE_TITLE = 'untitled';
const MAX_PAGE_PATH_DEPTH = 100;

function compareStrings(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function comparePaths(a: string[], b: string[]): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const diff = compareStrings(a[i], b[i]);
    if (diff !== 0) {
      return diff;
    }
  }
  return a.length - b.length;
}

function comparePageMetadata(
  a: NotebookSyncPageMetadata,
  b: NotebookSyncPageMetadata,
): number {
  return (
    compareStrings(a.spaceName, b.spaceName) ||
    comparePaths(a.path, b.path) ||
    compareStrings(a.id, b.id)
  );
}

function toIsoString(value: TimestampValue): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function getDisplayTitle(title: string | null): string {
  return title || UNTITLED_PAGE_TITLE;
}

function getSpaceName(space: LiveSpaceRow): string {
  return space.name || space.slug;
}

@Injectable()
export class NotebookSyncService {
  private readonly logger = new Logger(NotebookSyncService.name);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly environmentService: EnvironmentService,
  ) {}

  async getManifest(
    workspaceId: string,
    dto: NotebookSyncManifestDto,
  ): Promise<NotebookSyncManifestResponse> {
    const [liveSpaces, livePages] = await Promise.all([
      this.loadLiveSpaces(workspaceId),
      this.loadLivePageRefs(workspaceId),
    ]);

    const spaceIdFilter = Array.isArray(dto?.spaceIds)
      ? new Set(dto.spaceIds)
      : undefined;

    const spaces = liveSpaces
      .filter((space) => !spaceIdFilter || spaceIdFilter.has(space.id))
      .map((space) => this.toManifestSpace(space))
      .sort(
        (a, b) => compareStrings(a.name, b.name) || compareStrings(a.id, b.id),
      );

    const selectedSpaceById = new Map(spaces.map((space) => [space.id, space]));
    const liveSpaceIds = new Set(liveSpaces.map((space) => space.id));
    const livePageById = new Map(
      livePages
        .filter((page) => liveSpaceIds.has(page.spaceId))
        .map((page) => [page.id, page]),
    );

    const pages = livePages
      .filter((page) => selectedSpaceById.has(page.spaceId))
      .map((page) =>
        this.toPageMetadata(page, selectedSpaceById.get(page.spaceId), livePageById),
      )
      .sort(comparePageMetadata);

    return {
      generatedAt: new Date().toISOString(),
      workspaceId,
      spaces,
      pages,
    };
  }

  async getPages(
    workspaceId: string,
    dto: NotebookSyncPagesDto,
  ): Promise<NotebookSyncPagesResponse> {
    const requestedPageIds = Array.from(new Set(dto?.pageIds ?? []));

    const [liveSpaces, livePages] = await Promise.all([
      this.loadLiveSpaces(workspaceId),
      this.loadLivePageRefs(workspaceId),
    ]);

    const spaceById = new Map(liveSpaces.map((space) => [space.id, space]));
    const livePageById = new Map(
      livePages
        .filter((page) => spaceById.has(page.spaceId))
        .map((page) => [page.id, page]),
    );

    const returnedPageIds: string[] = [];
    const missingPageIds: string[] = [];
    for (const pageId of requestedPageIds) {
      if (livePageById.has(pageId)) {
        returnedPageIds.push(pageId);
      } else {
        missingPageIds.push(pageId);
      }
    }

    const contents = await this.loadPageContents(workspaceId, returnedPageIds);
    const contentById = new Map(contents.map((row) => [row.id, row.content]));

    const pages = returnedPageIds.map((pageId) => {
      const page = livePageById.get(pageId);
      const space = spaceById.get(page.spaceId);
      const metadata = this.toPageMetadata(page, space, livePageById);
      const markdown = this.toMarkdown(pageId, contentById.get(pageId));
      const contentHash = createHash('sha256')
        .update(markdown, 'utf8')
        .digest('hex');
      return { ...metadata, markdown, contentHash };
    });

    return {
      generatedAt: new Date().toISOString(),
      pages,
      missingPageIds,
    };
  }

  private async loadLiveSpaces(workspaceId: string): Promise<LiveSpaceRow[]> {
    return this.db
      .selectFrom('spaces')
      .select(['id', 'name', 'slug', 'description'])
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .execute();
  }

  private async loadLivePageRefs(workspaceId: string): Promise<LivePageRow[]> {
    return this.db
      .selectFrom('pages')
      .select([
        'id',
        'slugId',
        'title',
        'spaceId',
        'parentPageId',
        'position',
        'createdAt',
        'updatedAt',
      ])
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .execute();
  }

  private async loadPageContents(
    workspaceId: string,
    pageIds: string[],
  ): Promise<PageContentRow[]> {
    if (pageIds.length === 0) {
      return [];
    }

    return this.db
      .selectFrom('pages')
      .select(['id', 'content'])
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .where('id', 'in', pageIds)
      .execute();
  }

  private toManifestSpace(space: LiveSpaceRow): NotebookSyncManifestSpace {
    return {
      id: space.id,
      name: getSpaceName(space),
      slug: space.slug,
      description: space.description ?? '',
    };
  }

  private toPageMetadata(
    page: LivePageRow,
    space: LiveSpaceRow,
    livePageById: Map<string, LivePageRow>,
  ): NotebookSyncPageMetadata {
    const title = getDisplayTitle(page.title);
    const path = this.buildPagePath(page, livePageById);

    return {
      id: page.id,
      slugId: page.slugId,
      title,
      spaceId: page.spaceId,
      spaceSlug: space.slug,
      spaceName: getSpaceName(space),
      parentPageId: page.parentPageId ?? null,
      position: page.position ?? null,
      path,
      url: this.buildPageUrl(space.slug, page.slugId, title),
      createdAt: toIsoString(page.createdAt),
      updatedAt: toIsoString(page.updatedAt),
    };
  }

  private buildPagePath(
    page: LivePageRow,
    livePageById: Map<string, LivePageRow>,
  ): string[] {
    const path: string[] = [];
    const visited = new Set<string>();
    let current: LivePageRow | undefined = page;
    let depth = 0;

    while (current && depth < MAX_PAGE_PATH_DEPTH) {
      if (visited.has(current.id)) {
        break;
      }
      visited.add(current.id);
      path.unshift(getDisplayTitle(current.title));

      if (!current.parentPageId || visited.has(current.parentPageId)) {
        break;
      }

      const parent = livePageById.get(current.parentPageId);
      if (!parent) {
        break;
      }

      current = parent;
      depth++;
    }

    return path;
  }

  private buildPageUrl(
    spaceSlug: string,
    slugId: string,
    title: string,
  ): string {
    const baseUrl = this.environmentService.getAppUrl();
    // Mirrors the server-side export link format (export.service.ts) and the
    // client buildPageSlug: title truncated to 70 chars before slugifying.
    const truncatedTitle = title.substring(0, 70);
    const pageSlug = `${slugify(truncatedTitle)}-${slugId}`;
    return `${baseUrl}/s/${spaceSlug}/p/${pageSlug}`;
  }

  private toMarkdown(pageId: string, content: unknown): string {
    if (content === null || content === undefined) {
      return '';
    }

    try {
      const markdown = jsonToMarkdown(content);
      return typeof markdown === 'string' ? markdown : '';
    } catch (error: any) {
      this.logger.warn(
        `Failed to convert page ${pageId} content to markdown: ${error?.message ?? error}`,
      );
      return '';
    }
  }
}
