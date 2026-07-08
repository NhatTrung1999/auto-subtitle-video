import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import axios from 'axios';
import FormData from 'form-data';
import { randomUUID } from 'crypto';
import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  writeFileSync,
  existsSync,
  renameSync,
  rmSync,
  copyFileSync,
  unlinkSync,
  statSync,
} from 'fs';
import { extname, join } from 'path';
import { spawn } from 'child_process';

const HLS_COPY_MAX_BYTES = 1024 * 1024 * 1024;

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

@Injectable()
export class VideosService {
  private readonly storageDir = join(process.cwd(), '..', 'storage');

  private readonly chunkDir = join(
    process.cwd(),
    '..',
    'temp-uploads',
    'chunks',
  );

  private readonly mergedDir = join(
    process.cwd(),
    '..',
    'temp-uploads',
    'merged',
  );

  private readonly pythonSubtitleFromAudioUrl =
    'http://localhost:8000/generate-subtitle-from-audio';

  private readonly pythonTranslateVttUrl =
    'http://localhost:8000/translate-vtt';

  private readonly jobs = new Map<string, VideoJob>();

  saveChunk(params: {
    chunk: Express.Multer.File;
    uploadId: string;
    chunkIndex: string | number;
    totalChunks: string | number;
  }) {
    const { chunk, uploadId } = params;

    const chunkIndex = Number(params.chunkIndex);
    const totalChunks = Number(params.totalChunks);

    if (!chunk) {
      throw new BadRequestException('Chunk file is required');
    }

    if (!uploadId) {
      throw new BadRequestException('uploadId is required');
    }

    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
      throw new BadRequestException('Invalid chunkIndex');
    }

    if (!Number.isInteger(totalChunks) || totalChunks <= 0) {
      throw new BadRequestException('Invalid totalChunks');
    }

    const uploadFolder = join(this.chunkDir, uploadId);

    mkdirSync(uploadFolder, { recursive: true });

    const targetPath = join(uploadFolder, `chunk_${chunkIndex}`);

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
    const { uploadId, filename } = params;
    const totalChunks = Number(params.totalChunks);

    if (!uploadId) {
      throw new BadRequestException('uploadId is required');
    }

    if (!filename) {
      throw new BadRequestException('filename is required');
    }

    if (!Number.isInteger(totalChunks) || totalChunks <= 0) {
      throw new BadRequestException('Invalid totalChunks');
    }

    const uploadFolder = join(this.chunkDir, uploadId);

    if (!existsSync(uploadFolder)) {
      throw new BadRequestException('Upload folder not found');
    }

    for (let i = 0; i < totalChunks; i++) {
      const chunkPath = join(uploadFolder, `chunk_${i}`);

      if (!existsSync(chunkPath)) {
        throw new BadRequestException(`Missing chunk ${i}`);
      }
    }

    const mergedFolder = join(this.mergedDir, uploadId);

    mkdirSync(mergedFolder, { recursive: true });

    const fileExt = extname(filename) || '.mp4';
    const mergedPath = join(mergedFolder, `original${fileExt}`);

    await this.mergeChunks(uploadFolder, mergedPath, totalChunks);

    rmSync(uploadFolder, {
      recursive: true,
      force: true,
    });

    const fileForJob = {
      path: mergedPath,
      originalname: filename,
      mimetype: params.mimetype || 'video/mp4',
      tempFolder: mergedFolder,
    } as ProcessingFile;

    const job = this.createGenerateSubtitleJob(fileForJob, 'multi');

