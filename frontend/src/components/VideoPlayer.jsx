import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Plyr from 'plyr';
import Hls from 'hls.js';
import { readPreference, writePreference } from '../utils/playerPreferences';
import { createParallelHlsLoader } from '../utils/parallelHlsLoader';
import 'plyr/dist/plyr.css';

const TEXT_COLORS = [
  { label: 'White',  value: '#ffffff' },
  { label: 'Yellow', value: '#facc15' },
  { label: 'Cyan',   value: '#22d3ee' },
  { label: 'Green',  value: '#4ade80' },
];

const DEFAULT_CC = { enabled: false, activeLang: '', size: 100, bgOpacity: 25, color: '#ffffff', bold: false };

function loadCC(fullscreen = false) {
  const saved = readPreference('captions', {});
  const size = fullscreen ? saved.fullscreenSize : saved.normalSize;
  return {
    ...DEFAULT_CC,
    enabled: saved.enabled === true,
    activeLang: typeof saved.activeLang === 'string' ? saved.activeLang : '',
    size: Number.isFinite(size) && size >= 50 && size <= 200 ? size : (fullscreen ? 150 : 100),
    bgOpacity: Number.isFinite(saved.bgOpacity) && saved.bgOpacity >= 0 && saved.bgOpacity <= 100 ? saved.bgOpacity : 25,
    color: TEXT_COLORS.some(color => color.value === saved.color) ? saved.color : DEFAULT_CC.color,
    bold: saved.bold === true,
  };
}

export function getTimedCueText(cues, time, delay) {
  return Array.from(cues || []).filter(cue => cue.startTime <= time - delay && cue.endTime > time - delay)
    .map(cue => parseCueText(cue.text)).join('\n');
}

const MB = 1024 * 1024;

export function getAdaptiveBufferConfig(navigatorLike = globalThis.navigator) {
  const connection = navigatorLike?.connection
    || navigatorLike?.mozConnection
    || navigatorLike?.webkitConnection;
  const effectiveType = connection?.effectiveType || '';
  const connectionType = connection?.type || '';
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigatorLike?.userAgent || '');
  const lowMemory = Number(navigatorLike?.deviceMemory) > 0 && Number(navigatorLike.deviceMemory) <= 2;
  const constrained = connection?.saveData
    || ['slow-2g', '2g', '3g'].includes(effectiveType)
    || connectionType === 'cellular'
    || (isMobile && connectionType !== 'wifi')
    || lowMemory;

  if (constrained) {
    return {
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      maxBufferSize: 30 * MB,
      backBufferLength: 30,
      abrEwmaDefaultEstimate: 750_000,
    };
  }

  const fast = connectionType === 'wifi'
    || (effectiveType === '4g' && Number(connection?.downlink) >= 5);
  if (fast) {
    return {
      maxBufferLength: 90,
      maxMaxBufferLength: 180,
      maxBufferSize: 100 * MB,
      backBufferLength: 90,
      abrEwmaDefaultEstimate: 3_000_000,
    };
  }

  return {
    maxBufferLength: 60,
    maxMaxBufferLength: 120,
    maxBufferSize: 60 * MB,
    backBufferLength: 60,
    abrEwmaDefaultEstimate: 1_500_000,
  };
}

export function getHlsQualityLevels(levels = []) {
  const sorted = levels
    .map((level, index) => ({ index, height: Number(level.height), bitrate: Number(level.bitrate) || 0 }))
    .filter(level => level.height > 0)
    .sort((left, right) => right.height - left.height || right.bitrate - left.bitrate);
  const unique = sorted.filter((level, index) => sorted.findIndex(item => item.height === level.height) === index);
  const preferred = unique.find(level => level.height <= 1080) || unique.at(-1) || null;
  return { levels: unique, preferred };
}

function parseCueText(text) {
  return (text || '')
    .replace(/<\d{2}:\d{2}:\d{2}\.\d{3}>/g, '')
    .replace(/<c[.\w]*>(.*?)<\/c>/gs, '$1')
    .replace(/<v[^>]*>/g, '').replace(/<\/v>/g, '')
    .replace(/<ruby>/g, '').replace(/<\/ruby>/g, '')
    .replace(/<rt>.*?<\/rt>/gs, '');
}

