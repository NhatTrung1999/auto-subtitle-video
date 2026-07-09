import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { apiUrl } from './api';
import './App.css';

const CHUNK_SIZE = 100 * 1024 * 1024;

function getLanguageLabel(language) {
  const labels = {
    vi: 'Tiếng Việt',
    en: 'English',
    zh: '中文',
    'zh-CN': '中文',
    ja: '日本語',
    ko: '한국어',
  };

  return labels[language] || `Subtitle (${language || 'auto'})`;
}

function parseTimeToSeconds(time) {
  const cleanTime = time.trim().replace(',', '.');
  const parts = cleanTime.split(':');

  if (parts.length === 3) {
    const hours = Number(parts[0]);
    const minutes = Number(parts[1]);
    const seconds = Number(parts[2]);

    return hours * 3600 + minutes * 60 + seconds;
  }

  if (parts.length === 2) {
    const minutes = Number(parts[0]);
    const seconds = Number(parts[1]);

    return minutes * 60 + seconds;
  }

  return Number(cleanTime);
}

function parseVtt(vttText) {
  const text = vttText.replace(/\r/g, '').replace(/^\uFEFF/, '');

  const blocks = text
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean);

  const cues = [];

  for (const block of blocks) {
    if (block.startsWith('WEBVTT')) continue;

    const lines = block
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    const timeLineIndex = lines.findIndex((line) => line.includes('-->'));

    if (timeLineIndex === -1) continue;

    const timeLine = lines[timeLineIndex];
    const textLines = lines.slice(timeLineIndex + 1);

    const [startRaw, endRaw] = timeLine.split('-->');

    const start = parseTimeToSeconds(startRaw);
    const end = parseTimeToSeconds(endRaw.trim().split(/\s+/)[0]);

    cues.push({
      start,
      end,
      text: textLines.join('\n'),
    });
  }

  return cues;
}

function createUploadId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }

  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function readErrorResponse(response) {
  const text = await response.text();

  try {
    const json = JSON.parse(text);
    return json.message || text;
  } catch {
    return text;
  }
}

async function uploadVideoByChunks(file, onProgress) {
  const uploadId = createUploadId();
  const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    const start = chunkIndex * CHUNK_SIZE;
    const end = Math.min(start + CHUNK_SIZE, file.size);
    const chunk = file.slice(start, end);

    const formData = new FormData();

    formData.append('uploadId', uploadId);
    formData.append('chunkIndex', String(chunkIndex));
    formData.append('totalChunks', String(totalChunks));
    formData.append('filename', file.name);
    formData.append('chunk', chunk, file.name);

    const response = await fetch(apiUrl('/videos/chunk-upload'), {
      method: 'POST',
      body: formData,
    });

    if (!response.ok) {
      const message = await readErrorResponse(response);
      throw new Error(`Upload chunk ${chunkIndex} failed: ${message}`);
    }

    const percent = Math.round(((chunkIndex + 1) / totalChunks) * 100);

    onProgress({
      percent,
      chunkIndex: chunkIndex + 1,
      totalChunks,
    });
  }

  const completeResponse = await fetch(apiUrl('/videos/complete-upload'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      uploadId,
      filename: file.name,
      totalChunks,
      mimetype: file.type || 'video/mp4',
    }),
  });

  if (!completeResponse.ok) {
    const message = await readErrorResponse(completeResponse);
    throw new Error(`Complete upload failed: ${message}`);
  }

  return completeResponse.json();
}

function waitForJobCompleted(jobId, onUpdate) {
  return new Promise((resolve, reject) => {
    const intervalId = setInterval(async () => {
      try {
        const response = await fetch(apiUrl(`/videos/jobs/${jobId}`));

        if (!response.ok) {
          const message = await readErrorResponse(response);
          throw new Error(`Load job status failed: ${message}`);
        }

        const job = await response.json();

        onUpdate(job);

        if (job.status === 'completed') {
          clearInterval(intervalId);
          resolve(job);
        }

        if (job.status === 'failed') {
          clearInterval(intervalId);
          reject(new Error(job.error || job.message || 'Video processing failed'));
        }
      } catch (error) {
        clearInterval(intervalId);
        reject(error);
      }
    }, 2000);
  });
}