    return {
      // message: 'Upload completed and job created',
      uploadId,
      filename,
      ...job,
    };
  }

  createGenerateSubtitleJob(file: ProcessingFile, mode = 'multi') {
    if (!file) {
      throw new BadRequestException('Video file is required');
    }

    const jobId = randomUUID();

    const job: VideoJob = {
      jobId,
      status: 'pending',
      progress: 0,
      message: 'Đã nhận video. Đang chờ xử lý...',
      mode,
    };

    this.jobs.set(jobId, job);

    this.processVideoJob(jobId, file).catch((error) => {
      console.error(error);

      const currentJob = this.jobs.get(jobId);

      if (currentJob) {
        currentJob.status = 'failed';
        currentJob.progress = 100;
        currentJob.message = 'Xử lý video thất bại.';
        currentJob.error =
          error instanceof Error ? error.message : 'Unknown error';
      }
    });

    return {
      message: 'Job created successfully',
      jobId,
      statusUrl: `http://localhost:3000/videos/jobs/${jobId}`,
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

    const videoFolder = join(this.storageDir, 'videos', videoId);
    const hlsFolder = join(videoFolder, 'hls');
    const subtitleFolder = join(videoFolder, 'subtitles');

    mkdirSync(videoFolder, { recursive: true });
    mkdirSync(hlsFolder, { recursive: true });
    mkdirSync(subtitleFolder, { recursive: true });

    const fileExt = extname(file.originalname) || '.mp4';
    const originalVideoPath = join(videoFolder, `original${fileExt}`);
    const audioPath = join(videoFolder, 'audio.mp3');

    // Quan trọng cho video lớn:
    // Move file thay vì copy file để tránh nhân đôi file 19GB.
    this.moveFile(file.path, originalVideoPath);

    if (file.tempFolder && existsSync(file.tempFolder)) {
      rmSync(file.tempFolder, {
        recursive: true,
        force: true,
      });
    }

    job.videoId = videoId;
    job.status = 'processing_hls';
    job.progress = 20;
    job.message = 'Đang tạo HLS .m3u8 và .ts...';

    await this.createHlsOptimized(originalVideoPath, hlsFolder);

    job.status = 'processing_audio';
    job.progress = 35;
    job.message = 'Đang tách audio từ video...';

    await this.extractAudio(originalVideoPath, audioPath);

    job.status = 'processing_subtitle';
    job.progress = 45;
    job.message = 'Đang nhận diện subtitle gốc từ audio...';

    const originalSubtitleResult =
      await this.callPythonSubtitleFromAudioService(
        audioPath,
        'audio.mp3',
        'transcribe',
      );

    const sourceLanguage = originalSubtitleResult.subtitleLanguage || 'auto';

    job.progress = 60;
    job.message = 'Đang tạo subtitle English...';

    let englishSubtitleContent = '';

    if (sourceLanguage.startsWith('en')) {
      englishSubtitleContent = originalSubtitleResult.subtitleContent;
    } else {
      const englishSubtitleResult =
        await this.callPythonSubtitleFromAudioService(
          audioPath,
          'audio.mp3',
          'translate_en',
        );

      englishSubtitleContent = englishSubtitleResult.subtitleContent;
    }

    job.progress = 75;
    job.message = 'Đang tạo subtitle Tiếng Việt...';

    let vietnameseSubtitleContent = '';

    if (sourceLanguage.startsWith('vi')) {
      vietnameseSubtitleContent = originalSubtitleResult.subtitleContent;
    } else {
      const vietnameseSubtitleResult = await this.callPythonTranslateVttService(
        englishSubtitleContent,
        'en',
        'vi',
      );

      vietnameseSubtitleContent = vietnameseSubtitleResult.subtitleContent;
    }

    job.progress = 90;
    job.message = 'Đang tạo subtitle 中文...';

    let chineseSubtitleContent = '';

    if (sourceLanguage.startsWith('zh')) {
      chineseSubtitleContent = originalSubtitleResult.subtitleContent;
    } else {
      const chineseSubtitleResult = await this.callPythonTranslateVttService(
        englishSubtitleContent,
        'en',
        'zh-CN',
      );

      chineseSubtitleContent = chineseSubtitleResult.subtitleContent;
    }

    const vietnameseSubtitleFilename = 'vietnamese.vtt';
    const englishSubtitleFilename = 'english.vtt';
    const chineseSubtitleFilename = 'chinese.vtt';

    writeFileSync(
      join(subtitleFolder, vietnameseSubtitleFilename),
      vietnameseSubtitleContent,
      'utf8',
    );

    writeFileSync(
      join(subtitleFolder, englishSubtitleFilename),
      englishSubtitleContent,
      'utf8',
    );

    writeFileSync(
      join(subtitleFolder, chineseSubtitleFilename),
      chineseSubtitleContent,
      'utf8',
    );

    const hlsUrl = `http://localhost:3000/media/videos/${videoId}/hls/index.m3u8`;

    const subtitles: SubtitleItem[] = [
      {
        key: 'vietnamese',
        label: 'Tiếng Việt',
        language: 'vi',
        url: `http://localhost:3000/media/videos/${videoId}/subtitles/${vietnameseSubtitleFilename}`,
      },
      {
        key: 'english',
        label: 'English',
        language: 'en',
        url: `http://localhost:3000/media/videos/${videoId}/subtitles/${englishSubtitleFilename}`,
      },
      {
        key: 'chinese',
        label: '中文',
        language: 'zh',
        url: `http://localhost:3000/media/videos/${videoId}/subtitles/${chineseSubtitleFilename}`,
      },
    ];

    job.status = 'completed';
    job.progress = 100;
    job.message = 'Hoàn tất. Video đã sẵn sàng.';
    job.hlsUrl = hlsUrl;
    job.subtitleUrl = subtitles[0].url;
    job.subtitles = subtitles;
    job.sourceLanguage = originalSubtitleResult.sourceLanguage;
    job.subtitleLanguage = subtitles[0].language;
    job.languageProbability = originalSubtitleResult.languageProbability;
    job.duration = originalSubtitleResult.duration;
    job.mode = 'multi';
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
    rmSync(folderPath, {
      recursive: true,
      force: true,
    });

    mkdirSync(folderPath, { recursive: true });
  }

  private async createHlsByCopy(inputPath: string, hlsFolder: string) {
    const outputM3u8 = join(hlsFolder, 'index.m3u8');
    const segmentPattern = join(hlsFolder, 'segment_%03d.ts');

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
    const outputM3u8 = join(hlsFolder, 'index.m3u8');
    const segmentPattern = join(hlsFolder, 'segment_%03d.ts');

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
    return new Promise<void>((resolve, reject) => {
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
          resolve();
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
  ) {
    const formData = new FormData();

    formData.append('audio', createReadStream(audioPath), {
      filename: originalName,
      contentType: 'audio/mpeg',
    });

    formData.append('mode', mode);

    const response = await axios.post(
      this.pythonSubtitleFromAudioUrl,
      formData,
      {
        headers: formData.getHeaders(),
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        timeout: 0,
      },
    );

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
    const response = await axios.post(
      this.pythonTranslateVttUrl,
      {
        vttContent,
        sourceLanguage,
        targetLanguage,
      },
      {
        timeout: 0,
      },
    );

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
      const chunkPath = join(uploadFolder, `chunk_${i}`);

      await new Promise<void>((resolve, reject) => {
        const inputStream = createReadStream(chunkPath);

        inputStream.on('error', reject);
        inputStream.on('end', resolve);

        inputStream.pipe(outputStream, {
          end: false,
        });
      });
    }

    await new Promise<void>((resolve, reject) => {
      outputStream.on('finish', resolve);
      outputStream.on('error', reject);
      outputStream.end();
    });
  }
}
