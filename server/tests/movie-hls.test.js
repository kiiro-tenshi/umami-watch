import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../../cloudflare-worker/hls-proxy.js';

afterEach(() => vi.unstubAllGlobals());

describe('movie HLS at the Worker', () => {
  it('streams mislabeled encrypted audio without losing prefix or trailing bytes', async () => {
    const prefix = new Uint8Array(600).fill(154);
    const tail = new Uint8Array([0, 1, 2, 255]);
    const body = new ReadableStream({ start(c) { c.enqueue(prefix); c.enqueue(tail); c.close(); } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'text/html' } })));
    vi.stubGlobal('caches', { default: { match: vi.fn(), put: vi.fn() } });
    const response = await worker.fetch(new Request('https://worker.example/?url=https://cdn.example/hls/audio/0001.html'), {}, { waitUntil: vi.fn() });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([...prefix, ...tail]));
  });

  it.each(['<!DOCTYPE html><html>Blocked</html>', '<html>Accès refusé</html>', 'Access denied'])('still rejects an actual block response: %s', async body => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'text/html' } })));
    const cache = { match: vi.fn(), put: vi.fn() };
    vi.stubGlobal('caches', { default: cache });
    const response = await worker.fetch(new Request('https://worker.example/?url=https://cdn.example/hls/audio/0001.html'), {}, { waitUntil: vi.fn() });
    expect(response.status).toBe(530);
    expect(cache.put).not.toHaveBeenCalled();
  });
  it.each(['/movie/550', '/tv/108978/1/1'])('resolves %s with VidZee and rewrites every media URI', async path => {
    vi.stubGlobal('caches', { default: { match: vi.fn(), put: vi.fn() } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ url: 'https://cdn.example/movie/index.m3u8', headers: {} }))
      .mockResolvedValueOnce(new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:10,\nsegment.ts\n'));
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request('https://worker.example/?embed=' + encodeURIComponent('https://player.vidzee.wtf' + path)), {}, { waitUntil: vi.fn() });
    expect(response.status).toBe(200);
    expect(fetchMock.mock.calls[0][0]).toBe('https://core.vidzee.wtf/streams' + path + '?s=dcloud&e=0');
    expect(fetchMock.mock.calls[1][1].headers.Referer).toBe('https://player.vidzee.wtf/');
    const text = await response.text();
    expect(text).toContain('https://worker.example/?url=' + encodeURIComponent('https://cdn.example/movie/segment.ts'));
    expect(text).toContain(encodeURIComponent('https://cdn.example/movie/key.bin'));
  });

  it.each([
    {}, { c: 'encrypted-result' }, { url: 'http://cdn.example/master.m3u8' },
    { url: 'https://cdn.example/player.html' },
    { url: 'https://cdn.example/master.m3u8', headers: { Authorization: 'unsupported' } },
  ])('rejects unusable provider responses without fetching media', async data => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json(data));
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request('https://worker.example/?embed=https://player.vidzee.wtf/movie/550'), {}, {});
    expect(response.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('probes the resolver, manifest, and media segment from the Worker', async () => {
    vi.stubGlobal('caches', { default: { match: vi.fn(), put: vi.fn() } });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ url: 'https://cdn.example/index.m3u8' }))
      .mockResolvedValueOnce(new Response('#EXTM3U\n#EXTINF:10,\nsegment.ts\n'))
      .mockResolvedValueOnce(new Response(new Uint8Array([0x47, 0, 0, 0]), { headers: { 'content-type': 'video/mp2t' } })));
    const response = await worker.fetch(new Request('https://worker.example/?embed=https://player.vidzee.wtf/tv/108978/1/1&probe=1'), {}, { waitUntil: vi.fn() });
    expect(await response.json()).toEqual({ available: true });
  });

  it('does not advertise a stream whose media endpoint returns an image placeholder', async () => {
    const cache = { match: vi.fn(), put: vi.fn() };
    vi.stubGlobal('caches', { default: cache });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ url: 'https://cdn.example/index.m3u8' }))
      .mockResolvedValueOnce(new Response('#EXTM3U\n#EXTINF:10,\nsegment.ts\n'))
      .mockResolvedValueOnce(new Response(new Uint8Array(70), { headers: { 'content-type': 'image/png' } })));
    const response = await worker.fetch(new Request('https://worker.example/?embed=https://player.vidzee.wtf/movie/550&probe=1'), {}, { waitUntil: vi.fn() });
    expect(await response.json()).toEqual({ available: false });
    expect(cache.put).not.toHaveBeenCalled();
  });

  it.each([
    ['/movie/557', 'filxer', '?type=movie&tmdbId=557'],
    ['/tv/1396/1/1', 'catflix', '?type=tv&tmdbId=1396&season=1&episode=1'],
  ])('resolves and serves only HLS for Reya %s', async (path, server, query) => {
    const entries = new Map();
    const cache = {
      match: vi.fn(async key => entries.get(key)?.clone()),
      put: vi.fn(async (key, value) => entries.set(key, value)),
    };
    vi.stubGlobal('caches', { default: cache });
    const wrapped = new Uint8Array(640);
    wrapped.set([137, 80, 78, 71, 13, 10, 26, 10]);
    wrapped.set([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130], 58);
    for (const start of [70, 258, 446, 634]) wrapped[start] = 0x47;
    wrapped[639] = 123;
    const media = () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(wrapped.subarray(0, 60));
        controller.enqueue(wrapped.subarray(60, 509));
        controller.enqueue(wrapped.subarray(509));
        controller.close();
      },
    }), { headers: { 'Content-Type': 'image/png', 'Content-Length': String(wrapped.length) } });
    const playlist = () => new Response('#EXTM3U\n#EXTINF:10,\nsegment.png\n');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ streams: [
        { server, type: 'mp4', url: 'https://cdn.example/video.mp4' },
        { server, type: 'hls', url: 'https://cdn.example/show.m3u8', headers: { Referer: 'https://ref.example/' } },
      ] }))
      .mockResolvedValueOnce(playlist())
      .mockResolvedValueOnce(media())
      .mockResolvedValueOnce(playlist())
      .mockResolvedValueOnce(media());
    vi.stubGlobal('fetch', fetchMock);

    const entry = 'https://worker.example/?embed=' + encodeURIComponent('https://vidnst.reyamika.eu.cc' + path);
    const ctx = { waitUntil: vi.fn() };
    const probe = await worker.fetch(new Request(entry + '&probe=1'), {}, ctx);
    expect(await probe.json()).toEqual({ available: true });
    expect(fetchMock.mock.calls[0][0]).toBe('https://vidnst.reyamika.eu.cc/api/stream' + query);
    expect(fetchMock.mock.calls[2][1].headers.Referer).toBe('https://ref.example/');

    const manifest = await worker.fetch(new Request(entry), {}, ctx);
    expect(manifest.status).toBe(200);
    const segmentUrl = (await manifest.text()).split('\n').find(line => line.startsWith('https://'));
    expect(new URL(segmentUrl).searchParams.get('reya')).toBe('1');
    const response = await worker.fetch(new Request(segmentUrl), {}, ctx);
    expect(response.headers.get('Content-Type')).toBe('video/mp2t');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(wrapped.subarray(70));
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});
