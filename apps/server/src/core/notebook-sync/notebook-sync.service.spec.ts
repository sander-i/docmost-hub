import { Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { jsonToMarkdown } from '../../collaboration/collaboration.util';
import { NotebookSyncService } from './notebook-sync.service';

jest.mock('../../collaboration/collaboration.util', () => ({
  jsonToMarkdown: jest.fn(),
}));

const mockedJsonToMarkdown = jsonToMarkdown as jest.MockedFunction<
  typeof jsonToMarkdown
>;

type Row = Record<string, any>;

interface FakeQueryRecord {
  table: string;
  selected: string[];
  conditions: Array<{ column: string; op: string; value: unknown }>;
}

class FakeQueryBuilder {
  private selected: string[] = [];
  private conditions: Array<{
    column: string;
    op: string;
    value: unknown;
  }> = [];

  constructor(
    private readonly db: FakeDb,
    private readonly table: string,
  ) {}

  select(fields: string[]) {
    this.selected = [...fields];
    return this;
  }

  where(column: string, op: string, value: unknown) {
    this.conditions.push({ column, op, value });
    return this;
  }

  execute() {
    this.db.executed.push({
      table: this.table,
      selected: [...this.selected],
      conditions: [...this.conditions],
    });

    const rows = this.db.data[this.table] ?? [];
    const matched = rows.filter((row) =>
      this.conditions.every((condition) => this.matches(row, condition)),
    );

    return Promise.resolve(
      matched.map((row) => {
        const projected: Row = {};
        for (const field of this.selected) {
          projected[field] = row[field];
        }
        return projected;
      }),
    );
  }

  private matches(
    row: Row,
    condition: { column: string; op: string; value: unknown },
  ): boolean {
    const value = row[condition.column];
    switch (condition.op) {
      case '=':
        return value === condition.value;
      case 'is':
        return condition.value === null
          ? value === null || value === undefined
          : value === condition.value;
      case 'in':
        return (
          Array.isArray(condition.value) && condition.value.includes(value)
        );
      default:
        throw new Error(`Unsupported fake Kysely operator: ${condition.op}`);
    }
  }
}

class FakeDb {
  executed: FakeQueryRecord[] = [];

  constructor(
    public readonly data: { spaces: Row[]; pages: Row[] },
  ) {}

  selectFrom(table: string) {
    return new FakeQueryBuilder(this, table);
  }
}

const WORKSPACE_ID = 'workspace-1';
const APP_URL = 'https://docmost.example';

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function createService(data: { spaces: Row[]; pages: Row[] }) {
  const db = new FakeDb(data);
  const environmentService = {
    getAppUrl: jest.fn().mockReturnValue(APP_URL),
  } as any;
  return {
    db,
    environmentService,
    service: new NotebookSyncService(db as any, environmentService),
  };
}

function baseSpace(overrides: Row = {}): Row {
  return {
    id: 'space-1',
    name: 'Engineering',
    slug: 'engineering',
    description: 'Engineering docs',
    workspaceId: WORKSPACE_ID,
    deletedAt: null,
    ...overrides,
  };
}

function basePage(overrides: Row = {}): Row {
  return {
    id: 'page-1',
    slugId: 'slug-1',
    title: 'Page',
    spaceId: 'space-1',
    parentPageId: null,
    position: 'a',
    content: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    workspaceId: WORKSPACE_ID,
    deletedAt: null,
    ...overrides,
  };
}

function mainFixture() {
  return {
    spaces: [
      baseSpace(),
      baseSpace({
        id: 'space-2',
        name: null,
        slug: 'handbook',
        description: null,
      }),
      baseSpace({
        id: 'space-deleted',
        name: 'Deleted Space',
        slug: 'deleted-space',
        deletedAt: new Date('2026-01-05T00:00:00.000Z'),
      }),
      baseSpace({
        id: 'space-other-workspace',
        name: 'Other Workspace Space',
        slug: 'other-workspace',
        workspaceId: 'workspace-2',
      }),
    ],
    pages: [
      basePage({
        id: 'page-root',
        slugId: 'root1',
        title: 'Root',
        position: 'a',
        content: { text: 'Root content' },
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-02T00:00:00.000Z'),
      }),
      basePage({
        id: 'page-child',
        slugId: 'child1',
        title: 'Child',
        parentPageId: 'page-root',
        position: 'b',
        content: { text: 'Child content' },
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-04T00:00:00.000Z',
      }),
      basePage({
        id: 'page-grand',
        slugId: 'grand1',
        title: 'Grandchild',
        parentPageId: 'page-child',
        position: 'c',
        content: { text: 'Grandchild content' },
        createdAt: new Date('2026-01-05T00:00:00.000Z'),
        updatedAt: new Date('2026-01-06T00:00:00.000Z'),
      }),
      basePage({
        id: 'page-welcome',
        slugId: 'welcome1',
        title: 'Welcome',
        spaceId: 'space-2',
        content: { text: 'Welcome content' },
      }),
      basePage({
        id: 'page-deleted',
        title: 'Deleted Page',
        deletedAt: new Date('2026-01-07T00:00:00.000Z'),
      }),
      basePage({
        id: 'page-in-deleted-space',
        title: 'Page In Deleted Space',
        spaceId: 'space-deleted',
      }),
      basePage({
        id: 'page-other-workspace',
        title: 'Other Workspace Page',
        spaceId: 'space-other-workspace',
        workspaceId: 'workspace-2',
      }),
    ],
  };
}

describe('NotebookSyncService', () => {
  beforeEach(() => {
    mockedJsonToMarkdown.mockReset();
    mockedJsonToMarkdown.mockImplementation((content: any) => {
      if (!content || typeof content !== 'object') {
        return '';
      }
      return `md:${content.text ?? ''}`;
    });
  });

  describe('getManifest', () => {
    it('returns live spaces and pages scoped to the workspace with deleted filters', async () => {
      const { service, db } = createService(mainFixture());

      const result = await service.getManifest(WORKSPACE_ID, {});

      expect(result.workspaceId).toBe(WORKSPACE_ID);
      expect(new Date(result.generatedAt).toISOString()).toBe(result.generatedAt);
      expect(result.spaces).toEqual([
        {
          id: 'space-1',
          name: 'Engineering',
          slug: 'engineering',
          description: 'Engineering docs',
        },
        {
          id: 'space-2',
          name: 'handbook',
          slug: 'handbook',
          description: '',
        },
      ]);
      expect(result.pages.map((page) => page.id)).toEqual([
        'page-root',
        'page-child',
        'page-grand',
        'page-welcome',
      ]);

      expect(db.executed).toHaveLength(2);
      expect(db.executed[0].table).toBe('spaces');
      expect(db.executed[0].conditions).toEqual(
        expect.arrayContaining([
          { column: 'workspaceId', op: '=', value: WORKSPACE_ID },
          { column: 'deletedAt', op: 'is', value: null },
        ]),
      );
      expect(db.executed[1].table).toBe('pages');
      expect(db.executed[1].conditions).toEqual(
        expect.arrayContaining([
          { column: 'workspaceId', op: '=', value: WORKSPACE_ID },
          { column: 'deletedAt', op: 'is', value: null },
        ]),
      );
    });

    it('builds nested paths and mirrors the export URL format', async () => {
      const { service } = createService(mainFixture());

      const result = await service.getManifest(WORKSPACE_ID, {});
      const grandchild = result.pages.find((page) => page.id === 'page-grand');

      expect(grandchild).toEqual({
        id: 'page-grand',
        slugId: 'grand1',
        title: 'Grandchild',
        spaceId: 'space-1',
        spaceSlug: 'engineering',
        spaceName: 'Engineering',
        parentPageId: 'page-child',
        position: 'c',
        path: ['Root', 'Child', 'Grandchild'],
        url: 'https://docmost.example/s/engineering/p/grandchild-grand1',
        createdAt: '2026-01-05T00:00:00.000Z',
        updatedAt: '2026-01-06T00:00:00.000Z',
      });
    });

    it('filters spaces and pages when spaceIds is provided', async () => {
      const { service } = createService(mainFixture());

      const result = await service.getManifest(WORKSPACE_ID, {
        spaceIds: ['space-2'],
      });

      expect(result.spaces.map((space) => space.id)).toEqual(['space-2']);
      expect(result.pages.map((page) => page.id)).toEqual(['page-welcome']);
    });

    it('returns nothing when spaceIds is an empty filter', async () => {
      const { service } = createService(mainFixture());

      const result = await service.getManifest(WORKSPACE_ID, { spaceIds: [] });

      expect(result.spaces).toEqual([]);
      expect(result.pages).toEqual([]);
    });

    it('returns nothing for unknown spaceIds', async () => {
      const { service } = createService(mainFixture());

      const result = await service.getManifest(WORKSPACE_ID, {
        spaceIds: ['unknown-space'],
      });

      expect(result.spaces).toEqual([]);
      expect(result.pages).toEqual([]);
    });

    it('treats a missing or deleted parent as the root of the path', async () => {
      const { service } = createService({
        spaces: [baseSpace()],
        pages: [
          basePage({
            id: 'page-child',
            title: 'Child',
            parentPageId: 'page-deleted-parent',
          }),
          basePage({
            id: 'page-deleted-parent',
            title: 'Deleted Parent',
            deletedAt: new Date('2026-01-01T00:00:00.000Z'),
          }),
          basePage({
            id: 'page-no-parent-record',
            title: 'Orphan',
            parentPageId: 'missing-parent',
          }),
        ],
      });

      const result = await service.getManifest(WORKSPACE_ID, {});
      const paths = Object.fromEntries(
        result.pages.map((page) => [page.id, page.path]),
      );

      expect(paths['page-child']).toEqual(['Child']);
      expect(paths['page-no-parent-record']).toEqual(['Orphan']);
    });

    it('is cycle-safe for parent loops', async () => {
      const { service } = createService({
        spaces: [baseSpace()],
        pages: [
          basePage({
            id: 'page-a',
            title: 'A',
            parentPageId: 'page-b',
          }),
          basePage({
            id: 'page-b',
            title: 'B',
            parentPageId: 'page-a',
          }),
          basePage({
            id: 'page-self',
            title: 'Self',
            parentPageId: 'page-self',
          }),
        ],
      });

      const result = await service.getManifest(WORKSPACE_ID, {});
      const paths = Object.fromEntries(
        result.pages.map((page) => [page.id, page.path]),
      );

      expect(paths['page-a']).toEqual(['B', 'A']);
      expect(paths['page-b']).toEqual(['A', 'B']);
      expect(paths['page-self']).toEqual(['Self']);
    });

    it('sorts pages by spaceName, path, then id deterministically', async () => {
      const { service } = createService({
        spaces: [baseSpace()],
        pages: [
          basePage({ id: 'page-b', title: 'Same' }),
          basePage({ id: 'page-a', title: 'Same' }),
          basePage({ id: 'page-aa', title: 'A' }),
        ],
      });

      const first = await service.getManifest(WORKSPACE_ID, {});
      const second = await service.getManifest(WORKSPACE_ID, {});

      expect(first.pages.map((page) => page.id)).toEqual([
        'page-aa',
        'page-a',
        'page-b',
      ]);
      expect(second.pages).toEqual(first.pages);
    });

    it('falls back to "untitled" for empty page titles and truncates URL title to 70 chars', async () => {
      const longTitle = 'A'.repeat(80);
      const { service } = createService({
        spaces: [baseSpace({ slug: 'eng' })],
        pages: [
          basePage({ id: 'page-empty-title', title: null, slugId: 's1' }),
          basePage({
            id: 'page-long-title',
            title: longTitle,
            slugId: 's2',
            spaceId: 'space-1',
          }),
        ],
      });

      const result = await service.getManifest(WORKSPACE_ID, {});
      const emptyTitlePage = result.pages.find(
        (page) => page.id === 'page-empty-title',
      );
      const longTitlePage = result.pages.find(
        (page) => page.id === 'page-long-title',
      );

      expect(emptyTitlePage.title).toBe('untitled');
      expect(emptyTitlePage.path).toEqual(['untitled']);
      expect(emptyTitlePage.url).toBe(
        'https://docmost.example/s/eng/p/untitled-s1',
      );
      expect(longTitlePage.url).toBe(
        `https://docmost.example/s/eng/p/${'a'.repeat(70)}-s2`,
      );
    });
  });

  describe('getPages', () => {
    it('returns metadata, markdown, and sha256 contentHash in requested order', async () => {
      const { service } = createService(mainFixture());

      const result = await service.getPages(WORKSPACE_ID, {
        pageIds: ['page-grand', 'page-root', 'page-child'],
      });

      expect(result.missingPageIds).toEqual([]);
      expect(new Date(result.generatedAt).toISOString()).toBe(result.generatedAt);
      expect(result.pages.map((page) => page.id)).toEqual([
        'page-grand',
        'page-root',
        'page-child',
      ]);

      const grandchild = result.pages[0];
      expect(grandchild).toEqual({
        id: 'page-grand',
        slugId: 'grand1',
        title: 'Grandchild',
        spaceId: 'space-1',
        spaceSlug: 'engineering',
        spaceName: 'Engineering',
        parentPageId: 'page-child',
        position: 'c',
        path: ['Root', 'Child', 'Grandchild'],
        url: 'https://docmost.example/s/engineering/p/grandchild-grand1',
        createdAt: '2026-01-05T00:00:00.000Z',
        updatedAt: '2026-01-06T00:00:00.000Z',
        markdown: 'md:Grandchild content',
        contentHash: sha256('md:Grandchild content'),
      });
    });

    it('returns missingPageIds for unknown, deleted, other-workspace, and deleted-space pages', async () => {
      const { service, db } = createService(mainFixture());

      const result = await service.getPages(WORKSPACE_ID, {
        pageIds: [
          'page-grand',
          'unknown-page',
          'page-deleted',
          'page-root',
          'page-grand',
          'page-other-workspace',
          'page-in-deleted-space',
        ],
      });

      expect(result.pages.map((page) => page.id)).toEqual([
        'page-grand',
        'page-root',
      ]);
      expect(result.missingPageIds).toEqual([
        'unknown-page',
        'page-deleted',
        'page-other-workspace',
        'page-in-deleted-space',
      ]);

      const contentQuery = db.executed.filter(
        (query) =>
          query.table === 'pages' && query.selected.includes('content'),
      );
      expect(contentQuery).toHaveLength(1);
      expect(contentQuery[0].conditions).toEqual(
        expect.arrayContaining([
          { column: 'workspaceId', op: '=', value: WORKSPACE_ID },
          { column: 'deletedAt', op: 'is', value: null },
          { column: 'id', op: 'in', value: ['page-grand', 'page-root'] },
        ]),
      );
    });

    it('uses an empty markdown string when content is null or missing', async () => {
      const { service } = createService({
        spaces: [baseSpace()],
        pages: [
          basePage({ id: 'page-null', title: 'Null', content: null }),
          basePage({ id: 'page-missing', title: 'Missing' }),
        ],
      });

      const result = await service.getPages(WORKSPACE_ID, {
        pageIds: ['page-null', 'page-missing'],
      });

      expect(result.pages).toHaveLength(2);
      for (const page of result.pages) {
        expect(page.markdown).toBe('');
        expect(page.contentHash).toBe(sha256(''));
      }
      expect(mockedJsonToMarkdown).not.toHaveBeenCalled();
    });

    it('falls back to empty markdown and logs a warning when conversion throws', async () => {
      const { service } = createService(mainFixture());
      mockedJsonToMarkdown.mockImplementationOnce(() => {
        throw new Error('conversion failed');
      });
      const warnSpy = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);

      try {
        const result = await service.getPages(WORKSPACE_ID, {
          pageIds: ['page-root'],
        });

        expect(result.pages[0].markdown).toBe('');
        expect(result.pages[0].contentHash).toBe(sha256(''));
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Failed to convert page page-root'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('returns empty results without a content query when pageIds is empty', async () => {
      const { service, db } = createService(mainFixture());

      const result = await service.getPages(WORKSPACE_ID, { pageIds: [] });

      expect(result.pages).toEqual([]);
      expect(result.missingPageIds).toEqual([]);
      expect(
        db.executed.some((query) => query.selected.includes('content')),
      ).toBe(false);
    });
  });
});
