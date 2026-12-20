import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: { uid: 'viewer' },
  socket: { socketRef: { current: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }, connected: false },
  player: null,
  options: null,
  durationAtReady: 1000,
  streamError: null,
  streamRetry: null,
  resolveAnimeStream: vi.fn(),
  getDoc: vi.fn(),
  setDoc: vi.fn(async () => {}),
}));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ user: mocks.user }) }));
vi.mock('../hooks/useSocket', () => ({ useSocket: () => mocks.socket }));
vi.mock('../hooks/useWatchedEps', () => ({ useWatchedEps: () => ({ watchedEps: new Set(), updateWatched: () => {} }) }));
vi.mock('../firebase', () => ({ db: {}, auth: { currentUser: { getIdToken: async () => 'token' } } }));
vi.mock('firebase/firestore', () => ({
  doc: (...parts) => parts.slice(1).join('/'), getDoc: mocks.getDoc, setDoc: mocks.setDoc, serverTimestamp: () => 'timestamp',
}));
vi.mock('../api/tmdb', () => ({
  getMovieDetail: async () => ({ title: 'Movie', poster_path: '/poster' }),
  getTVDetail: async () => ({ name: 'Series', number_of_seasons: 2, poster_path: '/poster' }),
  getTVSeason: async () => ({ episodes: [1, 2].map(number => ({ episode_number: number, name: `Episode ${number}`, air_date: '2020-01-01' })) }),
}));
vi.mock('../api/movieStreams', () => ({
  resolveMovieStream: async ({ season, episode }) => {
    const source = { url: `https://example.test/${season}/${episode}.m3u8`, type: 'hls', tracks: [] };
    return { source, sources: [source], cancel: () => {} };
  },
}));
vi.mock('../api/kitsu', () => ({
  getAnimeKitsuInfo: async () => ({ title: { english: 'Anime' } }),
  getKitsuEpisodes: async () => [1, 2].map(number => ({ id: number, number, title: `Episode ${number}` })),
}));
vi.mock('../api/animeStreams', () => ({ resolveAnimeStream: mocks.resolveAnimeStream }));
vi.mock('../components/VideoPlayer', async () => {
  const { useEffect } = await import('react');
  return { default: ({ onReady, onError, onRetry, options }) => {
    mocks.options = options;
    mocks.streamError = onError;
    mocks.streamRetry = onRetry;
    useEffect(() => {
      const handlers = new Map();
      let position = 0;
      const player = {
        get currentTime() { return position; },
        set currentTime(value) { if (this.duration) position = value; },
        duration: mocks.durationAtReady, paused: true,
        play: vi.fn(async () => { player.paused = false; }),
        pause: vi.fn(() => { player.paused = true; }),
        on: (name, fn) => handlers.set(name, [...(handlers.get(name) || []), fn]),
        fire: name => handlers.get(name)?.forEach(fn => fn()),
      };
      mocks.player = player;
      onReady(player);
    }, [options.sources[0]?.src]);
    return <div data-testid="player" />;
  } };
});

import WatchPage from './WatchPage';
function Location() { return <output data-testid="location">{useLocation().search}</output>; }
function open(url = '/watch?type=tv&tmdbId=7&season=1&episode=1') {
  return render(<MemoryRouter initialEntries={[url]}><WatchPage /><Location /></MemoryRouter>);
}

