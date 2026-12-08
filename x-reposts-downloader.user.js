// ==UserScript==
// @name         X Reposts Media Downloader
// @namespace    local.twitter-download
// @version      1.5.0
// @description  Download original-quality photos and videos from the latest N reposts (or a range such as the 11th–20th) on an X profile's Reposts tab. Runs entirely in your browser; no external service.
// @match        https://x.com/*
// @match        https://twitter.com/*
// @grant        GM_download
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      pbs.twimg.com
// @connect      video.twimg.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

// X's web app keeps each loaded timeline in its Redux store. This script reads the
// Reposts timeline from that store (asking X's own loader for more pages when needed,
// which also works while the tab is hidden), takes the requested reposts (the newest N,
// or the A-th to B-th newest) and saves every photo (original size) and the
// highest-bitrate MP4 of every video or GIF with GM_download. It only talks to X.

(function () {
  'use strict';

  const REPOSTS_PATH = /^\/([A-Za-z0-9_]{1,15})\/reposts\/?$/;
  const LABEL = '⬇ Download reposts media';
  // When X stops sending reposts (usually rate limiting), wait this long and ask again; give up
  // after this many waits in a row bring nothing new (X's rate-limit windows are 15 minutes).
  const RETRY_WAIT_MIN = 5;
  const MAX_EMPTY_WAITS = 3;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // Firefox runs userscripts in a sandbox; wrappedJSObject reaches the page's own objects.
  const unwrap = (obj) => (obj && obj.wrappedJSObject) || obj;

  let button = null;
  let busy = false;

  function setLabel(text) {
    if (button) button.textContent = text;
  }

  function getStore() {
    const nodes = document.querySelectorAll('article[data-testid="tweet"], [data-testid="primaryColumn"]');
    for (const node of nodes) {
      const el = unwrap(node);
      const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
      for (let fiber = key && el[key]; fiber; fiber = fiber.return) {
        const store = fiber.memoizedProps && fiber.memoizedProps.store;
        if (store && typeof store.getState === 'function') return store;
      }
    }
    return null;
  }

  function findTimeline(state, handle) {
    const users = state.entities.users.entities;
    const uid = Object.keys(users).find(
      (id) => String(users[id]?.screen_name).toLowerCase() === handle.toLowerCase());
    const keys = Object.keys(state.urt).filter((k) => k.endsWith('-reposts'));
    const key = uid ? keys.find((k) => k.includes(`-${uid}-`)) : keys.length === 1 ? keys[0] : undefined;
    return key ? state.urt[key] : null;
  }

  function repostEntries(timeline) {
    const out = [];
    for (let i = 0; i < timeline.entries.length; i++) {
      const e = timeline.entries[i];
      if (e.type === 'tweet' && e.content?.id && !e.content.promotedMetadata) out.push(e);
    }
    return out;
  }

  // Tweet IDs are snowflakes: the high bits hold milliseconds since 2010-11-04 01:42:54.657 UTC.
  function idToStamp(id) {
    const ms = Number((BigInt(id) >> 22n) + 1288834974657n);
    return new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  }

  function bestMp4(media) {
    let best = null;
    const variants = media.video_info?.variants || [];
    for (let i = 0; i < variants.length; i++) {
      const v = variants[i];
      if (v.content_type === 'video/mp4' && (!best || (v.bitrate || 0) > (best.bitrate || 0))) best = v;
    }
    return best ? String(best.url) : null;
  }

  function collectFiles(state, entries, prefix) {
    const tweets = state.entities.tweets.entities;
    const users = state.entities.users.entities;
    const files = [];
    const skipped = [];
    for (const entry of entries) {
      const repostId = String(entry.content.id);
      const origId = String(entry.content.retweetedStatusId || tweets[repostId]?.retweeted_status || repostId);
      const tweet = tweets[origId];
      const media = tweet?.extended_entities?.media;
      const link = `https://x.com/i/status/${origId}`;
      if (!media?.length) {
        skipped.push(link);
        continue;
      }
      const author = users[String(tweet.user)]?.screen_name || 'unknown';
      // File names start with the repost time, so they sort newest-last and stay stable across runs.
      const base = `${prefix}${idToStamp(repostId)}_${author}_${origId}_`;
      for (let i = 0; i < media.length; i++) {
        const m = media[i];
        if (m.type === 'photo') {
          const [, id, ext] = String(m.media_url_https).match(/\/media\/([^./?]+)\.(\w+)/) || [];
          if (id) files.push({ kind: 'photo', name: `${base}${i + 1}.${ext}`, url: `https://pbs.twimg.com/media/${id}?format=${ext}&name=orig` });
        } else {
          const url = bestMp4(m);
          if (url) files.push({ kind: 'video', name: `${base}${i + 1}.mp4`, url });
          else skipped.push(`${link} (stream-only video)`);
        }
      }
    }
    return { files, skipped };
  }

  // fetchBottom() on the timeline container is the action X's infinite scroll calls to load the
  // next page. Calling it directly also works while the tab is hidden, when scrolling does nothing.
  function findLoader() {
    const node = document.querySelector('article[data-testid="tweet"]');
    const el = node && unwrap(node);
    const key = el && Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    for (let fiber = key && el[key]; fiber; fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (props && typeof props.fetchBottom === 'function') return props;
    }
    return null;
  }

  // X's bottom cursor is Thrift binary, base64url: {1: {1: i64 sort position, 2: i64 (oldest repost
  // ID - 1), 3: i32 2 (= Bottom)}}.
  function makeBottomCursor(sortBase, maxId) {
    const dv = new DataView(new ArrayBuffer(34));
    [0x0c, 0, 1, 0x0a, 0, 1].forEach((b, i) => dv.setUint8(i, b));
    dv.setBigInt64(6, sortBase);
    [0x0a, 0, 2].forEach((b, i) => dv.setUint8(14 + i, b));
    dv.setBigInt64(17, maxId);
    [0x08, 0, 3].forEach((b, i) => dv.setUint8(25 + i, b));
    dv.setInt32(28, 2); // bytes 32 and 33 stay 0: end of both structs
    let s = '';
    new Uint8Array(dv.buffer).forEach((b) => { s += String.fromCharCode(b); });
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // Sometimes X sends a page without a next-page cursor, and its loader then keeps re-requesting the
  // previous page. Build the missing cursor from the oldest repost loaded and append it, so the next
  // fetchBottom() asks for the reposts after it.
  function ensureBottomCursor(tl) {
    const entries = tl.entries;
    const last = entries[entries.length - 1];
    if (!last || last.type !== 'tweet') return;
    let template = null;
    for (let i = entries.length - 1; i >= 0 && !template; i--) {
      if (entries[i].type === 'timelineCursor' && entries[i].content?.cursorType === 'Bottom') template = entries[i];
    }
    if (!template) return;
    const sort = BigInt(String(last.sortIndex));
    const page = unwrap(window);
    const entry = page.JSON.parse(page.JSON.stringify(template)); // made by the page, so X can read it
    entry.entryId = `cursor-bottom-${sort - 1n}`;
    entry.sortIndex = String(sort - 1n);
    entry.content.value = makeBottomCursor(sort - 3n, BigInt(String(last.content.id)) - 1n);
    entries.push(entry);
  }

  // Load pages until the store holds at least n reposts or X stops returning new ones.
  async function loadReposts(timeline, n) {
    const startY = window.scrollY;
    let last = -1;
    let stalls = 0;
    try {
      for (;;) {
        const tl = timeline();
        const have = repostEntries(tl).length;
        setLabel(`Loading reposts ${Math.min(have, n)}/${n}…`);
        if (have >= n) return;
        if (have === last) {
          if (++stalls >= 3) return;
        } else {
          last = have;
          stalls = 0;
        }
        // X's server sometimes declares the timeline finished long before it is (seen after 60 and
        // 180 reposts), and X then refuses to load more. The next page still loads, so clear that
        // flag; the real end is when pages stop bringing new reposts.
        if (tl.terminatedStatus?.atBottom) tl.terminatedStatus.atBottom = false;
        ensureBottomCursor(tl);
        const loader = findLoader();
        if (loader) loader.fetchBottom();
        else window.scrollTo(0, document.documentElement.scrollHeight); // fallback if X renames it
        // Wait up to ~10 s for the page (hidden tabs run timers at most once a second, so longer there).
        for (let i = 0; i < 20 && repostEntries(timeline()).length === have; i++) await sleep(500);
      }
    } finally {
      window.scrollTo(0, startY);
    }
  }

  function download(file) {
    return new Promise((resolve, reject) => {
      GM_download({
        url: file.url,
        name: file.name,
        saveAs: false,
        conflictAction: 'overwrite',
        onload: () => resolve(),
        onerror: (err) => reject(new Error((err && err.error) || 'download failed')),
        ontimeout: () => reject(new Error('timed out')),
      });
    });
  }

  async function saveReposts(state, entries, prefix, tally, label) {
    const { files, skipped } = collectFiles(state, entries, prefix);
    tally.skipped.push(...skipped);
    for (let i = 0; i < files.length; i++) {
      setLabel(`Saving reposts ${label}: file ${i + 1}/${files.length}…`);
      try {
        await download(files[i]);
      } catch (err) {
        tally.failed.push(`${files[i].name}: ${err.message}`);
      }
    }
    tally.files += files.length;
    tally.photos += files.filter((f) => f.kind === 'photo').length;
  }

  async function waitMinutes(minutes, reason) {
    const until = Date.now() + minutes * 60000;
    while (Date.now() < until) {
      const s = Math.ceil((until - Date.now()) / 1000);
      setLabel(`${reason}; retrying in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
      await sleep(1000);
    }
  }

  // "10" means reposts 1–10 (1 = newest); "11-20" continues from the 11th newest to the 20th.
  function parseRange(text) {
    const m = String(text).trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) return null;
    const start = m[2] ? Number(m[1]) : 1;
    const end = Number(m[2] || m[1]);
    return start >= 1 && end >= start ? { start, end } : null;
  }

  async function run() {
    if (busy) return;
    const match = location.pathname.match(REPOSTS_PATH);
    if (!match) {
      alert("Open a profile's Reposts tab first (x.com/<user>/reposts).");
      return;
    }
    const handle = match[1];
    const mode = GM_info.downloadMode || 'native';
    if (mode === 'disabled') {
      alert('Downloads are disabled in Tampermonkey: Settings → Downloads → Download Mode.');
      return;
    }
    const answer = prompt(
      'Which reposts? Enter N for the latest N, or A-B to start from the A-th newest (e.g. 11-20).',
      GM_getValue('range', '10'));
    if (answer === null) return;
    const range = parseRange(answer);
    if (!range) {
      alert('Enter a number like 10, or a range like 11-20.');
      return;
    }
    GM_setValue('range', answer.trim());

    busy = true;
    try {
      const store = getStore();
      if (!store) throw new Error("could not read X's page data. Wait for the timeline to load, then try again.");
      const timeline = () => {
        const tl = findTimeline(store.getState(), handle);
        if (!tl) throw new Error('the Reposts timeline is not loaded yet. Wait for it to appear, then try again.');
        return tl;
      };
      // Only Tampermonkey's "Browser API" download mode can save into a subfolder.
      const prefix = `${handle}_reposts${mode === 'browser' ? '/' : '_'}`;
      const tally = { files: 0, photos: 0, failed: [], skipped: [] };
      let next = range.start; // position of the next repost to save
      let loadedCount = 0;
      // Work in batches: load as far as X allows, save those reposts, and when X stops sending,
      // wait and ask for the same next page again. Staying on the page (no reload) means the
      // reposts already loaded never have to be fetched again.
      for (let emptyWaits = 0; ;) {
        await loadReposts(timeline, range.end);
        const loaded = repostEntries(timeline());
        loadedCount = loaded.length;
        const upTo = Math.min(loadedCount, range.end);
        if (upTo >= next) {
          await saveReposts(store.getState(), loaded.slice(next - 1, upTo), prefix, tally, `${next}–${upTo}`);
          next = upTo + 1;
          emptyWaits = 0;
        }
        if (next > range.end || emptyWaits >= MAX_EMPTY_WAITS) break;
        emptyWaits++;
        await waitMinutes(RETRY_WAIT_MIN, `X stopped at #${loadedCount}`);
      }
      const photos = tally.photos;
      const report = [];
      if (next > range.start) {
        report.push(`Reposts ${range.start}–${next - 1}: saved ${tally.files - tally.failed.length} of ${tally.files} ` +
          `files (${photos} photos, ${tally.files - photos} videos/GIFs).`);
      }
      if (next <= range.end) {
        report.push(`Stopped after repost #${loadedCount}: X sent nothing new for ` +
          `${MAX_EMPTY_WAITS * RETRY_WAIT_MIN} minutes, so that is probably all of them. ` +
          `To try again later, reload and continue with ${next}-${range.end}.`);
      }
      if (tally.skipped.length) report.push(`No downloadable media:\n${tally.skipped.join('\n')}`);
      if (tally.failed.length) {
        report.push(`Failed:\n${tally.failed.join('\n')}\n\nIn Tampermonkey's settings (Config mode: Advanced → Downloads), ` +
          'set Download Mode to "Browser API" and make sure jpg, png and mp4 are whitelisted.');
      }
      alert(report.join('\n\n'));
    } catch (err) {
      alert(`Reposts downloader: ${err.message}`);
    } finally {
      busy = false;
      setLabel(LABEL);
    }
  }

  function syncButton() {
    const show = REPOSTS_PATH.test(location.pathname);
    if (show && !button) {
      button = document.createElement('button');
      button.textContent = LABEL;
      button.style.cssText =
        'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:2147483647;' +
        'padding:10px 18px;border:0;border-radius:9999px;background:#1d9bf0;color:#fff;' +
        'font:600 15px system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.35)';
      button.addEventListener('click', run);
      document.body.appendChild(button);
    }
    if (button) button.style.display = show ? '' : 'none';
  }

  GM_registerMenuCommand('Download reposts media…', run);
  setInterval(syncButton, 1000);
  syncButton();
})();
