import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { FastifyRequest } from 'fastify';
import { SkipTransform } from '../../common/decorators/skip-transform.decorator';
import { NotebookSyncGuard } from './notebook-sync.guard';
import { NotebookSyncService } from './notebook-sync.service';
import {
  NotebookSyncManifestDto,
  NotebookSyncPagesDto,
} from './dto/notebook-sync.dto';

@Controller('notebook-sync')
@UseGuards(NotebookSyncGuard)
export class NotebookSyncController {
  private readonly logger = new Logger(NotebookSyncController.name);

  constructor(private readonly notebookSyncService: NotebookSyncService) {}

  @SkipTransform()
  @HttpCode(HttpStatus.OK)
  @Post('ping')
  ping(@Req() req: FastifyRequest) {
    return {
      ok: true,
      workspaceId: this.resolveWorkspaceId(req),
    };
  }

  @SkipTransform()
  @HttpCode(HttpStatus.OK)
  @Post('manifest')
  async manifest(
    @Req() req: FastifyRequest,
    @Body() dto: NotebookSyncManifestDto,
  ) {
    const workspaceId = this.resolveWorkspaceId(req);
    const result = await this.notebookSyncService.getManifest(
      workspaceId,
      dto ?? {},
    );

    this.logger.debug(
      `notebook-sync manifest: workspace=${workspaceId} spaces=${result.spaces.length} pages=${result.pages.length}`,
    );

    return result;
  }

  @SkipTransform()
  @HttpCode(HttpStatus.OK)
  @Post('pages')
  async pages(
    @Req() req: FastifyRequest,
    @Body() dto: NotebookSyncPagesDto,
  ) {
    const workspaceId = this.resolveWorkspaceId(req);
    const result = await this.notebookSyncService.getPages(workspaceId, dto);

    this.logger.debug(
      `notebook-sync pages: workspace=${workspaceId} requested=${dto?.pageIds?.length ?? 0} returned=${result.pages.length} missing=${result.missingPageIds.length}`,
    );

    return result;
  }

  private resolveWorkspaceId(req: FastifyRequest): string {
    const workspaceId = (req.raw as any)?.workspaceId;
    if (!workspaceId) {
      throw new UnauthorizedException('Workspace not found');
    }
    return workspaceId;
  }
}
