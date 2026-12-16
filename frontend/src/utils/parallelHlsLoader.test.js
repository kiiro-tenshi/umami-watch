import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import Hls from 'hls.js';
import { createParallelHlsLoader } from './parallelHlsLoader';

function setup({ live = false, type = 'main', range = false } = {}) {
  const requests = [];
  class Transport {
    constructor() {
      this.stats = { loaded: 0, total: 0, aborted: false, loading: { start: 0, first: 0, end: 0 } };
      this.abort = vi.fn(this.abort.bind(this));
      this.destroy = vi.fn(this.destroy.bind(this));
    }
    abort() { this.stats.aborted = true; this.callbacks?.onAbort?.(); }
    destroy() {}
    load(context, config, callbacks) {
      this.context = context;
      this.callbacks = callbacks;
      this.stats.loading = { start: 100, first: 200, end: 0 };
      requests.push(this);
    }
    succeed() {
      this.stats.loading.end = 1100;
      this.stats.loaded = this.stats.total = 4;
      this.callbacks.onSuccess({ url: this.context.url, data: new ArrayBuffer(4), code: 200 }, this.stats, this.context, null);
    }
  }
  const fragments = Array.from({ length: 10 }, (_, sn) => ({
    sn, cc: 0, type, url: `https://worker.example/${sn}.ts`, byteRangeEndOffset: range ? 100 : 0,
  }));
  const queue = createParallelHlsLoader(Transport, () => ({ live, fragments }));
  const load = (sn, extra = {}) => {
    const loader = new queue.Loader({});
    const callbacks = { onSuccess: vi.fn(), onProgress: vi.fn(), onAbort: vi.fn() };
    loader.load({ url: fragments[sn].url, frag: fragments[sn], rangeEnd: range ? 100 : 0, ...extra }, {}, callbacks);
    return { loader, callbacks };
  };
  return { queue, requests, load, fragments };
}

describe('parallel HLS downloads', () => {
  it('works with the real HLS.js transport, including destruction from its success callback', async () => {
    const received = [];
    const server = createServer((request, response) => {
      received.push({ path: request.url, response });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const root = `http://127.0.0.1:${server.address().port}`;
    const fragments = [0, 1, 2].map(sn => ({ sn, cc: 0, type: 'main', url: `${root}/${sn}.ts` }));
    const queue = createParallelHlsLoader(Hls.DefaultConfig.loader, () => ({ live: false, fragments }));
    const config = { loadPolicy: Hls.DefaultConfig.fragLoadPolicy.default, timeout: 1000, maxRetry: 0, retryDelay: 0, maxRetryDelay: 0 };
    const load = sn => {
      const loader = new queue.Loader(Hls.DefaultConfig);
      const success = vi.fn(() => loader.destroy());
      const error = vi.fn();
      loader.load({ url: fragments[sn].url, frag: fragments[sn], responseType: 'arraybuffer', rangeStart: 0, rangeEnd: 0 }, config,
        { onSuccess: success, onError: error, onTimeout: error, onProgress: vi.fn() });
      return { success, error, loader };
    };
    const current = load(0);
    let next;
    try {
      // All three requests reach the server before any response is released.
      await waitFor(() => expect(received).toHaveLength(3));
      for (const { response } of received) {
        response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'video/mp2t' });
        response.end(Buffer.from([0x47, 1, 2, 3]));
      }
      await waitFor(() => expect(current.success).toHaveBeenCalledOnce());
      next = load(1);
      await waitFor(() => expect(next.success).toHaveBeenCalledOnce());
      expect(received.filter(request => request.path === '/1.ts')).toHaveLength(1);
      const [response, stats] = next.success.mock.calls[0];
      expect(response.data.byteLength).toBe(4);
      expect(stats.loaded).toBe(4);
      expect(stats.loading.end).toBeGreaterThanOrEqual(stats.loading.start);
      expect(next.error).not.toHaveBeenCalled();
    } finally {
      queue.destroy();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('downloads the current and next two segments concurrently and reuses an in-flight request', async () => {
    const { load, requests, queue } = setup();
    load(0);
    expect(requests.map(r => r.context.url)).toEqual([0, 1, 2].map(i => `https://worker.example/${i}.ts`));
    const next = load(1);
    expect(requests.filter(r => r.context.url.endsWith('/1.ts'))).toHaveLength(1);
    expect(requests).toHaveLength(4); // Current segment 1 plus upcoming 2 and 3.
    requests[1].succeed();
    await Promise.resolve();
    expect(next.callbacks.onSuccess).toHaveBeenCalledOnce();
    expect(next.callbacks.onProgress).toHaveBeenCalledOnce();
    expect(next.loader.stats.loading.end - next.loader.stats.loading.start).toBe(1000);
    queue.destroy();
  });

  it('reuses a completed segment without reporting instant-cache bandwidth', async () => {
    const { load, requests, queue } = setup();
    load(0);
    requests[1].succeed();
    const { loader, callbacks } = load(1);
    await Promise.resolve();
    expect(requests.filter(r => r.context.url.endsWith('/1.ts'))).toHaveLength(1);
    expect(callbacks.onSuccess).toHaveBeenCalledOnce();
    expect(loader.stats.loaded).toBe(4);
    expect(loader.stats.loading.first - loader.stats.loading.start).toBe(100);
    expect(loader.stats.loading.end - loader.stats.loading.start).toBe(1000);
    queue.destroy();
  });

  it('retries a failed in-flight prefetch using normal playback loading', async () => {
    const { load, requests, queue } = setup();
    load(0);
    const { callbacks } = load(1);
    requests[1].callbacks.onError();
    await Promise.resolve();
    const retries = requests.filter(r => r.context.url.endsWith('/1.ts'));
    expect(retries).toHaveLength(2);
    retries[1].succeed();
    expect(callbacks.onSuccess).toHaveBeenCalledOnce();
    queue.destroy();
  });

  it('cancels obsolete prefetches after a seek and all queued requests on cleanup', () => {
    const { load, requests, queue } = setup();
    load(0);
    load(6);
    expect(requests[1].abort).toHaveBeenCalledOnce();
    expect(requests[2].abort).toHaveBeenCalledOnce();
    expect(requests.slice(-2).map(r => r.context.frag.sn)).toEqual([7, 8]);
    queue.destroy();
    expect(requests.at(-1).abort).toHaveBeenCalledOnce();
    expect(requests.at(-2).abort).toHaveBeenCalledOnce();
  });

  it('does not deliver a consumed prefetch after playback aborts', async () => {
    const { load, requests, queue } = setup();
    load(0);
    const { loader, callbacks } = load(1);
    loader.abort();
    await Promise.resolve();
    expect(requests[1].abort).toHaveBeenCalledOnce();
    expect(callbacks.onSuccess).not.toHaveBeenCalled();
    queue.destroy();
  });

  it.each([{ live: true }, { type: 'audio' }, { range: true }])('uses normal loading for %j', options => {
    const { load, requests, queue } = setup(options);
    load(0);
    expect(requests).toHaveLength(1);
    queue.destroy();
  });
});