describe('watch-page playback features', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocks.player = null;
    mocks.durationAtReady = 1000;
    mocks.socket.connected = false;
    mocks.getDoc.mockResolvedValue({ exists: () => false });
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('auto-plays the next season and saves the completed episode', async () => {
    open('/watch?type=tv&tmdbId=7&season=1&episode=2');
    await screen.findByTestId('player');
    await screen.findByRole('link', { name: /Next: S2 E1/ });
    act(() => { mocks.player.currentTime = 1000; mocks.player.fire('ended'); });
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('season=2&episode=1'));
    await screen.findByTestId('player');
    expect(mocks.options.autoplay).toBe(true);
    expect(mocks.setDoc).toHaveBeenCalledWith('users/viewer/history/tv_7', expect.objectContaining({ episodeNum: '2', position: 1000 }), { merge: true });
  });

  it('persists auto-next off and stays on the current episode when ended', async () => {
    const user = userEvent.setup();
    open();
    await screen.findByTestId('player');
    await user.click(screen.getByRole('checkbox', { name: 'Auto-play next episode' }));
    act(() => mocks.player.fire('ended'));
    expect(screen.getByTestId('location').textContent).toContain('season=1&episode=1');
    expect(JSON.parse(localStorage.getItem('umami-auto-next'))).toBe(false);
  });

  it('resumes a movie and saves its position on pause', async () => {
    mocks.getDoc.mockResolvedValue({ exists: () => true, data: () => ({ contentType: 'movie', position: 300, duration: 1000 }) });
    open('/watch?type=movie&tmdbId=7');
    await waitFor(() => expect(mocks.player?.currentTime).toBe(300));
    act(() => { mocks.player.currentTime = 420; mocks.player.fire('pause'); });
    expect(mocks.setDoc).toHaveBeenCalledWith('users/viewer/history/movie_7', expect.objectContaining({ position: 420 }), { merge: true });
  });

  it('restores a stalled stream after metadata arrives, preserving its play state', async () => {
    open('/watch?type=movie&tmdbId=7');
    await screen.findByTestId('player');
    const original = mocks.player;
    original.currentTime = 420;
    original.paused = false;
    mocks.durationAtReady = 0;
    act(() => expect(mocks.streamError()).toBe(true));
    await waitFor(() => expect(mocks.player).not.toBe(original));
    const replacement = mocks.player;
    expect(replacement.currentTime).toBe(0);
    expect(replacement.play).not.toHaveBeenCalled();
    act(() => { replacement.duration = 1000; replacement.fire('loadedmetadata'); });
    expect(replacement.currentTime).toBe(420);
    expect(replacement.play).toHaveBeenCalledOnce();
    act(() => { replacement.currentTime = 430; replacement.fire('canplay'); });
    expect(replacement.currentTime).toBe(430);
  });

  it('retains the recovery position across another failed startup and ignores old players', async () => {
    open('/watch?type=movie&tmdbId=7');
    await screen.findByTestId('player');
    mocks.player.currentTime = 300;
    mocks.durationAtReady = 0;
    act(() => mocks.streamError());
    const failedReplacement = mocks.player;
    // A second failed startup reaches the terminal error; manual retry must
    // retain the position from before the first replacement was mounted.
    act(() => expect(mocks.streamError()).toBe(false));
    act(() => mocks.streamRetry());
    const replacement = mocks.player;
    expect(replacement).not.toBe(failedReplacement);
    act(() => { failedReplacement.duration = 1000; failedReplacement.fire('loadedmetadata'); });
    expect(failedReplacement.currentTime).toBe(0);
    act(() => { replacement.duration = 1000; replacement.fire('loadedmetadata'); });
    expect(replacement.currentTime).toBe(300);
    expect(replacement.play).not.toHaveBeenCalled();
  });

  it('keeps chat usable while a host switches anime episodes', async () => {
    const user = userEvent.setup();
    mocks.socket.connected = true;
    vi.stubGlobal('fetch', vi.fn(async url => ({
      ok: true,
      json: async () => url.endsWith('/messages') ? [] : { members: ['viewer'], hostId: 'viewer', name: 'Anime Party' },
    })));
    const animeStream = episode => {
      const source = { url: `https://example.test/anime/${episode}.m3u8`, type: 'hls', tracks: [] };
      return { source, sources: [source], cancel: () => {} };
    };
    let resolveNextEpisode;
    const nextEpisodeStream = new Promise(resolve => { resolveNextEpisode = resolve; });
    mocks.resolveAnimeStream.mockResolvedValueOnce(animeStream(1)).mockReturnValueOnce(nextEpisodeStream);

    open('/watch?roomId=party&type=anime&kitsuId=7&epNum=1');
    const playerArea = (await screen.findByTestId('player')).parentElement;
    const chat = screen.getByPlaceholderText('Type a message...');
    await act(async () => {
      await user.type(chat, 'Ready');
      await user.click(screen.getByRole('link', { name: /Next Episode/ }));
    });

    expect(playerArea).toContainElement(screen.getByText('Loading...'));
    expect(screen.getByRole('heading', { name: 'Anime Party' })).toBeVisible();
    expect(chat).toBeVisible();
    expect(chat).toHaveValue('Ready');
    await act(async () => { await user.type(chat, ' for episode two{Enter}'); });
    expect(mocks.socket.socketRef.current.emit).toHaveBeenCalledWith('chat:message', {
      type: 'text', text: 'Ready for episode two',
    });

    await act(async () => { resolveNextEpisode(animeStream(2)); });
    expect(playerArea).toContainElement(await screen.findByTestId('player'));
    expect(mocks.options.sources[0].src).toBe('https://example.test/anime/2.m3u8');
  });

  it('holds watch-party sync until the replacement stream has metadata', async () => {
    mocks.socket.connected = true;
    vi.stubGlobal('fetch', vi.fn(async url => ({ ok: true, json: async () => url.endsWith('/messages') ? [] : ({
      members: ['viewer'], hostId: 'host', contentTitle: 'Episode',
      streamUrl: 'https://example.test/first.m3u8', streamType: 'hls',
    }) })));
    open('/watch?roomId=party');
    await screen.findByTestId('player');
    await waitFor(() => expect(mocks.socket.socketRef.current.on).toHaveBeenCalledWith('room:content-updated', expect.any(Function)));
    const updateRoom = mocks.socket.socketRef.current.on.mock.calls.find(([name]) => name === 'room:content-updated')[1];
    mocks.durationAtReady = 0;
    act(() => updateRoom({
      streamUrl: 'https://example.test/backup.m3u8', streamType: 'hls',
      playback: { position: 480, playing: true },
    }));
    const replacement = mocks.player;
    expect(replacement.currentTime).toBe(0);
    expect(replacement.play).not.toHaveBeenCalled();
    act(() => { replacement.duration = 1000; replacement.fire('loadedmetadata'); });
    expect(replacement.currentTime).toBe(480);
    expect(replacement.play).toHaveBeenCalledOnce();
  });
});
