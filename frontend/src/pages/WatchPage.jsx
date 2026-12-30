import { useState, useEffect, useRef, useCallback } from 'react';
import { Link, useSearchParams, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { useSocket } from '../hooks/useSocket';
import { getAnimeKitsuInfo, getKitsuEpisodes, searchAnimeKitsu } from '../api/kitsu';
import {
  planHlsRecovery,
} from '../api/anineko';
import { resolveAnimeStream } from '../api/animeStreams';
import { resolveMovieStream } from '../api/movieStreams';
import { getAniListEpisodeSchedule, getAnimeById } from '../api/anilist';
import { buildAnimeWatchUrl, findExactAnimeTitleMatch, getAnimeHistoryKey, normalizeAnimeSource } from '../utils/animeRouting';
import { buildAniListEpisodes, formatEpisodeDate } from '../utils/episodeDates';
import { canApplySyncPosition, reconcileRoomStream, shouldJoinRoomSocket } from '../utils/watchPartySync';
import { getMovieDetail, getTVDetail, getTVSeason } from '../api/tmdb';
import { doc, getDoc, setDoc, serverTimestamp } from 'firebase/firestore';
import { db, auth } from '../firebase';
import VideoPlayer from '../components/VideoPlayer';
import ChatPanel from '../components/ChatPanel';
import ReconnectOverlay from '../components/ReconnectOverlay';
import EpisodeContextMenu from '../components/EpisodeContextMenu';
import { useWatchedEps } from '../hooks/useWatchedEps';
import LoadingSpinner from '../components/LoadingSpinner';
import InviteModal from '../components/InviteModal';
import RoomContentModal from '../components/RoomContentModal';
import { readPreference, writePreference } from '../utils/playerPreferences';
import { resumePosition as getResumePosition, nextAiredEpisode } from '../utils/playbackProgress';

export default function WatchPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();

  const roomId = searchParams.get('roomId');
  const type = searchParams.get('type'); // anime | movie | tv
  const kitsuId = searchParams.get('kitsuId');
  const animeSource = normalizeAnimeSource(searchParams.get('animeSource'));
  const epNum = parseInt(searchParams.get('epNum') || '1', 10);
  const tmdbId = searchParams.get('tmdbId');
  const season = searchParams.get('season');
  const episode = searchParams.get('episode');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [streamUrl, setStreamUrl] = useState(null);
  const [sources, setSources] = useState([]);
  const [activeSourceIdx, setActiveSourceIdx] = useState(0);
  const [streamRetryNonce, setStreamRetryNonce] = useState(0);
  const [activeTracks, setActiveTracks] = useState([]);
  const [contentDetails, setContentDetails] = useState(null);
  const [roomData, setRoomData] = useState(null);
  const [token, setToken] = useState(null);
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [showContentPicker, setShowContentPicker] = useState(false);
  const [animeEpisodes, setAnimeEpisodes] = useState([]);
  const [tvEpisodes, setTvEpisodes] = useState([]);
  const [tvSeasonCount, setTvSeasonCount] = useState(0);
  const [mobileTab, setMobileTab] = useState('chat'); // 'chat' | 'episodes'
  const [epMenu, setEpMenu] = useState(null); // { x, y, epNum }

  const [autoNext, setAutoNext] = useState(() => readPreference('auto-next', true));
  const [nextTvEpisode, setNextTvEpisode] = useState(null);
  const endedRef = useRef(null);
  const saveHistoryRef = useRef(null);
  const playerRef = useRef(null);
  const joinedConnectionRef = useRef(null);
  const episodeListRef = useRef(null);
  const pendingSyncRef = useRef(null); // buffers sync:state that arrives before player is ready
  const failedSourceUrlsRef = useRef(new Set());
  const sourceRetryCountsRef = useRef(new Map());
  const streamUrlRef = useRef(null);
  const resumePositionRef = useRef(null);
  const resumePlayingRef = useRef(false);

  const getToken = useCallback((forceRefresh = false) => auth.currentUser?.getIdToken(forceRefresh), []);
  const socketRoomId = roomData?.id === roomId && roomData?.members?.includes(user?.uid) ? roomId : null;
  const { socketRef, connected, reconnecting } = useSocket(import.meta.env.VITE_API_BASE_URL, getToken, socketRoomId);
  const { watchedEps, toggleWatched, markAllWatched, markAllUnwatched, updateWatched } = useWatchedEps(
    type === 'anime' ? kitsuId : null, user, contentDetails?.title, contentDetails?.posterUrl, animeSource
  );
  const isHost = roomData?.hostId === user?.uid;

  useEffect(() => {
    streamUrlRef.current = streamUrl;
  }, [streamUrl]);

  // Derived: current episode index + next episode
  const currentEpIdx = animeEpisodes.findIndex(ep => ep.number === epNum);
  const nextEp = currentEpIdx >= 0 && currentEpIdx < animeEpisodes.length - 1
    ? animeEpisodes[currentEpIdx + 1]
    : null;

  function buildEpUrl(ep) {
    return buildAnimeWatchUrl({ animeId: kitsuId, epNum: ep.number, roomId, animeSource });
  }

  function buildTvEpUrl(newSeason, newEpisode) {
    const params = new URLSearchParams(searchParams);
    params.set('season', String(newSeason));
    params.set('episode', String(newEpisode));
    return `/watch?${params.toString()}`;
  }

  useEffect(() => {
    setNextTvEpisode(null);
    if (type !== 'tv' || !tmdbId || !tvEpisodes.length) return;
    let cancelled = false;
    const currentSeason = Number(season || 1);
    const next = nextAiredEpisode(tvEpisodes, Number(episode || 1), currentSeason);
    if (next) setNextTvEpisode(next);
    else if (currentSeason < tvSeasonCount && Number(episode || 1) >= Math.max(...tvEpisodes.map(ep => ep.episode_number))) {
      getTVSeason(tmdbId, currentSeason + 1).then(data => {
        if (!cancelled) setNextTvEpisode(nextAiredEpisode(data.episodes, 0, currentSeason + 1));
      }).catch(() => {});
    }
    return () => { cancelled = true; };
  }, [type, tmdbId, season, episode, tvEpisodes, tvSeasonCount]);

  endedRef.current = () => {
    if (autoNext && type === 'tv' && nextTvEpisode && (!roomId || isHost)) {
      navigate(buildTvEpUrl(nextTvEpisode.season, nextTvEpisode.episode), { state: { autoPlay: true } });
    }
  };

  // 1. Get fresh Firebase auth token
  useEffect(() => {
    if (!user) return;
    auth.currentUser?.getIdToken().then(setToken).catch(() => {});
  }, [user]);

  // 2. Fetch room data via authenticated API (avoids Firestore client rules)
  useEffect(() => {
    if (!roomId || !token) return;
    let cancelled = false;
    fetch(`${import.meta.env.VITE_API_BASE_URL}/api/rooms/${roomId}`, {
      headers: { Authorization: `Bearer ${token}` }
    })
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(data => {
        if (cancelled) return;
        if (!data.members?.includes(user?.uid)) {
          setError('Access denied — you are not a member of this room.');
          setLoading(false);
          return;
        }
        setRoomData(data);
        // Restore stream for non-host viewers — host will re-fetch via fetchStream
        if (data.streamUrl && data.hostId !== user?.uid) {
          setStreamUrl(data.streamUrl);
          const srcType = data.streamType || (data.streamUrl.includes('.m3u8') ? 'hls' : 'direct');
          const roomSources = data.streamSources?.length
            ? data.streamSources
            : [{ type: srcType, url: data.streamUrl, label: 'Stream', tracks: data.tracks || [] }];
          const activeIndex = Math.max(0, roomSources.findIndex(source => source.url === data.streamUrl));
          failedSourceUrlsRef.current = new Set();
          sourceRetryCountsRef.current = new Map();
          setStreamRetryNonce(0);
          setSources(roomSources);
          setActiveSourceIdx(activeIndex);
          setActiveTracks(roomSources[activeIndex]?.tracks || data.tracks || []);
        }
        // If no content type to fetch, we're done loading
        if (!type) setLoading(false);
      })
      .catch(err => {
        if (cancelled) return;
        setError(`Could not load room: ${err.message}`);
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [roomId, token]);

  // 3. Fetch content & build sources (host or solo watcher)
  useEffect(() => {
    if (!type) {
      // No content — resolve loading once room is known (or immediately if no room)
      if (!roomId || roomData !== null) setLoading(false);
      return;
    }
    // Non-host viewers get stream from socket/initial room fetch, not here
    if (roomId && !isHost && roomData !== null) return;
    // Wait for room to load before host runs fetchStream
    if (roomId && roomData === null) return;

    let cancelled = false;
    let cancelSourceProbe = () => {};

    async function fetchStream() {
      // Clear the old player before resolving the next stream so its position
      // is no longer broadcast to the room.
      playerRef.current = null;
      resumePositionRef.current = null;
      resumePlayingRef.current = false;
      setLoading(true);
      setError(null);
      try {
        let title = '';
        let poster = '';
        let url = null;
        let subtitleTracks = [];
        let streamType = 'hls';
        let streamSourceList = [];
        let progressiveSourcesPromise = null;

        if (type === 'anime') {
          if (!kitsuId) {
            setError('No Kitsu ID provided for this episode.');
            setLoading(false);
            return;
          }

          let animeData = animeSource === 'anilist'
            ? await getAnimeById(kitsuId)
            : await getAnimeKitsuInfo(kitsuId).catch(async err => {
            if (err.status !== 404) throw err;
            // Kitsu periodically renumbers entries — fall back to a title search.
            // roomData.contentTitle is "Anime Title — Episode N", strip the suffix.
            const storedTitle = roomData?.contentTitle?.replace(/\s*—\s*Episode\s*\d+.*$/i, '').trim();
            if (storedTitle) {
              const results = await searchAnimeKitsu(storedTitle);
              const match = findExactAnimeTitleMatch(results, storedTitle);
              if (match) return match;
            }
            throw new Error('Anime not found (Kitsu ID expired). Please re-open from the search page.');
          });
          title = `${animeData.title?.english || animeData.title?.romaji || 'Anime'} — Episode ${epNum}`;
          poster = animeData.coverImage?.large || '';

          // Check MegaVid and AniNeko together. Playback starts on the first
          // verified stream and the remaining verified mirrors arrive later.
          const resolved = await resolveAnimeStream(
            animeData,
            epNum,
            import.meta.env.VITE_HLS_PROXY_URL,
          );
          cancelSourceProbe = resolved.cancel;
          if (cancelled) { resolved.cancel(); return; }
          const firstSource = resolved.source;
          const hlsSources = resolved.sources;
          progressiveSourcesPromise = resolved.complete;

          failedSourceUrlsRef.current = new Set();
          sourceRetryCountsRef.current = new Map();
          setStreamRetryNonce(0);
          setSources(hlsSources);
          setActiveSourceIdx(0);
          setActiveTracks(firstSource.tracks);
          url = firstSource.url;
          streamType = 'hls';
          subtitleTracks = firstSource.tracks;
          streamSourceList = hlsSources;

        } else if (type === 'movie' || type === 'tv') {
          const data = await (type === 'movie' ? getMovieDetail(tmdbId) : getTVDetail(tmdbId));
          title = type === 'movie' ? data.title
            : `${data.name} S${String(season || 1).padStart(2, '0')}E${String(episode || 1).padStart(2, '0')}`;
          poster = `https://image.tmdb.org/t/p/w500${data.poster_path}`;
          const resolved = await resolveMovieStream(
            { type, tmdbId, season: season || '1', episode: episode || '1' },
            import.meta.env.VITE_HLS_PROXY_URL,
          );
          cancelSourceProbe = resolved.cancel;
          if (cancelled) { resolved.cancel(); return; }
          const firstSource = resolved.source;
          if (!cancelled) {
            failedSourceUrlsRef.current = new Set();
            sourceRetryCountsRef.current = new Map();
            setStreamRetryNonce(0);
            setSources(resolved.sources);
            setActiveSourceIdx(0);
            setActiveTracks(firstSource.tracks);
          }
          url = firstSource.url;
          streamType = 'hls';
          subtitleTracks = firstSource.tracks;
          streamSourceList = resolved.sources;
        }

        if (cancelled) return;

        setContentDetails({ title, posterUrl: poster, id: type === 'anime' ? kitsuId : tmdbId, type });

        if (url) {
          setStreamUrl(url);
          // Host: write stream URL to room so all viewers pick it up
          if (roomId && isHost) {
            const t = await auth.currentUser.getIdToken();
            if (cancelled) return;
            await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/rooms/${roomId}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` },
              body: JSON.stringify({
                streamUrl: url,
                streamType,
                contentId: type === 'anime' ? kitsuId : tmdbId,
                contentType: type,
                contentSource: type === 'anime' ? animeSource : null,
                contentTitle: title,
                posterUrl: poster,
                tracks: subtitleTracks,
                streamSources: streamSourceList,
                // Stored so watch-party viewers (who have no content URL params) can
                // record Continue Watching history from room data.
                ...(type === 'anime' && { epNum }),
                ...(type === 'tv' && {
                  seasonNum: season ? parseInt(season, 10) : 1,
                  episodeNum: episode ? parseInt(episode, 10) : 1,
                }),
              })
            }).catch(console.error);
          }

          // Playback starts after the first successful probe. Add up to four more
          // verified mirrors later without replacing or restarting the player.
          if (progressiveSourcesPromise) {
            const initialSourceCount = streamSourceList.length;
            void progressiveSourcesPromise.then(async verifiedSources => {
              if (cancelled || verifiedSources.length <= initialSourceCount) return;
              setSources(verifiedSources);

              // Keep watch-party viewers' fallback list in step with the host.
              // Re-sending the same streamUrl updates sources without remounting.
              if (roomId && isHost) {
                const t = await auth.currentUser.getIdToken();
                if (cancelled) return;
                await fetch(`${import.meta.env.VITE_API_BASE_URL}/api/rooms/${roomId}`, {
                  method: 'PATCH',
                  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` },
                  body: JSON.stringify({
                    streamUrl: url,
                    streamType,
                    tracks: subtitleTracks,
                    streamSources: verifiedSources,
                  }),
                }).catch(console.error);
              }
            });
          }
        } else {
          setError('No stream found for this content.');
        }
      } catch (err) {
        console.error(err);
        if (!cancelled) setError(err.message || 'Failed to load stream.');
      }
      if (!cancelled) setLoading(false);
    }

    fetchStream();
    return () => {
      cancelled = true;
      cancelSourceProbe();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, kitsuId, animeSource, epNum, tmdbId, season, episode, isHost, roomId, roomData !== null]);

  // 4. Fetch provider-specific episodes and release dates for the anime sidebar.
  useEffect(() => {
    if (type !== 'anime' || !kitsuId) return;
    let cancelled = false;
    (async () => {
      try {
        if (animeSource === 'anilist') {
          const [anime, airingSchedule] = await Promise.all([
            getAnimeById(kitsuId),
            getAniListEpisodeSchedule(kitsuId).catch(() => []),
          ]);
          if (!cancelled) setAnimeEpisodes(buildAniListEpisodes(anime, airingSchedule));
          return;
        }

        const episodes = await getKitsuEpisodes(kitsuId);
        if (cancelled) return;
        if (episodes.length > 0) {
          setAnimeEpisodes(episodes);
          return;
        }

        // Keep Kitsu IDs in Kitsu when its episode relationship is incomplete.
        const anime = await getAnimeKitsuInfo(kitsuId);
        if (!cancelled) setAnimeEpisodes(buildAniListEpisodes(anime));
      } catch { /* leave the sidebar empty when episode metadata is unavailable */ }
    })();
    return () => { cancelled = true; };
  }, [type, kitsuId, animeSource]);

  // 4b. Fetch TV season episodes for both solo viewing and watch parties.
  useEffect(() => {
    setTvEpisodes([]);
    setTvSeasonCount(0);
    if (type !== 'tv' || !tmdbId) return;
    let cancelled = false;
    (async () => {
      try {
        const [detail, seasonData] = await Promise.all([
          getTVDetail(tmdbId),
          getTVSeason(tmdbId, parseInt(season || '1', 10)),
        ]);
        if (cancelled) return;
        setTvSeasonCount(detail?.number_of_seasons || 0);
        setTvEpisodes(seasonData?.episodes || []);
      } catch { /* ignore */ }
    })();
    return () => { cancelled = true; };
  }, [type, tmdbId, season]);

  // 5. Auto-scroll episode list to current episode
  useEffect(() => {
    const currentEpisode = type === 'tv' ? parseInt(episode || '1', 10) : epNum;
    if (!episodeListRef.current || !currentEpisode) return;
    const el = episodeListRef.current.querySelector(`[data-ep="${currentEpisode}"]`);
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [type, animeEpisodes, tvEpisodes, epNum, episode]);

  // 6. Socket: join room + playback sync
  useEffect(() => {
    const socket = socketRef.current;
    if (!connected || !socket || !roomId || !roomData || !token) return;

    // Viewer: apply sync state from server (periodic heartbeat or join event)
    const onSyncState = ({ position, playing } = {}) => {
      if (isHost) return;
      const p = playerRef.current;
      if (!p) {
        // Player not ready yet — buffer so handlePlayerReady can apply it
        pendingSyncRef.current = { position, playing };
        return;
      }
      if (typeof position === 'number' && Math.abs(p.currentTime - position) > 6) {
        if (canApplySyncPosition(p)) p.currentTime = position;
        else pendingSyncRef.current = { position, playing };
      }
      if (playing && p.paused) p.play().catch(() => {});
      if (!playing && !p.paused) p.pause();
    };
    const onPlay = (pos) => {
      const p = playerRef.current;
      if (!p || isHost) return;
      if (Math.abs(p.currentTime - pos) > 6) {
        if (canApplySyncPosition(p)) p.currentTime = pos;
        else pendingSyncRef.current = { position: pos, playing: true };
      }
      p.play().catch(() => {});
    };
    const onPause = (pos) => {
      const p = playerRef.current;
      if (!p || isHost) return;
      // Only re-seek if significantly out of sync; minor drift doesn't need a seek on pause
      if (Math.abs(p.currentTime - pos) > 5) {
        if (canApplySyncPosition(p)) p.currentTime = pos;
        else pendingSyncRef.current = { position: pos, playing: false };
      }
      p.pause();
    };
    const onSeek = (pos) => {
      const p = playerRef.current;
      if (!p || isHost) return;
      if (canApplySyncPosition(p)) p.currentTime = pos;
      else pendingSyncRef.current = { position: pos, playing: !p.paused };
    };
    // Host: a viewer needs an immediate sync
    const onViewerNeedsSync = (viewerSocketId) => {
      const p = playerRef.current;
      if (!p || !isHost) return;
      socket.emit('sync-response', { viewerSocketId, position: p.currentTime, playing: !p.paused });
    };
    // Receive real-time content updates when host patches the room
    const onRoomContentUpdated = (data) => {
      // Always update room metadata (title, contentType, etc.) so "Now Watching" stays current for everyone
      setRoomData(prev => prev ? { ...prev, ...data } : prev);
      if (isHost) return; // host already has the new stream; skip player/source updates
      const nextStream = reconcileRoomStream(streamUrlRef.current, data);
      if (nextStream) {
        // A same-URL update only adds verified fallback metadata. Do not reset the
        // active player or its recovery state while it is already playing.
        if (nextStream.streamChanged) {
          playerRef.current = null;
          pendingSyncRef.current = data.playback || null;
          streamUrlRef.current = nextStream.streamUrl;
          setStreamUrl(nextStream.streamUrl);
          failedSourceUrlsRef.current = new Set();
          sourceRetryCountsRef.current = new Map();
          setStreamRetryNonce(0);
        }
        setSources(nextStream.sources);
        setActiveSourceIdx(nextStream.activeIndex);
        setActiveTracks(nextStream.tracks);
      }
    };

    // Room deleted by host — redirect everyone out
    const onRoomDeleted = () => navigate('/rooms');

    socket.on('sync:state', onSyncState);
    socket.on('playback:play', onPlay);
    socket.on('playback:pause', onPause);
    socket.on('playback:seek', onSeek);
    socket.on('viewer-needs-sync', onViewerNeedsSync);
    socket.on('room:content-updated', onRoomContentUpdated);
    socket.on('room:deleted', onRoomDeleted);

    // Register every receiver before announcing the join. Socket.IO assigns a new
    // id after reconnect, so this runs exactly once per live connection and cannot
    // miss a fast sync response from the host.
    const connectionKey = `${roomId}:${socket.id}`;
    if (shouldJoinRoomSocket(joinedConnectionRef.current, connectionKey)) {
      joinedConnectionRef.current = connectionKey;
      socket.emit('join-room', { roomId, displayName: user?.displayName || 'Viewer', photoURL: user?.photoURL || null });
    }

    return () => {
      socket.off('sync:state', onSyncState);
      socket.off('playback:play', onPlay);
      socket.off('playback:pause', onPause);
      socket.off('playback:seek', onSeek);
      socket.off('viewer-needs-sync', onViewerNeedsSync);
      socket.off('room:content-updated', onRoomContentUpdated);
      socket.off('room:deleted', onRoomDeleted);
    };
  }, [connected, roomId, !!roomData, isHost, token]);

  // Auto-rotate to landscape when any video enters fullscreen on mobile
  useEffect(() => {
    const handleFullscreenChange = () => {
      if (document.fullscreenElement) {
        screen.orientation?.lock?.('landscape').catch(() => {});
      } else {
        screen.orientation?.unlock?.();
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      screen.orientation?.unlock?.();
    };
  }, []);

  // Host: emit heartbeat every 3s so viewers auto-correct drift
  useEffect(() => {
    if (!roomId || !isHost || !socketRef.current) return;
    const interval = setInterval(() => {
      const p = playerRef.current;
      if (!p) return;
      socketRef.current?.emit('playback:heartbeat', { position: p.currentTime, playing: !p.paused });
    }, 5000);
    return () => clearInterval(interval);
  }, [roomId, isHost, connected]);

  // Viewer: request a fresh sync every 10s (catches buffering drift)
  useEffect(() => {
    if (!roomId || isHost) return;
    const interval = setInterval(() => {
      socketRef.current?.emit('request-sync');
    }, 20000);
    return () => clearInterval(interval);
  }, [roomId, isHost, connected]);

  // 7. Save watch history per episode (solo + watch party)
  // Watch-party viewers have no content URL params — their content arrives over the
  // socket — so fall back to room data so they also record Continue Watching.
  useEffect(() => {
    const isRoomViewer = !!roomId && !isHost;
    const hType      = isRoomViewer ? roomData?.contentType : type;
    const hContentId = isRoomViewer ? roomData?.contentId   : (type === 'anime' ? kitsuId : tmdbId);
    const hContentSource = isRoomViewer ? roomData?.contentSource : (type === 'anime' ? animeSource : null);
    const hEpNum     = isRoomViewer ? roomData?.epNum        : (type === 'anime' ? epNum : undefined);
    const hSeason    = isRoomViewer ? roomData?.seasonNum    : season;
    const hEpisode   = isRoomViewer ? roomData?.episodeNum   : episode;
    if (!hType || !user || !hContentId) return;
    if (hType === 'anime' && hEpNum == null) return; // need episode number for the key
    const histKey = hType === 'anime' ? getAnimeHistoryKey(hContentId, hEpNum, hContentSource) : `${hType}_${hContentId}`;
    let lastRecord = null;
    let lastLocalSave = 0;
    const sample = (p = playerRef.current) => {
      if (!p) return null;
      const pos = p.currentTime;
      const dur = p.duration;
      if (!Number.isFinite(pos) || !Number.isFinite(dur) || pos < 5 || dur <= 0) return;
      const record = {
        contentId: hContentId,
        contentType: hType,
        ...(hType === 'anime' && { contentSource: normalizeAnimeSource(hContentSource) }),
        title: contentDetails?.title || roomData?.contentTitle || 'Unknown',
        posterUrl: contentDetails?.posterUrl || roomData?.posterUrl || '',
        position: pos, duration: dur,
        updatedAt: serverTimestamp(),
        updatedAtMs: Date.now(),
        ...(hType === 'tv' && { nextSeasonNum: nextTvEpisode?.season || null, nextEpisodeNum: nextTvEpisode?.episode || null }),
        ...(hType === 'anime' && hEpNum != null && { epNum: hEpNum }),
        ...(hType === 'tv' && { seasonNum: hSeason || 1, episodeNum: hEpisode || 1 })
      };
      lastRecord = record;
      if (Date.now() - lastLocalSave >= 1000) {
        writePreference(`progress-${user.uid}-${histKey}`, record);
        lastLocalSave = Date.now();
      }
      return record;
    };
    const persist = async record => {
      if (!record) return;
      writePreference(`progress-${user.uid}-${histKey}`, record);
      await setDoc(doc(db, 'users', user.uid, 'history', histKey), record, { merge: true }).catch(console.error);
      const { position: pos, duration: dur } = record;
      if (!isRoomViewer && hType === 'anime' && hEpNum && pos >= dur * 0.85) {
        updateWatched(hEpNum, true);
      }
    };
    const save = (p) => persist(sample(p));
    save.sample = sample;
    saveHistoryRef.current = save;
    const interval = setInterval(() => { if (playerRef.current && !playerRef.current.paused) save(); }, 15000);
    const onHide = () => { if (document.visibilityState === 'hidden') save(); };
    const onPageHide = () => save();
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
      persist(lastRecord);
      if (saveHistoryRef.current === save) saveHistoryRef.current = null;
    };
  }, [type, kitsuId, animeSource, epNum, tmdbId, season, episode, user, contentDetails, roomId, isHost, roomData, nextTvEpisode]);

  const handlePlayerReady = (player) => {
    playerRef.current = player;
    player.on('timeupdate', () => { if (playerRef.current === player) saveHistoryRef.current?.sample(player); });
    player.on('pause', () => { if (playerRef.current === player) saveHistoryRef.current?.(player); });
    player.on('ended', () => { if (playerRef.current === player) { saveHistoryRef.current?.(player); endedRef.current?.(); } });
    const applyPendingSync = () => {
      const pending = pendingSyncRef.current;
      if (!pending || playerRef.current !== player || !player.duration) return;
      if (typeof pending.position === 'number') {
        player.currentTime = pending.position;
        if (Math.abs(player.currentTime - Math.min(pending.position, player.duration)) > 0.5) return;
      }
      pendingSyncRef.current = null;
      if (pending.playing) player.play().catch(() => {});
      else player.pause();
    };
    player.on('playing', () => {
      const currentUrl = streamUrlRef.current;
      if (currentUrl) sourceRetryCountsRef.current.delete(currentUrl);
    });
    const resumePosition = resumePositionRef.current;
    if (resumePosition != null) {
      const restorePosition = () => {
        if (playerRef.current !== player || resumePositionRef.current == null || !player.duration) return;
        const target = Math.min(resumePositionRef.current, player.duration);
        player.currentTime = target;
        // Plyr ignores seeks before metadata. Keep the checkpoint until accepted,
        // including if another source fails while this one is still loading.
        if (Math.abs(player.currentTime - target) > 0.5) return;
        resumePositionRef.current = null;
        const playing = resumePlayingRef.current;
        resumePlayingRef.current = false;
        if (playing) player.play().catch(() => {});
      };
      player.on('loadedmetadata', restorePosition);
      player.on('durationchange', restorePosition);
      player.on('canplay', restorePosition);
      restorePosition();
    } else if (!roomId && user && (kitsuId || tmdbId)) {
      const histKey = type === 'anime' ? getAnimeHistoryKey(kitsuId, epNum, animeSource) : `${type}_${tmdbId}`;
      const applyResume = item => {
        const position = getResumePosition(item, type, season, episode);
        if (!position || playerRef.current !== player) return;
        const seek = () => { if (playerRef.current === player && player.currentTime < 5) player.currentTime = position; };
        if (player.duration > 0) seek();
        else player.once('loadedmetadata', seek);
      };
      const local = readPreference(`progress-${user.uid}-${histKey}`, {});
      getDoc(doc(db, 'users', user.uid, 'history', histKey)).then(async snap => {
        // Preserve progress written before movie/TV history keys were namespaced.
        if (!snap.exists() && type !== 'anime') snap = await getDoc(doc(db, 'users', user.uid, 'history', tmdbId));
        const remote = snap.exists() ? snap.data() : {};
        const remoteTime = Math.max(remote.updatedAtMs || 0, remote.updatedAt?.toMillis?.() || 0);
        applyResume(remoteTime > (local.updatedAtMs || 0) || local.position == null ? remote : local);
      }).catch(() => applyResume(local));
    }
    if (roomId && isHost) {
      player.on('play', () => socketRef.current?.emit('playback:play', player.currentTime));
      player.on('pause', () => socketRef.current?.emit('playback:pause', player.currentTime));
      let seekTimer = null;
      player.on('seeked', () => {
        clearTimeout(seekTimer);
        seekTimer = setTimeout(() => socketRef.current?.emit('playback:seek', player.currentTime), 150);
      });
    } else if (roomId) {
      // Coalesce heartbeats received during buffering and catch up once media
      // advances again instead of repeatedly cancelling slow fragment downloads.
      player.on('playing', applyPendingSync);
      player.on('loadedmetadata', applyPendingSync);
      player.on('canplay', applyPendingSync);
    }
    // Apply buffered sync:state that arrived before player was ready
    if (roomId && !isHost && pendingSyncRef.current) {
      applyPendingSync();
    } else if (roomId && !isHost) {
      // No buffered sync — request one immediately so we don't wait up to
      // 5 s for the next host heartbeat after a content change.
      socketRef.current?.emit('request-sync');
    }
  };

  const handleSourceSwitch = (idx) => {
    const src = sources[idx];
    if (!src) return;
    const player = playerRef.current;
    if (Number.isFinite(player?.currentTime) && player.currentTime > 0 && resumePositionRef.current == null) {
      resumePositionRef.current = player.currentTime;
      resumePlayingRef.current = !player.paused;
    }
    playerRef.current = null;
    streamUrlRef.current = src.url;
    setActiveSourceIdx(idx);
    setStreamUrl(src.url);
    setActiveTracks(src.tracks || []);
    setStreamRetryNonce(0);

    if (roomId && isHost) {
      auth.currentUser?.getIdToken().then(t => fetch(
        (import.meta.env.VITE_API_BASE_URL || '') + '/api/rooms/' + roomId,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t },
          body: JSON.stringify({
            streamUrl: src.url,
            streamType: src.type,
            tracks: src.tracks || [],
            streamSources: sources,
          }),
        }
      )).catch(console.error);
    }
  };

  const handleStreamError = () => {
    const current = sources[activeSourceIdx];
    if (!current) return false;
    const player = playerRef.current;
    const currentTime = player?.currentTime;
    if (Number.isFinite(currentTime) && currentTime > 0 && resumePositionRef.current == null) {
      resumePositionRef.current = currentTime;
      resumePlayingRef.current = !player.paused;
    }

    const retryCount = sourceRetryCountsRef.current.get(current.url) || 0;
    const recovery = planHlsRecovery(
      sources,
      activeSourceIdx,
      failedSourceUrlsRef.current,
      retryCount
    );
    if (recovery.action === 'switch') {
      failedSourceUrlsRef.current.add(current.url);
      handleSourceSwitch(recovery.nextIndex);
      return true;
    }

    // A verified mirror can still suffer a temporary CDN failure later. If no
    // fallback remains, remount the same URL once before showing a terminal error.
    if (recovery.action === 'retry') {
      sourceRetryCountsRef.current.set(current.url, retryCount + 1);
      playerRef.current = null;
      setStreamRetryNonce(nonce => nonce + 1);
      return true;
    }

    failedSourceUrlsRef.current.add(current.url);
    return false;
  };

  const handleStreamRetry = () => {
    const current = sources[activeSourceIdx];
    if (!current) return false;
    const player = playerRef.current;
    if (Number.isFinite(player?.currentTime) && player.currentTime > 0 && resumePositionRef.current == null) {
      resumePositionRef.current = player.currentTime;
      resumePlayingRef.current = !player.paused;
    }
    failedSourceUrlsRef.current.delete(current.url);
    sourceRetryCountsRef.current.set(current.url, 0);
    playerRef.current = null;
    setStreamRetryNonce(nonce => nonce + 1);
    return true;
  };


  if (loading && !(roomId && roomData && isHost && type === 'anime')) return <LoadingSpinner fullScreen />;

  const isHls    = sources[activeSourceIdx]?.type === 'hls';
  const isDirect = sources[activeSourceIdx]?.type === 'direct';

  const videoOptions = {
    autoplay: location.state?.autoPlay === true,
    sources: isHls
      ? [{ src: streamUrl, type: 'application/x-mpegURL' }]
      : isDirect && streamUrl
        ? [{ src: streamUrl, type: 'video/mp4' }]
        : [],
    isViewer: !!(roomId && !isHost),
  };

  const hasEpisodeSidebar =
    (type === 'anime' && animeEpisodes.length > 0) ||
    (type === 'tv' && tvEpisodes.length > 0);
  const hasChatSidebar = !!roomId;
  const hasSidebar = hasEpisodeSidebar || hasChatSidebar;

  return (
    <div className="min-h-[calc(100vh-64px)] bg-page">
      <ReconnectOverlay reconnecting={reconnecting} />

      {/* Source Switcher */}
      {!loading && sources.length > 1 && (
        <div className="flex items-center gap-2 px-4 py-2 bg-surface-raised border-b border-border flex-wrap">
          <span className="text-xs text-muted font-semibold uppercase tracking-wider mr-1">Stream:</span>
          {sources.map((s, i) => (
            <button
              key={i}
              onClick={() => handleSourceSwitch(i)}
              className={`px-3 py-1 rounded text-xs font-bold transition-colors border ${i === activeSourceIdx ? 'bg-accent-teal text-white border-accent-teal' : 'bg-surface border-border text-secondary hover:text-primary'}`}
            >
              {s.label}
            </button>
          ))}
          <span className="text-xs text-muted ml-auto hidden sm:block">Verified when this episode loaded</span>
        </div>
      )}

      {/* Main layout */}
      <div className={`flex flex-col ${hasSidebar ? 'lg:flex-row' : ''} gap-0 lg:gap-6 p-0 lg:p-6 max-w-[1600px] mx-auto`}>

        {/* Left: video + meta */}
        <div className="flex-1 min-w-0">

          {/* Video — 16:9 */}
          <div className="w-full bg-black aspect-video relative rounded-none lg:rounded-xl overflow-hidden border-b border-border lg:border">
            {loading ? (
              <div className="absolute inset-0 flex items-center justify-center">
                <LoadingSpinner />
              </div>
            ) : error ? (
              <div className="absolute inset-0 flex flex-col items-center justify-center text-red-400 font-bold p-8 text-center bg-surface gap-4">
                <svg className="w-12 h-12 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <p className="max-w-sm">{error}</p>
                <button onClick={() => window.location.reload()} className="text-sm bg-surface-raised border border-border px-4 py-2 rounded-lg text-secondary hover:text-primary transition-colors">
                  Retry
                </button>
              </div>
            ) : streamUrl ? (
              (isHls || isDirect) ? (
                <VideoPlayer
                  key={`${streamUrl}:${streamRetryNonce}`}
                  options={videoOptions}
                  tracks={activeTracks}
                  onReady={handlePlayerReady}
                  onError={handleStreamError}
                  onRetry={handleStreamRetry}
                  token={token}
                />
              ) : (
                <iframe
                  key={streamUrl}
                  src={streamUrl}
                  className="w-full h-full border-0 absolute inset-0 bg-black"
                  allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
                  title="Video Player"
                />
              )
            ) : (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-surface">
                {roomId && isHost ? (
                  <>
                    <p className="text-muted text-sm font-medium">Nothing playing yet. Pick something to watch.</p>
                    <button
                      onClick={() => setShowContentPicker(true)}
                      className="bg-accent-teal text-white font-bold px-6 py-2.5 rounded-xl hover:opacity-90 transition-opacity flex items-center gap-2"
                    >
                      <span>🔍</span> Browse Content
                    </button>
                  </>
                ) : (
                  <p className="text-muted font-bold font-mono text-sm">
                    {roomId ? 'Waiting for host to select content...' : 'No stream available.'}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Next episode bar */}
          {type === 'tv' && (!roomId || isHost) && (
            <div className="mx-4 mt-3 p-3 rounded-lg bg-surface flex flex-wrap items-center justify-between gap-3">
              <label className="text-sm flex items-center gap-2">
                <input type="checkbox" checked={autoNext} onChange={e => { setAutoNext(e.target.checked); writePreference('auto-next', e.target.checked); }} />
                Auto-play next episode
              </label>
              {nextTvEpisode && <Link className="text-sm font-semibold text-primary" to={buildTvEpUrl(nextTvEpisode.season, nextTvEpisode.episode)}>
                Next: S{nextTvEpisode.season} E{nextTvEpisode.episode}{nextTvEpisode.name ? ' - ' + nextTvEpisode.name : ''} &rarr;
              </Link>}
            </div>
          )}
          {nextEp && (
            <div className="flex items-center justify-between px-4 py-2 bg-surface-raised border-b border-border">
              <span className="text-xs text-muted">Up next: Episode {nextEp.number}{nextEp.title ? ` — ${nextEp.title}` : ''}</span>
              <Link
                to={buildEpUrl(nextEp)}
                className="flex items-center gap-1.5 bg-accent-teal text-white px-4 py-1.5 rounded-lg font-bold text-sm hover:opacity-90 transition-opacity"
              >
                Next Episode <span>→</span>
              </Link>
            </div>
          )}

          {/* Notices */}
          {streamUrl && !isHls && !isDirect && (
            <div className="mx-4 mt-3 bg-amber-50 border border-amber-200 text-amber-800 text-xs px-3 py-2 rounded-lg font-medium flex items-center gap-2">
              <span>⚠️</span>
              <span>If the player is blank, disable your <strong>ad blocker</strong> for this site, or switch source above.</span>
            </div>
          )}
          {roomId && streamUrl && !isHls && !isDirect && (
            <div className="mx-4 mt-2 bg-blue-50 border border-blue-200 text-blue-700 text-xs px-3 py-2 rounded-lg font-medium flex items-center gap-2">
              <span>ℹ️</span>
              <span>Embed sources don't support automatic sync. Everyone sees the same content — just start at the same time.</span>
            </div>
          )}

          {/* Meta Area */}
          <div className="p-4 md:p-6 bg-surface">
            <div className="flex flex-col md:flex-row justify-between items-start gap-4 mb-3">
              <div>
                <h1 className="text-xl md:text-2xl font-bold text-primary mb-1">
                  {roomId ? roomData?.name : (contentDetails?.title || 'Unknown Video')}
                </h1>
                {roomId && (
                  <p className="text-secondary font-medium text-sm">
                    Now Watching: <span className="text-primary font-bold">{roomData?.contentTitle || 'Nothing selected'}</span>
                  </p>
                )}
              </div>
              {roomId && (
                <div className="flex gap-2 flex-shrink-0">
                  {isHost && (
                    <button onClick={() => setShowContentPicker(true)} className="bg-surface-raised border border-border hover:bg-page text-primary font-bold py-2 px-4 rounded-lg shadow-sm transition-colors flex items-center gap-2 text-sm">
                      <span>🎬</span> {streamUrl ? 'Change' : 'Select Content'}
                    </button>
                  )}
                  <button onClick={() => setShowInviteModal(true)} className="bg-surface-raised border border-border hover:bg-page text-primary font-bold py-2 px-4 rounded-lg shadow-sm transition-colors flex items-center gap-2 text-sm">
                    <span>🔗</span> Invite Friends
                  </button>
                </div>
              )}
            </div>
            {roomId && !isHost && (
              <div className="bg-amber-50 border border-amber-200 text-amber-800 text-sm px-4 py-3 rounded-lg font-medium shadow-sm max-w-2xl">
                You are a viewer. {(isHls || isDirect) ? 'The host controls playback in sync.' : 'Start playback at the same time as the host.'}
              </div>
            )}
          </div>
        </div>

        {/* Right: chat + episode list */}
        {hasSidebar && (
          <div className="w-full lg:w-80 xl:w-96 flex-shrink-0 flex flex-col gap-3 pb-6 lg:pb-0">

            {/* Mobile tab bar — only when BOTH sections exist */}
            {hasEpisodeSidebar && hasChatSidebar && (
              <div className="flex lg:hidden border-b border-border bg-surface">
                <button
                  onClick={() => setMobileTab('chat')}
                  className={`flex-1 py-3 text-sm font-bold transition-colors ${mobileTab === 'chat' ? 'text-accent-teal border-b-2 border-accent-teal' : 'text-muted'}`}
                >
                  Live Chat
                </button>
                <button
                  onClick={() => setMobileTab('episodes')}
                  className={`flex-1 py-3 text-sm font-bold transition-colors ${mobileTab === 'episodes' ? 'text-accent-teal border-b-2 border-accent-teal' : 'text-muted'}`}
                >
                  Episodes ({type === 'anime' ? animeEpisodes.length : tvEpisodes.length})
                </button>
              </div>
            )}

            {/* Chat (rooms only) — positioned first so it's side-by-side with video */}
            {hasChatSidebar && (
              <div
                className={`bg-surface border border-border lg:rounded-xl overflow-hidden flex-col flex-shrink-0 ${hasEpisodeSidebar && hasChatSidebar ? (mobileTab === 'chat' ? 'flex lg:flex' : 'hidden lg:flex') : 'flex'}`}
                style={{ height: hasEpisodeSidebar ? '60vh' : '70vh' }}
              >
                <ChatPanel roomId={roomId} socket={socketRef.current} user={user} />
              </div>
            )}

            {/* Episode list (anime + TV) */}
            {hasEpisodeSidebar && (
              <div
                className={`bg-surface border border-border lg:rounded-xl overflow-hidden flex flex-col ${hasEpisodeSidebar && hasChatSidebar ? (mobileTab === 'episodes' ? 'flex lg:flex' : 'hidden lg:flex') : 'flex'}`}
                style={{ maxHeight: hasChatSidebar ? undefined : 'calc(100vh - 160px)', height: hasChatSidebar ? '60vh' : undefined }}
              >
                {type === 'anime' ? (
                  <>
                    <div className="px-4 py-3 border-b border-border flex items-center justify-between flex-shrink-0 gap-2">
                      <span className="font-bold text-sm text-primary">Episodes</span>
                      <div className="flex items-center gap-2">
                        {user && animeEpisodes.length > 0 && (
                          <button
                            onClick={() => animeEpisodes.every(ep => watchedEps.has(ep.number)) ? markAllUnwatched() : markAllWatched(animeEpisodes)}
                            className="text-xs px-2 py-1 rounded border border-border hover:bg-surface-raised transition-colors text-muted"
                          >
                            {animeEpisodes.every(ep => watchedEps.has(ep.number)) ? 'Unwatch all' : 'Watch all'}
                          </button>
                        )}
                        <span className="text-xs text-muted">{animeEpisodes.length} eps</span>
                      </div>
                    </div>
                    <div ref={episodeListRef} className="overflow-y-auto scrollbar-themed flex-1">
                      {animeEpisodes.map(ep => {
                        const releaseDate = formatEpisodeDate(ep.airdate);
                        return <Link
                          key={ep.id}
                          to={buildEpUrl(ep)}
                          data-ep={ep.number}
                          onContextMenu={(e) => { e.preventDefault(); setEpMenu({ x: e.clientX, y: e.clientY, epNum: ep.number }); }}
                          className={`flex items-center gap-3 px-4 py-3 border-b border-border text-sm transition-colors hover:bg-surface-raised ${ep.number === epNum ? 'bg-accent-teal/10 border-l-4 border-l-accent-teal' : 'border-l-4 border-l-transparent'}`}
                        >
                          <span className={`font-bold w-7 text-right flex-shrink-0 text-xs ${ep.number === epNum ? 'text-accent-teal' : 'text-muted'}`}>{ep.number}</span>
                          <span className={`min-w-0 flex-1 flex items-baseline gap-1.5 ${ep.number === epNum ? 'text-primary font-semibold' : watchedEps.has(ep.number) ? 'text-muted' : 'text-secondary'}`}>
                            <span className="truncate min-w-0 flex-1">{ep.title || `Episode ${ep.number}`}</span>
                            {releaseDate && <span className="text-[11px] text-muted flex-shrink-0">({releaseDate})</span>}
                          </span>
                          {watchedEps.has(ep.number) && (
                            <svg className="w-3.5 h-3.5 text-green-500 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
                              <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
                            </svg>
                          )}
                          {ep.isFiller && <span className="text-xs bg-orange-100 text-orange-600 px-1 py-0.5 rounded flex-shrink-0">F</span>}
                        </Link>;
                      })}
                    </div>
                    {epMenu && (
                      <EpisodeContextMenu
                        x={epMenu.x}
                        y={epMenu.y}
                        epNum={epMenu.epNum}
                        isWatched={watchedEps.has(epMenu.epNum)}
                        onToggle={toggleWatched}
                        onClose={() => setEpMenu(null)}
                      />
                    )}
                  </>
                ) : (
                  <>
                    <div className="px-4 py-3 border-b border-border flex items-center justify-between flex-shrink-0 gap-2">
                      <span className="font-bold text-sm text-primary">Episodes</span>
                      {tvSeasonCount > 1 ? (
                        <select
                          value={parseInt(season || '1', 10)}
                          onChange={e => navigate(buildTvEpUrl(e.target.value, 1))}
                          className="text-xs bg-surface border border-border rounded px-2 py-1 text-secondary"
                        >
                          {Array.from({ length: tvSeasonCount }, (_, i) => i + 1).map(s => (
                            <option key={s} value={s}>Season {s}</option>
                          ))}
                        </select>
                      ) : (
                        <span className="text-xs text-muted">Season {parseInt(season || '1', 10)}</span>
                      )}
                    </div>
                    <div ref={episodeListRef} className="overflow-y-auto scrollbar-themed flex-1">
                      {tvEpisodes.map(ep => {
                        const isActive = ep.episode_number === parseInt(episode || '1', 10);
                        return (
                          <button
                            key={ep.id}
                            data-ep={ep.episode_number}
                            aria-current={isActive ? 'true' : undefined}
                            onClick={() => navigate(buildTvEpUrl(parseInt(season || '1', 10), ep.episode_number))}
                            className={`w-full flex items-center gap-3 px-4 py-3 border-b border-border text-sm transition-colors hover:bg-surface-raised text-left ${isActive ? 'bg-accent-teal/10 border-l-4 border-l-accent-teal' : 'border-l-4 border-l-transparent'}`}
                          >
                            <span className={`font-bold w-7 text-right flex-shrink-0 text-xs ${isActive ? 'text-accent-teal' : 'text-muted'}`}>{ep.episode_number}</span>
                            <span className={`truncate flex-1 ${isActive ? 'text-primary font-semibold' : 'text-secondary'}`}>
                              {ep.name || `Episode ${ep.episode_number}`}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {showInviteModal && <InviteModal inviteCode={roomData?.inviteCode} onClose={() => setShowInviteModal(false)} />}
      {showContentPicker && <RoomContentModal roomId={roomId} onClose={() => setShowContentPicker(false)} />}
    </div>
  );
}
