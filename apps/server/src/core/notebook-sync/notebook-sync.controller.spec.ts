import { UnauthorizedException } from '@nestjs/common';
import { SKIP_TRANSFORM_KEY } from '../../common/decorators/skip-transform.decorator';
import { NotebookSyncController } from './notebook-sync.controller';

jest.mock('../../collaboration/collaboration.util', () => ({
  jsonToMarkdown: jest.fn(),
}));

function requestWithWorkspace(workspaceId: unknown): any {
  return { raw: { workspaceId } };
}

describe('NotebookSyncController', () => {
  const service = {
    getManifest: jest.fn(),
    getPages: jest.fn(),
  } as any;
  let controller: NotebookSyncController;

  beforeEach(() => {
    jest.clearAllMocks();
    controller = new NotebookSyncController(service);
  });

  it('skips the global response transform on every handler', () => {
    for (const key of ['ping', 'manifest', 'pages'] as const) {
      expect(Reflect.getMetadata(SKIP_TRANSFORM_KEY, NotebookSyncController.prototype[key])).toBe(
        true,
      );
    }
  });

  it('ping returns ok and the workspace id from the raw request', () => {
    expect(controller.ping(requestWithWorkspace('workspace-1'))).toEqual({
      ok: true,
      workspaceId: 'workspace-1',
    });
  });

  it('rejects requests when the workspace id is missing', () => {
    expect(() =>
      controller.ping(requestWithWorkspace(undefined)),
    ).toThrow(UnauthorizedException);
    expect(() => controller.ping(requestWithWorkspace(undefined))).toThrow(
      'Workspace not found',
    );
  });

  it('manifest delegates with the workspace id and body', async () => {
    service.getManifest.mockResolvedValue({
      generatedAt: '2026-01-01T00:00:00.000Z',
      workspaceId: 'workspace-1',
      spaces: [],
      pages: [],
    });

    await expect(
      controller.manifest(requestWithWorkspace('workspace-1'), {
        spaceIds: ['space-1'],
      }),
    ).resolves.toEqual({
      generatedAt: '2026-01-01T00:00:00.000Z',
      workspaceId: 'workspace-1',
      spaces: [],
      pages: [],
    });
    expect(service.getManifest).toHaveBeenCalledWith('workspace-1', {
      spaceIds: ['space-1'],
    });
  });

  it('manifest defaults to an empty body when dto is undefined', async () => {
    service.getManifest.mockResolvedValue({
      generatedAt: '2026-01-01T00:00:00.000Z',
      workspaceId: 'workspace-1',
      spaces: [],
      pages: [],
    });

    await controller.manifest(requestWithWorkspace('workspace-1'), undefined);

    expect(service.getManifest).toHaveBeenCalledWith('workspace-1', {});
  });

  it('pages delegates with the workspace id and body', async () => {
    service.getPages.mockResolvedValue({
      generatedAt: '2026-01-01T00:00:00.000Z',
      pages: [],
      missingPageIds: ['missing'],
    });

    await expect(
      controller.pages(requestWithWorkspace('workspace-1'), {
        pageIds: ['page-1'],
      }),
    ).resolves.toEqual({
      generatedAt: '2026-01-01T00:00:00.000Z',
      pages: [],
      missingPageIds: ['missing'],
    });
    expect(service.getPages).toHaveBeenCalledWith('workspace-1', {
      pageIds: ['page-1'],
    });
  });

  it('pages rejects requests when the workspace id is missing', async () => {
    await expect(
      controller.pages(requestWithWorkspace(''), { pageIds: ['page-1'] }),
    ).rejects.toThrow('Workspace not found');
    expect(service.getPages).not.toHaveBeenCalled();
  });
});