export default function VideoPlayer({ options, tracks = [], onReady, onError, onRetry, token, loadingMessage }) {
  const videoRef    = useRef(null);
  const playerRef   = useRef(null);
  const hlsRef      = useRef(null);
  const fullscreenRef = useRef(false);
  const onReadyRef  = useRef(onReady);
  const onErrorRef  = useRef(onError);
  const onRetryRef  = useRef(onRetry);
  onReadyRef.current = onReady;
  onErrorRef.current = onError;
  onRetryRef.current = onRetry;

  const [isLoading,     setIsLoading]     = useState(true);
  const [playerError,   setPlayerError]   = useState(null);
  const [ccOpen,        setCcOpen]        = useState(false);
  const [cc,            setCC]            = useState(loadCC);
  const [subtitleDelay, setSubtitleDelay] = useState(0);
  const [cueText,       setCueText]       = useState('');
  const [plyrContainer, setPlyrContainer] = useState(null); // .plyr element — portal target for subtitle overlay
  const [ccMountEl,     setCcMountEl]     = useState(null); // mount point inside Plyr controls bar
  const [seekIndicator, setSeekIndicator] = useState(null); // 'back' | 'forward' | null

  const doubleTapRef   = useRef(null); // timeout handle for double-tap detection
  const lastTapRef     = useRef(null); // { x, time } of previous tap
  const seekTimerRef   = useRef(null); // timeout to clear seek indicator

  const updateCC = (patch) => {
    const saved = { ...readPreference('captions', {}), ...patch };
    if (patch.size != null) saved[fullscreenRef.current ? 'fullscreenSize' : 'normalSize'] = patch.size;
    writePreference('captions', saved);
    setCC(prev => ({ ...prev, ...patch }));
  };
  const selectCC = (patch) => {
    updateCC(patch);
    setCcOpen(false);
  };

  // Extract primitive values from options so effects only re-run when the actual
  // URL or mode changes — not when WatchPage creates a new sources array reference
  const src      = options.sources?.[0]?.src ?? '';
  const isM3u8   = options.sources?.[0]?.type === 'application/x-mpegURL';
  const isViewer = options.isViewer === true;

  // Re-evaluate against the media clock so offsets also work while seeking.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const refresh = () => {
      const nativeTracks = Array.from(video.textTracks);
      nativeTracks.forEach(track => { track.mode = 'hidden'; });
      const track = nativeTracks.find(track => track.label === cc.activeLang);
      setCueText(cc.enabled ? getTimedCueText(track?.cues, video.currentTime, subtitleDelay) : '');
    };
    refresh();
    const timer = setInterval(refresh, 100);
    video.addEventListener('seeked', refresh);
    video.addEventListener('loadeddata', refresh);
    return () => {
      clearInterval(timer);
      video.removeEventListener('seeked', refresh);
      video.removeEventListener('loadeddata', refresh);
    };
  }, [cc.enabled, cc.activeLang, src, subtitleDelay]);

  useEffect(() => { setSubtitleDelay(0); }, [src, cc.activeLang]);

  // Main player setup
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const defaultControls = ['play-large', 'play', 'progress', 'current-time', 'mute', 'volume', 'settings', 'pip', 'airplay', 'fullscreen'];
    const viewerControls  = ['mute', 'volume', 'settings', 'fullscreen'];
    const controls = isViewer ? viewerControls : defaultControls;

    if (playerRef.current) { playerRef.current.destroy(); playerRef.current = null; }
    if (hlsRef.current)    { hlsRef.current.destroy();    hlsRef.current    = null; }

    setIsLoading(true);
    setPlayerError(null);
    fullscreenRef.current = false;
    setCC(loadCC());
    setCueText('');
    setPlyrContainer(null);
    setCcMountEl(null);

    if (!src) { setIsLoading(false); return; }

    const plyrOpts = {
      controls,
      autoplay: options.autoplay || false,
      captions: { active: false },
      storage: { enabled: true, key: isViewer ? 'umami-plyr-viewer' : 'umami-plyr' },
      settings: isViewer ? ['quality'] : ['quality', 'speed', 'loop'],
      clickToPlay: !isViewer,
      keyboard: { focused: false, global: false },
    };

    // After Plyr is created: store container + insert CC mount point in controls bar
    const initPlayer = (player) => {
      playerRef.current = player;
      // Plyr emits these for both native and fallback fullscreen modes.
      player.on('enterfullscreen', () => { fullscreenRef.current = true; setCC(prev => ({ ...prev, size: loadCC(true).size })); });
      player.on('exitfullscreen', () => { fullscreenRef.current = false; setCC(prev => ({ ...prev, size: loadCC().size })); });
      setPlyrContainer(player.elements.container);

      // Insert a mount div just before the fullscreen button in Plyr's controls
      const controlsBar = player.elements.controls;
      if (controlsBar) {
        const mount = document.createElement('div');
        mount.style.cssText = 'position:relative;display:flex;align-items:center;';
        const fsBtn = controlsBar.querySelector('[data-plyr="fullscreen"]');
        if (fsBtn) controlsBar.insertBefore(mount, fsBtn);
        else controlsBar.appendChild(mount);
        setCcMountEl(mount);
      }
    };

    let cleanedUp = false;
    let sourceFailed = false;
    let startupTimer = null;
    let stallTimer = null;
    let connection = null;
    let handleConnectionChange = null;
    let parallelLoader = null;

    const reportStreamFailure = (message, detail) => {
      if (cleanedUp || sourceFailed) return;
      sourceFailed = true;
      clearTimeout(startupTimer);
      clearTimeout(stallTimer);
      setIsLoading(false);
      const handled = onErrorRef.current?.(detail || new Error(message)) === true;
      if (!handled) setPlayerError(message);
    };

    const clearStallTimer = () => {
      clearTimeout(stallTimer);
      stallTimer = null;
    };

    const armStallTimer = () => {
      if (video.paused || sourceFailed) return;
      // Repeated `waiting` events must not restart the clock forever. That left
      // some streams buffering indefinitely without ever reaching recovery.
      if (stallTimer) return;
      const stalledAt = video.currentTime;
      stallTimer = setTimeout(() => {
        stallTimer = null;
        // Some browsers omit `playing` after a short recovery. Current-time
        // progress is authoritative and avoids switching a stream that resumed.
        if (video.paused || video.currentTime > stalledAt + 0.5) return;
        reportStreamFailure('Stream stalled. Switching source...', { fatal: true, type: 'stall' });
      }, 15_000);
    };

    const handlePlaybackResumed = () => {
      clearStallTimer();
      // HLS may recover after its own retry finishes. Never leave a stale error
      // over video that is visibly advancing again.
      if (sourceFailed) {
        sourceFailed = false;
        setPlayerError(null);
        setIsLoading(false);
      }
    };

    video.addEventListener('waiting', armStallTimer);
    video.addEventListener('stalled', armStallTimer);
    video.addEventListener('playing', handlePlaybackResumed);
    video.addEventListener('canplay', handlePlaybackResumed);

    if (isM3u8 && Hls.isSupported()) {
      const adaptiveBuffer = getAdaptiveBufferConfig();
      parallelLoader = createParallelHlsLoader(Hls.DefaultConfig.loader, frag =>
        hlsRef.current?.levels[frag.level]?.details
      );
      // A watch-party guest on a different edge may need a fresh Reya resolution.
      const usesReya = src.includes('embed=https%3A%2F%2Fvidnst.reyamika.eu.cc%2F');
      const hls = new Hls({
        enableWorker: true,
        autoStartLoad: true,
        fLoader: parallelLoader.Loader,
        ...adaptiveBuffer,
        startLevel: -1,
        fragLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 10_000,
            maxLoadTimeMs: 60_000,
            timeoutRetry: { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
            errorRetry:   { maxNumRetry: 4, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
          },
        },
        manifestLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: usesReya ? 47_000 : 10_000,
            maxLoadTimeMs: usesReya ? 50_000 : 20_000,
            timeoutRetry: { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 4000 },
            errorRetry:   { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 4000 },
          },
        },
      });
      hlsRef.current = hls;
      let slowFragmentCount = 0;
      let buffersWholeVideo = false;

      hls.on(Hls.Events.LEVEL_LOADED, (_event, { details }) => {
        if (cleanedUp || buffersWholeVideo || details.live
          || !Number.isFinite(details.totalduration) || details.totalduration <= 0) return;
        // Keep downloading recorded video through the end instead of stopping
        // after 30–180 seconds. Use a finite target so HLS.js can reduce it if
        // the browser rejects an append because its media buffer is full.
        const duration = Math.ceil(details.totalduration);
        hls.config.maxBufferLength = duration;
        hls.config.maxMaxBufferLength = duration;
        buffersWholeVideo = true;
      });

      hls.on(Hls.Events.FRAG_LOADED, (_event, { frag, part }) => {
        if (cleanedUp || sourceFailed || frag.type !== 'main' || !hls.autoLevelEnabled) return;
        const stats = part?.stats || frag.stats;
        const duration = part?.duration || frag.duration;
        const loadMs = stats?.loading?.end - stats?.loading?.start;
        if (stats?.aborted || !(duration > 0) || !(loadMs > 0)) return;

        let bufferAhead = 0;
        for (let i = 0; i < video.buffered.length; i += 1) {
          if (video.buffered.start(i) <= video.currentTime && video.buffered.end(i) > video.currentTime) {
            bufferAhead = video.buffered.end(i) - video.currentTime;
            break;
          }
        }
        // Cached fragments can make bandwidth look much faster than the next
        // cold CDN request. Include first-byte delay and retain a lower ceiling
        // when repeated slow downloads threaten to drain the playback buffer.
        slowFragmentCount = bufferAhead < 20 && loadMs >= duration * 800 ? slowFragmentCount + 1 : 0;
        if (slowFragmentCount < 2) return;
        slowFragmentCount = 0;
        const current = hls.levels[frag.level];
        const lower = getHlsQualityLevels(hls.levels).levels.find(level =>
          level.height < current?.height && level.bitrate < current?.bitrate
        );
        if (!lower || (hls.autoLevelCapping >= 0 && hls.autoLevelCapping <= lower.index)) return;
        hls.autoLevelCapping = lower.index;
        hls.nextAutoLevel = lower.index;
      });

      connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      handleConnectionChange = () => {
        const nextConfig = getAdaptiveBufferConfig();
        if (buffersWholeVideo) {
          // Retain the full-video target, including any browser quota reduction,
          // across network changes and subsequent quality playlist loads.
          delete nextConfig.maxBufferLength;
          delete nextConfig.maxMaxBufferLength;
        }
        Object.assign(hls.config, nextConfig);
      };
      connection?.addEventListener?.('change', handleConnectionChange);

      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (data.fatal) {
          reportStreamFailure(`Stream error: ${data.type}`, data);
        }
      });

      // A manifest may parse even though its first media segment never arrives.
      // Fail over promptly instead of leaving the loading spinner indefinitely.
      startupTimer = setTimeout(() => {
        reportStreamFailure('Stream startup timed out. Switching source...', { fatal: true, type: 'startup-timeout' });
      }, usesReya ? 55_000 : 20_000);

      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        clearTimeout(startupTimer);
        startupTimer = null;
      });

      hls.loadSource(src);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (cleanedUp) return;
        const qualityLevels = getHlsQualityLevels(hls.levels);
        const qualityOptions = qualityLevels.levels.length > 0 ? {
          default: 0,
          options: [0, ...qualityLevels.levels.map(level => level.height)],
          forced: true,
          onChange: (height) => {
            if (Number(height) === 0) {
              slowFragmentCount = 0;
              hls.autoLevelCapping = -1;
              hls.currentLevel = -1;
              return;
            }
            const selected = qualityLevels.levels.find(level => level.height === Number(height));
            if (selected) hls.currentLevel = selected.index;
          },
        } : undefined;
        const player = new Plyr(video, {
          ...plyrOpts,
          i18n: { qualityLabel: { 0: 'Auto' } },
          ...(qualityOptions && { quality: qualityOptions }),
        });
        // Older sessions saved the forced 1080p default in Plyr storage.
        // Start each source in Auto so that saved value cannot disable ABR.
        if (qualityOptions) player.quality = 0;
        initPlayer(player);
        setIsLoading(false);
        if (onReadyRef.current) onReadyRef.current(player);
      });

    } else {
      // Set src and force metadata load BEFORE creating Plyr.
      // Plyr's init resets video.preload to "none" and calls cancelRequests(),
      // which clears video.src. Setting src first and waiting for loadedmetadata
      // ensures the browser has committed to the resource before Plyr can interfere.
      video.preload = 'auto';
      video.src = src;

      let settled = false;
      const settle = (errMsg, player) => {
        if (settled || cleanedUp) return;
        settled = true;
        setIsLoading(false);
        if (errMsg) { setPlayerError(errMsg); if (onErrorRef.current) onErrorRef.current(new Error(errMsg)); }
        else if (onReadyRef.current) { try { onReadyRef.current(player); } catch(e) { console.error('[VideoPlayer] onReady threw:', e); } }
      };

      const timeout = setTimeout(
        () => settle('Stream timed out — source may be unavailable. Try another source.', null),
        60_000
      );

      video.addEventListener('loadedmetadata', () => {
        clearTimeout(timeout);
        if (cleanedUp) return;
        // Only now create Plyr — the browser already has the resource committed,
        // so Plyr's cancelRequests() won't interfere.
        const player = new Plyr(video, plyrOpts);
        initPlayer(player);
        settle(null, player);
      }, { once: true });

      video.addEventListener('error', () => {
        clearTimeout(timeout);
        settle('Failed to load video source.', null);
      }, { once: true });
    }

    return () => {
      cleanedUp = true;
      clearTimeout(startupTimer);
      clearStallTimer();
      video.removeEventListener('waiting', armStallTimer);
      video.removeEventListener('stalled', armStallTimer);
      video.removeEventListener('playing', handlePlaybackResumed);
      video.removeEventListener('canplay', handlePlaybackResumed);
      connection?.removeEventListener?.('change', handleConnectionChange);
      parallelLoader?.destroy();
      if (playerRef.current) { playerRef.current.destroy(); playerRef.current = null; }
      if (hlsRef.current)    { hlsRef.current.destroy();    hlsRef.current    = null; }
      setPlyrContainer(null);
      setCcMountEl(null);
    };
  }, [src, isM3u8, isViewer, options.autoplay, token]);

  // Auto-enable English CC when tracks are available
  useEffect(() => {
    if (!tracks.length) return;
    const saved = readPreference('captions', {});
    const preferred = tracks.find(t => t.label === saved.activeLang) || tracks.find(t => /english/i.test(t.label)) || tracks[0];
    setCC(prev => ({ ...prev, enabled: saved.enabled !== false, activeLang: preferred.label }));
  }, [tracks, src]);

  // Global keyboard shortcuts — skip when user is typing in any input/textarea
  useEffect(() => {
    const onKey = (e) => {
      const player = playerRef.current;
      if (!player) return;
      const tag = document.activeElement?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || document.activeElement?.isContentEditable) return;

      switch (e.key) {
        case ' ':
          if (!isViewer) { e.preventDefault(); player.togglePlay(); }
          break;
        case 'ArrowLeft':
          if (!isViewer) { e.preventDefault(); player.currentTime = Math.max(0, player.currentTime - 5); }
          break;
        case 'ArrowRight':
          if (!isViewer) { e.preventDefault(); player.currentTime = Math.min(player.duration || Infinity, player.currentTime + 5); }
          break;
        case 'ArrowUp':
          e.preventDefault();
          player.volume = Math.min(1, Math.round((player.volume + 0.1) * 10) / 10);
          break;
        case 'ArrowDown':
          e.preventDefault();
          player.volume = Math.max(0, Math.round((player.volume - 0.1) * 10) / 10);
          break;
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isViewer]);

  // Clear seek indicator on unmount
  useEffect(() => () => {
    clearTimeout(seekTimerRef.current);
    clearTimeout(doubleTapRef.current);
  }, []);

  // Double-tap seek handler (mobile)
  const handleTouchEnd = (e) => {
    const player = playerRef.current;
    if (!player || isViewer) return;

    const touch = e.changedTouches[0];
    const rect  = e.currentTarget.getBoundingClientRect();
    const relX  = touch.clientX - rect.left;
    const now   = Date.now();
    const last  = lastTapRef.current;

    // Detect double-tap: two taps within 300 ms in roughly the same zone
    if (last && now - last.time < 300) {
      lastTapRef.current = null;
      clearTimeout(doubleTapRef.current);

      const pct = relX / rect.width;
      if (pct < 0.4) {
        // Left zone → seek back 10 s
        player.currentTime = Math.max(0, player.currentTime - 10);
        setSeekIndicator('back');
      } else if (pct > 0.6) {
        // Right zone → seek forward 10 s
        player.currentTime = Math.min(player.duration || Infinity, player.currentTime + 10);
        setSeekIndicator('forward');
      }
      // Middle zone: do nothing (avoids false-positive on play/pause tap)

      clearTimeout(seekTimerRef.current);
      seekTimerRef.current = setTimeout(() => setSeekIndicator(null), 700);
    } else {
      lastTapRef.current = { time: now, x: relX };
    }
  };

  const hasTracks = tracks.length > 0;
  const retryPlayback = () => {
    setPlayerError(null);
    const handled = onRetryRef.current?.() === true;
    if (!handled) {
      setIsLoading(true);
      videoRef.current?.load();
    }
  };
  const loadingOverlay = (
    <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/80 z-10">
      <div className="w-10 h-10 border-4 border-white/20 border-t-white rounded-full animate-spin mb-3" />
      <p className="text-white/60 text-sm font-medium">{loadingMessage || 'Loading stream...'}</p>
    </div>
  );
  const errorOverlay = (
    <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/90 z-10 gap-3 p-6 text-center">
      <svg className="w-10 h-10 text-red-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
      <p className="text-red-400 font-semibold">{playerError}</p>
      <button
        onClick={retryPlayback}
        className="text-sm bg-white/10 hover:bg-white/20 text-white px-4 py-2 rounded-lg transition-colors"
      >Retry</button>
    </div>
  );

  return (
    <div className="video-player w-full h-full relative bg-black" onTouchEnd={handleTouchEnd}>
      <video ref={videoRef} playsInline crossOrigin="anonymous" className="w-full h-full">
        {tracks.map((t, i) => (
          <track key={i} kind={t.kind} label={t.label} srcLang={t.srclang} src={t.src} />
        ))}
      </video>

      {/* Subtitle overlay — portaled into .plyr so it stays visible in fullscreen */}
      {cueText && cc.enabled && plyrContainer && createPortal(
        <div className="absolute bottom-16 left-0 right-0 flex justify-center px-8 z-[100] pointer-events-none">
          <span
            dangerouslySetInnerHTML={{ __html: cueText }}
            style={{
              fontSize: `${cc.size / 100 * 1.3}em`,
              backgroundColor: `rgba(0,0,0,${cc.bgOpacity / 100})`,
              color: cc.color,
              fontWeight: cc.bold ? '700' : '400',
              padding: '3px 10px',
              borderRadius: '4px',
              textAlign: 'center',
              lineHeight: 1.6,
              whiteSpace: 'pre-line',
              display: 'inline-block',
              maxWidth: '80%',
            }}
          />,
        </div>,
        plyrContainer
      )}

      {/* CC button — portaled into Plyr's controls bar, sits beside fullscreen */}
      {hasTracks && !isLoading && !playerError && ccMountEl && createPortal(
        <>
          <button
            onClick={() => setCcOpen(o => !o)}
            title="Subtitle settings"
            className="plyr__control"
            style={{ fontWeight: 700, fontSize: 11, letterSpacing: '0.05em', minWidth: 36, color: cc.enabled ? 'var(--plyr-color-main, #00b2ff)' : undefined }}
          >
            CC
          </button>

          {ccOpen && (
            <div
              className="absolute bottom-full right-0 mb-2 w-64 rounded-xl p-4 flex flex-col gap-4 shadow-2xl"
              style={{ background: 'rgba(0,0,0,0.92)', border: '1px solid rgba(255,255,255,0.1)', backdropFilter: 'blur(8px)', zIndex: 200, maxHeight: '65vh', overflowY: 'auto', maxWidth: '85vw' }}
            >
              <div>
                <p className="text-[10px] text-white/40 uppercase tracking-widest mb-2 font-semibold">Language</p>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    onClick={() => selectCC({ enabled: false })}
                    className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors
                      ${!cc.enabled ? 'bg-[#f43f5e] text-white' : 'bg-white/10 text-white/60 hover:bg-white/20'}`}
                  >Off</button>
                  {tracks.map(t => (
                    <button key={t.label}
                      onClick={() => selectCC({ enabled: true, activeLang: t.label })}
                      className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors
                        ${cc.enabled && cc.activeLang === t.label ? 'bg-[#f43f5e] text-white' : 'bg-white/10 text-white/60 hover:bg-white/20'}`}
                    >{t.label}</button>
                  ))}
                </div>
              </div>

              <div>
                <label className="text-xs text-white/60" htmlFor="subtitle-delay">Subtitle delay: {subtitleDelay > 0 ? '+' : ''}{subtitleDelay.toFixed(1)}s</label>
                <input id="subtitle-delay" aria-label="Subtitle delay" type="range" min="-30" max="30" step="0.5" value={subtitleDelay}
                  onChange={e => setSubtitleDelay(Number(e.target.value))} className="w-full accent-[#f43f5e]" />
                <div className="flex justify-between text-xs text-white/70">
                  <button onClick={() => setSubtitleDelay(v => Math.max(-30, v - 0.5))}>Earlier -0.5s</button>
                  <button onClick={() => setSubtitleDelay(0)}>Reset</button>
                  <button onClick={() => setSubtitleDelay(v => Math.min(30, v + 0.5))}>Later +0.5s</button>
                </div>
              </div>

              <div>
                <div className="flex justify-between items-center mb-1.5">
                  <p className="text-[10px] text-white/40 uppercase tracking-widest font-semibold">Size</p>
                  <span className="text-xs text-white/60 font-mono">{cc.size}%</span>
                </div>
                <input type="range" min="50" max="200" step="10" value={cc.size}
                  onChange={e => updateCC({ size: Number(e.target.value) })}
                  className="w-full accent-[#f43f5e] cursor-pointer h-1.5 rounded-full" />
              </div>

              <div>
                <div className="flex justify-between items-center mb-1.5">
                  <p className="text-[10px] text-white/40 uppercase tracking-widest font-semibold">Background</p>
                  <span className="text-xs text-white/60 font-mono">{cc.bgOpacity}%</span>
                </div>
                <input type="range" min="0" max="100" step="5" value={cc.bgOpacity}
                  onChange={e => updateCC({ bgOpacity: Number(e.target.value) })}
                  className="w-full accent-[#f43f5e] cursor-pointer h-1.5 rounded-full" />
              </div>

              <div>
                <p className="text-[10px] text-white/40 uppercase tracking-widest mb-2 font-semibold">Color</p>
                <div className="flex gap-2">
                  {TEXT_COLORS.map(c => (
                    <button key={c.value} title={c.label}
                      onClick={() => selectCC({ color: c.value })}
                      style={{ background: c.value }}
                      className={`w-7 h-7 rounded-full border-2 transition-transform hover:scale-110
                        ${cc.color === c.value ? 'border-[#f43f5e] scale-110' : 'border-transparent'}`}
                    />
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between">
                <p className="text-[10px] text-white/40 uppercase tracking-widest font-semibold">Bold</p>
                <button
                  onClick={() => selectCC({ bold: !cc.bold })}
                  className={`w-10 h-5 rounded-full transition-colors relative ${cc.bold ? 'bg-[#f43f5e]' : 'bg-white/20'}`}
                >
                  <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${cc.bold ? 'left-5' : 'left-0.5'}`} />
                </button>
              </div>
            </div>
          )}
        </>,
        ccMountEl
      )}

      {/* Loading overlay */}
      {isLoading && !playerError && (plyrContainer
        ? createPortal(loadingOverlay, plyrContainer)
        : loadingOverlay)}

      {/* Error overlay */}
      {playerError && (plyrContainer
        ? createPortal(errorOverlay, plyrContainer)
        : errorOverlay)}

      {/* Double-tap seek indicator — rendered last so React appends rather than
          insertBefore the <video>, which Plyr has moved inside its own wrapper */}
      {seekIndicator && (
        <div className={`absolute inset-y-0 z-20 flex items-center justify-center pointer-events-none
          ${seekIndicator === 'back' ? 'left-0 w-2/5' : 'right-0 w-2/5'}`}>
          <div className="bg-black/50 rounded-full px-5 py-3 flex flex-col items-center gap-1 animate-pulse">
            <span className="text-white text-2xl font-bold">
              {seekIndicator === 'back' ? '«' : '»'}
            </span>
            <span className="text-white text-xs font-semibold">10s</span>
          </div>
        </div>
      )}
    </div>
  );
}