function App() {
  const videoRef = useRef(null);

  const [hlsUrl, setHlsUrl] = useState('');
  const [subtitleUrl, setSubtitleUrl] = useState('');
  const [subtitles, setSubtitles] = useState([]);
  const [subtitleCues, setSubtitleCues] = useState([]);
  const [subtitleText, setSubtitleText] = useState('');

  const [language, setLanguage] = useState('');
  const [languageProbability, setLanguageProbability] = useState(null);

  const [loading, setLoading] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [uploadProgress, setUploadProgress] = useState(0);
  const [errorMessage, setErrorMessage] = useState('');

  const handleUploadVideo = async (event) => {
    const file = event.target.files?.[0];

    if (!file) return;

    setHlsUrl('');
    setSubtitleUrl('');
    setSubtitles([]);
    setSubtitleCues([]);
    setSubtitleText('');
    setLanguage('');
    setLanguageProbability(null);

    setLoading(true);
    setUploadProgress(0);
    setStatusText('Đang chuẩn bị upload video...');
    setErrorMessage('');

    try {
      const createdJob = await uploadVideoByChunks(
        file,
        ({ percent, chunkIndex, totalChunks }) => {
          setUploadProgress(percent);
          setStatusText(
            `Đang upload video... ${percent}% (${chunkIndex}/${totalChunks})`,
          );
        },
      );

      setStatusText('Upload xong. Đang xử lý video...');

      const completedJob = await waitForJobCompleted(
        createdJob.jobId,
        (job) => {
          setStatusText(job.message || 'Đang xử lý...');
          setUploadProgress(job.progress || 0);
        },
      );

      const subtitleList = completedJob.subtitles || [];
      const defaultSubtitle = subtitleList[0];

      setHlsUrl(completedJob.hlsUrl);
      setSubtitles(subtitleList);
      setSubtitleUrl(defaultSubtitle?.url || completedJob.subtitleUrl || '');
      setLanguage(
        defaultSubtitle?.language ||
          completedJob.subtitleLanguage ||
          completedJob.sourceLanguage ||
          'auto',
      );
      setLanguageProbability(completedJob.languageProbability ?? null);

      setStatusText('Hoàn tất. Video đã sẵn sàng.');
    } catch (error) {
      console.error(error);
      setErrorMessage(`Upload/video processing failed: ${error.message || error}`);
      setStatusText('Thất bại.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const video = videoRef.current;

    if (!video || !hlsUrl) return;

    let hls;

    if (Hls.isSupported()) {
      hls = new Hls({
        enableWorker: true,
      });

      hls.loadSource(hlsUrl);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        console.log('HLS manifest parsed');
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = hlsUrl;
    }

    return () => {
      if (hls) {
        hls.destroy();
      }
    };
  }, [hlsUrl]);

  useEffect(() => {
    if (!subtitleUrl) return;

    async function loadSubtitle() {
      try {
        const response = await fetch(subtitleUrl);

        if (!response.ok) {
          throw new Error(`Load subtitle failed: ${response.status}`);
        }

        const vttText = await response.text();
        const cues = parseVtt(vttText);

        setSubtitleCues(cues);
      } catch (error) {
        console.error('Load subtitle failed:', error);
      }
    }

    loadSubtitle();
  }, [subtitleUrl]);

  useEffect(() => {
    const video = videoRef.current;

    if (!video || subtitleCues.length === 0) return;

    const intervalId = setInterval(() => {
      const currentTime = video.currentTime || 0;

      const activeCue = subtitleCues.find(
        (cue) => currentTime >= cue.start && currentTime < cue.end,
      );

      setSubtitleText(activeCue ? activeCue.text : '');
    }, 100);

    return () => {
      clearInterval(intervalId);
    };
  }, [subtitleCues, hlsUrl]);

  const handleChangeSubtitle = (event) => {
    const selectedUrl = event.target.value;

    const selectedSubtitle = subtitles.find(
      (subtitle) => subtitle.url === selectedUrl,
    );

    setSubtitleUrl(selectedUrl);
    setSubtitleText('');
    setSubtitleCues([]);
    setLanguage(selectedSubtitle?.language || 'auto');
  };

  return (
    <div className="container">
      <h1>HLS Auto Subtitle Video</h1>

      <input
        type="file"
        accept="video/*"
        onChange={handleUploadVideo}
        disabled={loading}
      />

      {statusText && (
        <div className={`status-box ${errorMessage ? 'error' : ''}`}>
          <p>{statusText}</p>

          {loading && (
            <div className="progress-bar">
              <div
                className="progress-fill"
                style={{ width: `${uploadProgress}%` }}
              />
            </div>
          )}

          {loading && <p className="progress-text">{uploadProgress}%</p>}

          {errorMessage && <p className="error-text">{errorMessage}</p>}
        </div>
      )}

      {language && (
        <p>
          Ngôn ngữ subtitle: <b>{getLanguageLabel(language)}</b>
          {languageProbability !== null && (
            <>
              {' '}
              - Độ chắc chắn: <b>{Math.round(languageProbability * 100)}%</b>
            </>
          )}
        </p>
      )}

      {subtitles.length > 0 && (
        <div className="field">
          <label>Chọn subtitle: </label>

          <select value={subtitleUrl} onChange={handleChangeSubtitle}>
            {subtitles.map((subtitle) => (
              <option key={subtitle.key} value={subtitle.url}>
                {subtitle.label} - {getLanguageLabel(subtitle.language)}
              </option>
            ))}
          </select>
        </div>
      )}

      {hlsUrl && (
        <div className="video-wrapper">
          <video ref={videoRef} controls />

          {subtitleText && (
            <div className="custom-subtitle">{subtitleText}</div>
          )}
        </div>
      )}

      {hlsUrl && (
        <p>
          HLS URL:{' '}
          <a href={hlsUrl} target="_blank" rel="noreferrer">
            {hlsUrl}
          </a>
        </p>
      )}

      {subtitleUrl && (
        <p>
          Subtitle URL:{' '}
          <a href={subtitleUrl} target="_blank" rel="noreferrer">
            {subtitleUrl}
          </a>
        </p>
      )}
    </div>
  );
}

export default App;
