import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import axios from 'axios';
import FormData from 'form-data';
import { randomUUID } from 'crypto';
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { dirname, extname, join, resolve } from 'path';
import { spawn } from 'child_process';
import {
  getDataDir,
  getPublicBackendUrl,
  getRetentionDays,
  getStorageDir,
  getSubtitleSpeedMode,
  getSubtitleServiceUrl,
  getTempUploadDir,
} from './video-config';

const HLS_COPY_MAX_BYTES = 1024 * 1024 * 1024;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SAFE_UPLOAD_ID_PATTERN = /^[a-zA-Z0-9_-]{1,120}$/;
const VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.mkv',
  '.webm',
  '.avi',
  '.m4v',
]);

type JobStatus =
  | 'pending'
  | 'processing_hls'
  | 'processing_audio'
  | 'processing_subtitle'
  | 'completed'
  | 'failed';

type SubtitleItem = {
  key: string;
  label: string;
  language: string;
  url: string;
};

type VideoJob = {
  jobId: string;
  status: JobStatus;
  progress: number;
  message: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  videoId?: string;
  hlsUrl?: string;
  subtitleUrl?: string;
  subtitles?: SubtitleItem[];
  sourceLanguage?: string;
  subtitleLanguage?: string;
  languageProbability?: number;
  duration?: number;
  mode?: string;
  error?: string;
};

type ProcessingFile = Express.Multer.File & {
  tempFolder?: string;
};

type SubtitleServiceResult = {
  subtitleContent: string;
  sourceLanguage: string;
  subtitleLanguage: string;
  languageProbability?: number;
  duration?: number;
  mode?: string;
};

class VideoJobStore {
  private readonly jobs = new Map<string, VideoJob>();

  constructor(private readonly filePath: string) {
    this.load();
  }

  get(jobId: string) {
    return this.jobs.get(jobId);
  }

  set(job: VideoJob) {
    this.jobs.set(job.jobId, job);
    this.save();
  }

  update(jobId: string, patch: Partial<VideoJob>, retentionDays: number) {
    const job = this.jobs.get(jobId);

    if (!job) {
      return undefined;
    }

    Object.assign(job, patch);
    this.touch(job, retentionDays);
    this.save();

    return job;
  }

  values() {
    return Array.from(this.jobs.values());
  }

  delete(jobId: string) {
    const deleted = this.jobs.delete(jobId);

    if (deleted) {
      this.save();
    }
  }

  private touch(job: VideoJob, retentionDays: number) {
    const now = new Date();

    job.updatedAt = now.toISOString();
    job.expiresAt = addDays(now, retentionDays).toISOString();
  }

  private load() {
    if (!existsSync(this.filePath)) {
      return;
    }

    try {
      const content = readFileSync(this.filePath, 'utf8');
      const jobs = JSON.parse(content) as VideoJob[];

      if (!Array.isArray(jobs)) {
        return;
      }

      for (const job of jobs) {
        if (job?.jobId) {
          this.jobs.set(job.jobId, job);
        }
      }
    } catch (error) {
      console.error('Load jobs file failed:', error);
    }
  }

  private save() {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(
      this.filePath,
      `${JSON.stringify(this.values(), null, 2)}\n`,
      'utf8',
    );
  }
}

@Injectable()
export class VideosService implements OnModuleInit, OnModuleDestroy {
  private readonly storageDir = getStorageDir();
  private readonly tempUploadDir = getTempUploadDir();
  private readonly dataDir = getDataDir();
  private readonly chunkDir = join(this.tempUploadDir, 'chunks');
  private readonly mergedDir = join(this.tempUploadDir, 'merged');
  private readonly publicBackendUrl = getPublicBackendUrl();
  private readonly subtitleServiceUrl = getSubtitleServiceUrl();
  private readonly subtitleSpeedMode = getSubtitleSpeedMode();
  private readonly retentionDays = getRetentionDays();
  private readonly jobs = new VideoJobStore(join(this.dataDir, 'jobs.json'));
  private cleanupTimer?: NodeJS.Timeout;

