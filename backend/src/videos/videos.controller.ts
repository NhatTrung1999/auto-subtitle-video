import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { mkdirSync } from 'fs';
import { extname, join } from 'path';
import { randomUUID } from 'crypto';
import { VideosService } from './videos.service';
import { getTempUploadDir } from './video-config';

const tempUploadDir = getTempUploadDir();
const chunkPartDir = join(tempUploadDir, 'chunk-parts');

mkdirSync(tempUploadDir, { recursive: true });
mkdirSync(chunkPartDir, { recursive: true });

@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post('chunk-upload')
  @UseInterceptors(
    FileInterceptor('chunk', {
      storage: diskStorage({
        destination: chunkPartDir,
        filename: (req, file, callback) => {
          const filename = `${randomUUID()}.part`;
          callback(null, filename);
        },
      }),

      // Không set limits.fileSize để bỏ giới hạn upload trong code.
      // Giới hạn thực tế sẽ phụ thuộc ổ đĩa, server, hoặc proxy.
    }),
  )
  uploadChunk(
    @UploadedFile() chunk: Express.Multer.File,
    @Body('uploadId') uploadId: string,
    @Body('chunkIndex') chunkIndex: string,
    @Body('totalChunks') totalChunks: string,
  ) {
    return this.videosService.saveChunk({
      chunk,
      uploadId,
      chunkIndex,
      totalChunks,
    });
  }

  @Post('complete-upload')
  completeUpload(
    @Body('uploadId') uploadId: string,
    @Body('filename') filename: string,
    @Body('totalChunks') totalChunks: string,
    @Body('mimetype') mimetype: string,
  ) {
    return this.videosService.completeChunkUpload({
      uploadId,
      filename,
      totalChunks,
      mimetype,
    });
  }

  @Post('generate-subtitle-job')
  @UseInterceptors(
    FileInterceptor('video', {
      storage: diskStorage({
        destination: tempUploadDir,
        filename: (req, file, callback) => {
          const fileExt = extname(file.originalname) || '.mp4';
          const filename = `${randomUUID()}${fileExt}`;
          callback(null, filename);
        },
      }),

      // Không set limits.fileSize để bỏ giới hạn video trong code.
    }),
  )
  async createGenerateSubtitleJob(
    @UploadedFile() file: Express.Multer.File,
    @Body('mode') mode: string,
  ) {
    return this.videosService.createGenerateSubtitleJob(file, mode);
  }

  @Get('jobs/:jobId')
  getJob(@Param('jobId') jobId: string) {
    return this.videosService.getJob(jobId);
  }
}
