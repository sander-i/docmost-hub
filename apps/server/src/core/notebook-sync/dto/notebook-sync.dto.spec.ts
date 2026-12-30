import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  NotebookSyncManifestDto,
  NotebookSyncPagesDto,
} from './notebook-sync.dto';

async function constraintKeys(
  Dto: new () => object,
  payload: unknown,
): Promise<string[]> {
  const errors = await validate(plainToInstance(Dto, payload));
  return errors.flatMap((error) => [
    ...Object.keys(error.constraints ?? {}),
    ...(error.children ?? []).flatMap((child) =>
      Object.keys(child.constraints ?? {}),
    ),
  ]);
}

describe('NotebookSyncManifestDto', () => {
  it('accepts an empty payload', async () => {
    expect(await constraintKeys(NotebookSyncManifestDto, {})).toEqual([]);
  });

  it('accepts a list of space ids', async () => {
    expect(
      await constraintKeys(NotebookSyncManifestDto, {
        spaceIds: ['space-1', 'space-2'],
      }),
    ).toEqual([]);
  });

  it('rejects a non-array spaceIds value', async () => {
    expect(
      await constraintKeys(NotebookSyncManifestDto, { spaceIds: 'space-1' }),
    ).toContain('isArray');
  });

  it('rejects more than 200 space ids', async () => {
    const spaceIds = Array.from({ length: 201 }, (_, index) => `space-${index}`);

    expect(
      await constraintKeys(NotebookSyncManifestDto, { spaceIds }),
    ).toContain('arrayMaxSize');
  });

  it.each([
    ['a number', 42],
    ['an object', { id: 'space-1' }],
  ])('rejects a non-string space id (%s)', async (_label, item) => {
    expect(
      await constraintKeys(NotebookSyncManifestDto, { spaceIds: ['space-1', item] }),
    ).toContain('isString');
  });

  it('rejects an empty space id string', async () => {
    expect(
      await constraintKeys(NotebookSyncManifestDto, { spaceIds: [''] }),
    ).toContain('isNotEmpty');
  });
});

describe('NotebookSyncPagesDto', () => {
  it('accepts a non-empty list of page ids', async () => {
    expect(
      await constraintKeys(NotebookSyncPagesDto, {
        pageIds: ['page-1', 'page-2'],
      }),
    ).toEqual([]);
  });

  it('rejects a missing pageIds property', async () => {
    expect(await constraintKeys(NotebookSyncPagesDto, {})).toContain('isArray');
  });

  it('rejects a non-array pageIds value', async () => {
    expect(
      await constraintKeys(NotebookSyncPagesDto, { pageIds: 'page-1' }),
    ).toContain('isArray');
  });

  it('rejects an empty pageIds array', async () => {
    expect(
      await constraintKeys(NotebookSyncPagesDto, { pageIds: [] }),
    ).toContain('arrayNotEmpty');
  });

  it('rejects more than 200 page ids', async () => {
    const pageIds = Array.from({ length: 201 }, (_, index) => `page-${index}`);

    expect(
      await constraintKeys(NotebookSyncPagesDto, { pageIds }),
    ).toContain('arrayMaxSize');
  });

  it.each([
    ['a number', 42],
    ['an object', { id: 'page-1' }],
  ])('rejects a non-string page id (%s)', async (_label, item) => {
    expect(
      await constraintKeys(NotebookSyncPagesDto, { pageIds: ['page-1', item] }),
    ).toContain('isString');
  });

  it('rejects an empty page id string', async () => {
    expect(
      await constraintKeys(NotebookSyncPagesDto, { pageIds: ['page-1', ''] }),
    ).toContain('isNotEmpty');
  });
});
