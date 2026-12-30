import { Module } from '@nestjs/common';
import { NotebookSyncController } from './notebook-sync.controller';
import { NotebookSyncGuard } from './notebook-sync.guard';
import { NotebookSyncService } from './notebook-sync.service';

@Module({
  controllers: [NotebookSyncController],
  providers: [NotebookSyncService, NotebookSyncGuard],
})
export class NotebookSyncModule {}
