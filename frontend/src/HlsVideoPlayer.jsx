import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';

export default function HlsVideoPlayer({
  hlsUrl,
  subtitleUrl,
  language = 'auto',
}) {
  const videoRef = useRef(null);
  const [subtitleText, setSubtitleText] = useState('');

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !hlsUrl) return;

    if (Hls.isSupported()) {
      const hls = new Hls();
      hls.loadSource(hlsUrl);
      hls.attachMedia(video);

      return () => {
        hls.destroy();
      };
    }

    // Safari hỗ trợ HLS native
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = hlsUrl;
    }
  }, [hlsUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !subtitleUrl) return;

    const timer = setTimeout(() => {
      const track = video.textTracks?.[0];
      if (!track) return;

      // Ẩn subtitle mặc định của browser
      track.mode = 'hidden';

      const handleCueChange = () => {
        const cue = track.activeCues?.[0];
        setSubtitleText(cue ? cue.text : '');
      };

      track.addEventListener('cuechange', handleCueChange);

      return () => {
        track.removeEventListener('cuechange', handleCueChange);
      };
    }, 500);

    return () => clearTimeout(timer);
  }, [subtitleUrl]);

  return (
    <div className="video-wrapper">
      <video ref={videoRef} controls width="700" crossOrigin="anonymous">
        {subtitleUrl && (
          <track
            src={subtitleUrl}
            kind="subtitles"
            srcLang={language}
            label="Auto Subtitle"
            default
          />
        )}
      </video>

      {subtitleText && <div className="custom-subtitle">{subtitleText}</div>}
    </div>
  );
}
