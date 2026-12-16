// At most two speculative segments plus the current playback request. Reuse
// HLS.js's transport so timeouts, CORS, and provider request headers stay intact.
export function createParallelHlsLoader(BaseLoader, getPlaylist) {
  const upcoming = new Map();
  const maxSegmentBytes = 16 * 1024 * 1024;
  let destroyed = false;

  const discard = (url, entry) => {
    upcoming.delete(url);
    entry.loader.abort();
    entry.loader.destroy();
  };

  function plan(context, config, transportConfig) {
    const details = getPlaylist(context.frag);
    const fragments = details?.fragments || [];
    const index = fragments.findIndex(frag => frag.sn === context.frag.sn && frag.cc === context.frag.cc);
    const next = !details?.live && !context.part && context.frag.type === 'main' && index >= 0
      ? fragments.slice(index + 1, index + 3).filter(frag => !frag.gap && frag.url && !frag.byteRangeEndOffset)
      : [];
    const wanted = new Set(next.map(frag => frag.url));
    for (const [url, entry] of upcoming) if (!wanted.has(url)) discard(url, entry);
    for (const frag of next) {
      if (destroyed || upcoming.has(frag.url)) continue;
      const url = frag.url;
      const loader = new BaseLoader(transportConfig);
      let settle;
      const entry = { loader, result: new Promise(resolve => { settle = resolve; }) };
      upcoming.set(url, entry);
      const fail = () => {
        if (upcoming.get(url) === entry) upcoming.delete(url);
        settle(null);
      };
      try {
        loader.load({ ...context, frag, url, part: null, rangeStart: 0, rangeEnd: 0, resetIV: false }, config, {
          onSuccess: (response, stats, _context, networkDetails) => {
            if (response.data.byteLength > maxSegmentBytes) {
              fail();
            } else {
              settle({ response, stats, networkDetails });
            }
          },
          onError: fail,
          onTimeout: fail,
          onAbort: fail,
        });
      } catch {
        fail();
        loader.destroy();
      }
    }
  }

  class ParallelLoader extends BaseLoader {
    constructor(config) {
      super(config);
      this.transportConfig = config;
      this.cancelled = false;
      this.prefetched = null;
    }

    load(context, config, callbacks) {
      const entry = !context.part && !context.rangeEnd && upcoming.get(context.url);
      upcoming.delete(context.url);
      if (!entry) {
        super.load(context, config, callbacks);
        if (!destroyed) plan(context, config, this.transportConfig);
        return;
      }
      this.context = context;
      this.callbacks = callbacks;
      this.prefetched = entry;
      // Keep the stats object HLS.js already assigned to the fragment in sync
      // with an in-flight prefetch, including its abort/progress monitoring.
      Object.assign(this.stats, entry.loader.stats);
      entry.loader.stats = this.stats;
      plan(context, config, this.transportConfig);
      entry.result.then(result => {
        if (this.cancelled || destroyed) return;
        this.prefetched = null;
        if (!result) {
          // Speculative failures are retried through normal playback recovery.
          entry.loader.destroy();
          this.stats.loading.start = 0;
          super.load(context, config, callbacks);
          return;
        }
        // Report the original network transfer time, not an instant cache hit,
        // so adaptive quality does not mistake cached data for unlimited speed.
        const shift = performance.now() - result.stats.loading.end;
        this.stats.loading = {
          start: result.stats.loading.start + shift,
          first: result.stats.loading.first + shift,
          end: result.stats.loading.end + shift,
        };
        callbacks.onProgress?.(this.stats, context, result.response.data, result.networkDetails);
        if (!this.cancelled) callbacks.onSuccess(result.response, this.stats, context, result.networkDetails);
        entry.loader.destroy();
      });
    }

    abort() {
      this.cancelled = true;
      if (this.prefetched) {
        this.prefetched.loader.abort();
        this.prefetched.loader.destroy();
        this.prefetched = null;
        this.stats.aborted = true;
      }
      super.abort();
    }

    destroy() {
      this.cancelled = true;
      if (this.prefetched) {
        this.prefetched.loader.abort();
        this.prefetched.loader.destroy();
        this.prefetched = null;
      }
      super.destroy();
    }
  }

  return {
    Loader: ParallelLoader,
    destroy() {
      destroyed = true;
      for (const [url, entry] of upcoming) discard(url, entry);
    },
  };
}