  onModuleInit() {
    mkdirSync(this.storageDir, { recursive: true });
    mkdirSync(this.tempUploadDir, { recursive: true });
    mkdirSync(this.dataDir, { recursive: true });

    this.cleanupExpiredData();
    this.cleanupTimer = setInterval(() => {
      this.cleanupExpiredData();
    }, CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
  }

  saveChunk(params: {
    chunk: Express.Multer.File;
    uploadId: string;
    chunkIndex: string | number;
    totalChunks: string | number;
  }) {
    const { chunk } = params;
    const uploadId = this.validateUploadId(params.uploadId);
    const chunkIndex = this.parseChunkIndex(params.chunkIndex);
    const totalChunks = this.parseTotalChunks(params.totalChunks);

    if (!chunk || !chunk.path || !existsSync(chunk.path)) {
      throw new BadRequestException('Chunk file is required');
    }

    if (chunkIndex >= totalChunks) {
      throw new BadRequestException('chunkIndex must be smaller than totalChunks');
    }

    const uploadFolder = this.safeJoin(this.chunkDir, uploadId);

    mkdirSync(uploadFolder, { recursive: true });

    const targetPath = this.safeJoin(uploadFolder, `chunk_${chunkIndex}`);

    renameSync(chunk.path, targetPath);

    return {
      message: 'Chunk uploaded successfully',
      uploadId,
      chunkIndex,
      totalChunks,
    };
  }

  async completeChunkUpload(params: {
    uploadId: string;
    filename: string;
    totalChunks: string | number;
    mimetype?: string;
  }) {
    const uploadId = this.validateUploadId(params.uploadId);
    const totalChunks = this.parseTotalChunks(params.totalChunks);
    const safeFilename = this.sanitizeVideoFilename(params.filename);

    this.validateVideoMimeType(params.mimetype || 'video/mp4');

    const uploadFolder = this.safeJoin(this.chunkDir, uploadId);

    if (!existsSync(uploadFolder)) {
      throw new BadRequestException('Upload folder not found');
    }

    for (let i = 0; i < totalChunks; i++) {
      const chunkPath = this.safeJoin(uploadFolder, `chunk_${i}`);

      if (!existsSync(chunkPath)) {
        throw new BadRequestException(`Missing chunk ${i}`);
      }
    }

    const mergedFolder = this.safeJoin(this.mergedDir, uploadId);

    mkdirSync(mergedFolder, { recursive: true });

    const fileExt = extname(safeFilename) || '.mp4';
    const mergedPath = this.safeJoin(mergedFolder, `original${fileExt}`);

    await this.mergeChunks(uploadFolder, mergedPath, totalChunks);

    rmSync(uploadFolder, {
      recursive: true,
      force: true,
    });

    const fileForJob = {
      path: mergedPath,
      originalname: safeFilename,
      mimetype: params.mimetype || 'video/mp4',
      tempFolder: mergedFolder,
    } as ProcessingFile;

    const job = this.createGenerateSubtitleJob(fileForJob, 'multi');

    return {
      uploadId,
      filename: safeFilename,
      ...job,
    };
  }

  createGenerateSubtitleJob(file: ProcessingFile, mode = 'multi') {
    this.validateProcessingFile(file);

    const jobId = randomUUID();
    const now = new Date();

    const job: VideoJob = {
      jobId,
      status: 'pending',
      progress: 0,
      message: 'Đã nhận video. Đang chờ xử lý...',
      mode,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      expiresAt: addDays(now, this.retentionDays).toISOString(),
    };

    this.jobs.set(job);

    this.processVideoJob(jobId, file).catch((error) => {
      console.error(error);

      this.updateJob(jobId, {
        status: 'failed',
        progress: 100,
        message: 'Xử lý video thất bại.',
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    });

    return {
      message: 'Job created successfully',
      jobId,
      statusUrl: `${this.publicBackendUrl}/videos/jobs/${jobId}`,
    };
  }

  getJob(jobId: string) {
    const job = this.jobs.get(jobId);

    if (!job) {
      throw new NotFoundException('Job not found');
    }

    return job;
  }

  private async processVideoJob(jobId: string, file: ProcessingFile) {
    const job = this.jobs.get(jobId);

    if (!job) return;

    const videoId = randomUUID();
    const videoFolder = this.safeJoin(this.storageDir, 'videos', videoId);
    const hlsFolder = this.safeJoin(videoFolder, 'hls');
    const subtitleFolder = this.safeJoin(videoFolder, 'subtitles');

    mkdirSync(videoFolder, { recursive: true });
    mkdirSync(hlsFolder, { recursive: true });
    mkdirSync(subtitleFolder, { recursive: true });

    const safeFilename = this.sanitizeVideoFilename(file.originalname);
    const fileExt = extname(safeFilename) || '.mp4';
    const originalVideoPath = this.safeJoin(videoFolder, `original${fileExt}`);
    const audioPath = this.safeJoin(videoFolder, 'audio.mp3');

    // Quan trọng cho video lớn: move file thay vì copy để tránh nhân đôi dung lượng.
    this.moveFile(file.path, originalVideoPath);

    if (file.tempFolder && existsSync(file.tempFolder)) {
      this.removeInside(this.mergedDir, file.tempFolder);
    }

    this.updateJob(jobId, {
      videoId,
      status: 'processing_hls',
      progress: 20,
      message: 'Đang tạo HLS và tách audio...',
    });

    await Promise.all([
      this.createHlsOptimized(originalVideoPath, hlsFolder),
      this.extractAudio(originalVideoPath, audioPath),
    ]);

    this.updateJob(jobId, {
      status: 'processing_subtitle',
      progress: 45,
      message: 'Đang nhận diện subtitle gốc từ audio...',
    });

    const originalSubtitleResult =
      await this.callPythonSubtitleFromAudioService(
        audioPath,
        'audio.mp3',
        'transcribe',
      );

    const sourceLanguage = originalSubtitleResult.subtitleLanguage || 'auto';

    const {
      englishSubtitleContent,
      vietnameseSubtitleContent,
      chineseSubtitleContent,
    } =
      this.subtitleSpeedMode === 'quality'
        ? await this.createQualitySubtitleContents(
            jobId,
            audioPath,
            sourceLanguage,
            originalSubtitleResult,
          )
        : await this.createFastCpuSubtitleContents(
            jobId,
            sourceLanguage,
            originalSubtitleResult,
          );

    const vietnameseSubtitleFilename = 'vietnamese.vtt';
    const englishSubtitleFilename = 'english.vtt';
    const chineseSubtitleFilename = 'chinese.vtt';

    writeFileSync(
      this.safeJoin(subtitleFolder, vietnameseSubtitleFilename),
      ensureTrailingNewline(vietnameseSubtitleContent),
      'utf8',
    );

    writeFileSync(
      this.safeJoin(subtitleFolder, englishSubtitleFilename),
      ensureTrailingNewline(englishSubtitleContent),
      'utf8',
    );

    writeFileSync(
      this.safeJoin(subtitleFolder, chineseSubtitleFilename),
      ensureTrailingNewline(chineseSubtitleContent),
      'utf8',
    );

    const hlsUrl = `${this.publicBackendUrl}/media/videos/${videoId}/hls/index.m3u8`;

    const subtitles: SubtitleItem[] = [
      {
        key: 'vietnamese',
        label: 'Tiếng Việt',
        language: 'vi',
        url: `${this.publicBackendUrl}/media/videos/${videoId}/subtitles/${vietnameseSubtitleFilename}`,
      },
      {
        key: 'english',
        label: 'English',
        language: 'en',
        url: `${this.publicBackendUrl}/media/videos/${videoId}/subtitles/${englishSubtitleFilename}`,
      },
      {
        key: 'chinese',
        label: '中文',
        language: 'zh',
        url: `${this.publicBackendUrl}/media/videos/${videoId}/subtitles/${chineseSubtitleFilename}`,
      },
    ];

    this.updateJob(jobId, {
      status: 'completed',
      progress: 100,
      message: 'Hoàn tất. Video đã sẵn sàng.',
      hlsUrl,
      subtitleUrl: subtitles[0].url,
      subtitles,
      sourceLanguage: originalSubtitleResult.sourceLanguage,
      subtitleLanguage: subtitles[0].language,
      languageProbability: originalSubtitleResult.languageProbability,
      duration: originalSubtitleResult.duration,
      mode: 'multi',
    });
  }

  private async createFastCpuSubtitleContents(
    jobId: string,
    sourceLanguage: string,
    originalSubtitleResult: SubtitleServiceResult,
  ) {
    this.updateJob(jobId, {
      progress: 60,
      message: 'Đang dịch subtitle song song bằng chế độ CPU nhanh...',
    });

    const originalContent = originalSubtitleResult.subtitleContent;
    const tasks = await Promise.all([
      this.translateOrReuseSubtitle(originalContent, sourceLanguage, 'en'),
      this.translateOrReuseSubtitle(originalContent, sourceLanguage, 'vi'),
      this.translateOrReuseSubtitle(originalContent, sourceLanguage, 'zh-CN'),
    ]);

    this.updateJob(jobId, {
      progress: 90,
      message: 'Đang lưu subtitle...',
    });

    return {
      englishSubtitleContent: tasks[0],
      vietnameseSubtitleContent: tasks[1],
      chineseSubtitleContent: tasks[2],
    };
  }

  private async createQualitySubtitleContents(
    jobId: string,
    audioPath: string,
    sourceLanguage: string,
    originalSubtitleResult: SubtitleServiceResult,
  ) {
    this.updateJob(jobId, {
      progress: 60,
      message: 'Đang tạo subtitle English...',
    });

    const englishSubtitleContent = sourceLanguage.startsWith('en')
      ? originalSubtitleResult.subtitleContent
      : (
          await this.callPythonSubtitleFromAudioService(
            audioPath,
            'audio.mp3',
            'translate_en',
          )
        ).subtitleContent;

    this.updateJob(jobId, {
      progress: 75,
      message: 'Đang dịch subtitle Tiếng Việt và 中文...',
    });

    const [vietnameseSubtitleContent, chineseSubtitleContent] =
      await Promise.all([
        sourceLanguage.startsWith('vi')
          ? Promise.resolve(originalSubtitleResult.subtitleContent)
          : this.translateOrReuseSubtitle(englishSubtitleContent, 'en', 'vi'),
        sourceLanguage.startsWith('zh')
          ? Promise.resolve(originalSubtitleResult.subtitleContent)
          : this.translateOrReuseSubtitle(englishSubtitleContent, 'en', 'zh-CN'),
      ]);

    return {
      englishSubtitleContent,
      vietnameseSubtitleContent,
      chineseSubtitleContent,
    };
  }

  private async translateOrReuseSubtitle(
    vttContent: string,
    sourceLanguage: string,
    targetLanguage: string,
  ) {
    if (isSameLanguage(sourceLanguage, targetLanguage)) {
      return vttContent;
    }

    try {
      const result = await this.callPythonTranslateVttService(
        vttContent,
        sourceLanguage,
        targetLanguage,
      );

      return result.subtitleContent;
    } catch (error) {
      console.error(
        `Translate subtitle failed. source=${sourceLanguage}, target=${targetLanguage}`,
        getAxiosErrorMessage(error),
      );

      return vttContent;
    }
  }

  private updateJob(jobId: string, patch: Partial<VideoJob>) {
    return this.jobs.update(jobId, patch, this.retentionDays);
  }

  private validateProcessingFile(file: ProcessingFile) {
    if (!file || !file.path || !existsSync(file.path)) {
      throw new BadRequestException('Video file is required');
    }

    this.sanitizeVideoFilename(file.originalname);
    this.validateVideoMimeType(file.mimetype || 'video/mp4');
  }

  private validateUploadId(uploadId: string) {
    if (!uploadId || !SAFE_UPLOAD_ID_PATTERN.test(uploadId)) {
      throw new BadRequestException('Invalid uploadId');
    }

    return uploadId;
  }

  private parseChunkIndex(value: string | number) {
    const chunkIndex = Number(value);

    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
      throw new BadRequestException('Invalid chunkIndex');
    }

    return chunkIndex;
  }

  private parseTotalChunks(value: string | number) {
    const totalChunks = Number(value);

    if (!Number.isInteger(totalChunks) || totalChunks <= 0) {
      throw new BadRequestException('Invalid totalChunks');
    }

    return totalChunks;
  }

  private sanitizeVideoFilename(filename: string) {
    if (!filename) {
      throw new BadRequestException('filename is required');
    }

    const safeName = filename.split(/[\\/]/).pop() || '';
    const fileExt = extname(safeName).toLowerCase();

    if (!safeName || safeName === '.' || safeName === '..') {
      throw new BadRequestException('Invalid filename');
    }

    if (!VIDEO_EXTENSIONS.has(fileExt)) {
      throw new BadRequestException('Unsupported video extension');
    }

    return safeName;
  }

  private validateVideoMimeType(mimetype: string) {
    if (!mimetype.startsWith('video/')) {
      throw new BadRequestException('Unsupported video mimetype');
    }
  }

  private moveFile(sourcePath: string, targetPath: string) {
    try {
      renameSync(sourcePath, targetPath);
    } catch (error) {
      // Fallback nếu khác ổ đĩa, rename có thể lỗi EXDEV.
      copyFileSync(sourcePath, targetPath);
      unlinkSync(sourcePath);
    }
  }

  private async createHlsOptimized(inputPath: string, hlsFolder: string) {
    const fileSize = statSync(inputPath).size;

    if (fileSize > HLS_COPY_MAX_BYTES) {
      await this.createHlsByReencode(inputPath, hlsFolder);
      return;
    }

    try {
      await this.createHlsByCopy(inputPath, hlsFolder);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`HLS copy failed. Fallback to re-encode. ${message}`);

      this.recreateFolder(hlsFolder);
      await this.createHlsByReencode(inputPath, hlsFolder);
    }
  }

  private recreateFolder(folderPath: string) {
    this.removeInside(this.storageDir, folderPath);
    mkdirSync(folderPath, { recursive: true });
  }

  private async createHlsByCopy(inputPath: string, hlsFolder: string) {
    const outputM3u8 = this.safeJoin(hlsFolder, 'index.m3u8');
    const segmentPattern = this.safeJoin(hlsFolder, 'segment_%03d.ts');

    await this.runFfmpeg([
      '-y',
      '-fflags',
      '+genpts+discardcorrupt',
      '-err_detect',
      'ignore_err',
      '-i',
      inputPath,
      '-map',
      '0:v:0',
      '-map',
      '0:a?',
      '-sn',
      '-dn',

      '-c',
      'copy',

      '-f',
      'hls',
      '-hls_time',
      '6',
      '-hls_playlist_type',
      'vod',
      '-hls_segment_filename',
      segmentPattern,

      outputM3u8,
    ]);
  }

  private async createHlsByReencode(inputPath: string, hlsFolder: string) {
    const outputM3u8 = this.safeJoin(hlsFolder, 'index.m3u8');
    const segmentPattern = this.safeJoin(hlsFolder, 'segment_%03d.ts');

    await this.runFfmpeg([
      '-y',
      '-fflags',
      '+genpts+discardcorrupt',
      '-err_detect',
      'ignore_err',
      '-i',
      inputPath,
      '-map',
      '0:v:0',
      '-map',
      '0:a?',
      '-sn',
      '-dn',

      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',

      '-c:a',
      'aac',
      '-b:a',
      '128k',

      '-f',
      'hls',
      '-hls_time',
      '6',
      '-hls_playlist_type',
      'vod',
      '-hls_segment_filename',
      segmentPattern,

      outputM3u8,
    ]);
  }

  private async extractAudio(inputPath: string, audioPath: string) {
    await this.runFfmpeg([
      '-y',
      '-fflags',
      '+genpts+discardcorrupt',
      '-err_detect',
      'ignore_err',
      '-i',
      inputPath,

      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-acodec',
      'libmp3lame',
      '-b:a',
      '64k',

      audioPath,
    ]);
  }

  private runFfmpeg(args: string[]) {
    return new Promise<void>((resolvePromise, reject) => {
      const ffmpeg = spawn('ffmpeg', args, {
        windowsHide: true,
      });

      const stderrTail: string[] = [];

      ffmpeg.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        stderrTail.push(text);

        if (stderrTail.length > 20) {
          stderrTail.shift();
        }
      });

      ffmpeg.on('error', reject);

      ffmpeg.on('close', (code) => {
        if (code === 0) {
          resolvePromise();
          return;
        }

        reject(
          new Error(
            `ffmpeg exited with code ${code}. ${stderrTail.join('').trim()}`,
          ),
        );
      });
    });
  }

  private async callPythonSubtitleFromAudioService(
    audioPath: string,
    originalName: string,
    mode: string,
  ): Promise<SubtitleServiceResult> {
    const formData = new FormData();

    formData.append('audio', createReadStream(audioPath), {
      filename: originalName,
      contentType: 'audio/mpeg',
    });

    formData.append('mode', mode);

    let response;

    try {
      response = await axios.post(
        `${this.subtitleServiceUrl}/generate-subtitle-from-audio`,
        formData,
        {
          headers: formData.getHeaders(),
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
          timeout: 0,
        },
      );
    } catch (error) {
      throw new Error(`Subtitle service failed: ${getAxiosErrorMessage(error)}`);
    }

    return {
      subtitleContent: response.data.subtitleContent,
      sourceLanguage: response.data.sourceLanguage,
      subtitleLanguage: response.data.subtitleLanguage,
      languageProbability: response.data.languageProbability,
      duration: response.data.duration,
      mode: response.data.mode,
    };
  }

  private async callPythonTranslateVttService(
    vttContent: string,
    sourceLanguage: string,
    targetLanguage: string,
  ) {
    let response;

    try {
      response = await axios.post(
        `${this.subtitleServiceUrl}/translate-vtt`,
        {
          vttContent,
          sourceLanguage,
          targetLanguage,
        },
        {
          timeout: 0,
        },
      );
    } catch (error) {
      throw new Error(`Translate service failed: ${getAxiosErrorMessage(error)}`);
    }

    return {
      subtitleContent: response.data.subtitleContent,
      sourceLanguage: response.data.sourceLanguage,
      targetLanguage: response.data.targetLanguage,
    };
  }

  private async mergeChunks(
    uploadFolder: string,
    outputPath: string,
    totalChunks: number,
  ) {
    const outputStream = createWriteStream(outputPath);

    for (let i = 0; i < totalChunks; i++) {
      const chunkPath = this.safeJoin(uploadFolder, `chunk_${i}`);

      await new Promise<void>((resolvePromise, reject) => {
        const inputStream = createReadStream(chunkPath);

        inputStream.on('error', reject);
        inputStream.on('end', resolvePromise);

        inputStream.pipe(outputStream, {
          end: false,
        });
      });
    }

    await new Promise<void>((resolvePromise, reject) => {
      outputStream.on('finish', resolvePromise);
      outputStream.on('error', reject);
      outputStream.end();
    });
  }

  private cleanupExpiredData() {
    try {
      const now = Date.now();
      const cutoff = now - this.retentionDays * 24 * 60 * 60 * 1000;
      const activeVideoIds = new Set(
        this.jobs
          .values()
          .filter((job) => isActiveStatus(job.status) && job.videoId)
          .map((job) => job.videoId as string),
      );
      const knownJobs = this.jobs.values();
      const knownVideoIds = new Set(
        knownJobs.filter((job) => job.videoId).map((job) => job.videoId as string),
      );
      const expiredJobs = knownJobs.filter(
        (job) =>
          !isActiveStatus(job.status) && Date.parse(job.expiresAt) <= now,
      );

      mkdirSync(join(this.tempUploadDir, 'chunk-parts'), { recursive: true });
      mkdirSync(this.chunkDir, { recursive: true });
      mkdirSync(this.mergedDir, { recursive: true });

      this.removeOldChildren(join(this.tempUploadDir, 'chunk-parts'), cutoff);
      this.removeOldChildren(this.chunkDir, cutoff);
      this.removeOldChildren(this.mergedDir, cutoff);

      for (const job of expiredJobs) {
        if (job.videoId && !activeVideoIds.has(job.videoId)) {
          this.removeVideoFolder(job.videoId);
        }

        this.jobs.delete(job.jobId);
      }

      const videosDir = this.safeJoin(this.storageDir, 'videos');

      if (existsSync(videosDir)) {
        for (const entry of readdirSync(videosDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (activeVideoIds.has(entry.name)) continue;
          if (knownVideoIds.has(entry.name)) continue;

          const folderPath = this.safeJoin(videosDir, entry.name);
          const stats = statSync(folderPath);

          if (stats.mtimeMs <= cutoff) {
            this.removeInside(videosDir, folderPath);
          }
        }
      }
    } catch (error) {
      console.error('Cleanup expired data failed:', error);
    }
  }

  private removeOldChildren(folderPath: string, cutoff: number) {
    if (!existsSync(folderPath)) {
      return;
    }

    for (const entry of readdirSync(folderPath, { withFileTypes: true })) {
      const childPath = this.safeJoin(folderPath, entry.name);
      const stats = statSync(childPath);

      if (stats.mtimeMs <= cutoff) {
        this.removeInside(folderPath, childPath);
      }
    }
  }

  private removeVideoFolder(videoId: string) {
    const videosDir = this.safeJoin(this.storageDir, 'videos');
    const videoFolder = this.safeJoin(videosDir, videoId);

    if (existsSync(videoFolder)) {
      this.removeInside(videosDir, videoFolder);
    }
  }

  private removeInside(basePath: string, targetPath: string) {
    const resolvedBase = resolve(basePath);
    const resolvedTarget = resolve(targetPath);

    if (!isPathInside(resolvedBase, resolvedTarget)) {
      throw new Error(`Refusing to remove path outside base: ${resolvedTarget}`);
    }

    rmSync(resolvedTarget, {
      recursive: true,
      force: true,
    });
  }

  private safeJoin(basePath: string, ...parts: string[]) {
    const resolvedBase = resolve(basePath);
    const targetPath = resolve(resolvedBase, ...parts);

    if (!isPathInside(resolvedBase, targetPath)) {
      throw new BadRequestException('Invalid path');
    }

    return targetPath;
  }
}

function addDays(date: Date, days: number) {
  const result = new Date(date);

  result.setDate(result.getDate() + days);

  return result;
}

function ensureTrailingNewline(value: string) {
  return value.endsWith('\n') ? value : `${value}\n`;
}

function isActiveStatus(status: JobStatus) {
  return (
    status === 'pending' ||
    status === 'processing_hls' ||
    status === 'processing_audio' ||
    status === 'processing_subtitle'
  );
}

function isSameLanguage(sourceLanguage: string, targetLanguage: string) {
  const source = sourceLanguage.toLowerCase();
  const target = targetLanguage.toLowerCase();

  if (target === 'zh-cn') {
    return source.startsWith('zh');
  }

  return source.startsWith(target);
}

function getAxiosErrorMessage(error: unknown) {
  if (axios.isAxiosError(error)) {
    const responseData = error.response?.data;

    if (typeof responseData === 'string') {
      return responseData;
    }

    if (responseData) {
      return JSON.stringify(responseData);
    }

    return error.message;
  }

  return error instanceof Error ? error.message : String(error);
}

function isPathInside(basePath: string, targetPath: string) {
  const normalizedBase = resolve(basePath);
  const normalizedTarget = resolve(targetPath);

  return (
    normalizedTarget === normalizedBase ||
    normalizedTarget.startsWith(`${normalizedBase}\\`) ||
    normalizedTarget.startsWith(`${normalizedBase}/`)
  );
}
