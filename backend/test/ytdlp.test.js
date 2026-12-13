const { test, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { runYtDlp, setForceIpv4 } = require('../src/services/ytdlp');

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Write a throwaway executable that mimics a yt-dlp invocation and return its path.
function fakeBin(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-fake-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'fake-yt-dlp.sh');
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
}

// Re-require ytdlp.js (which reads env at load time) under `env`, run `fn` against
// the fresh module, then restore the env and module cache regardless of outcome.
const YTDLP_MODULE = require.resolve('../src/services/ytdlp');
async function withFreshYtDlp(env, fn) {
  const original = { ...process.env };
  Object.assign(process.env, env);
  delete require.cache[YTDLP_MODULE];
  try {
    return await fn(require('../src/services/ytdlp'));
  } finally {
    for (const key of Object.keys(env)) {
      if (key in original) process.env[key] = original[key];
      else delete process.env[key];
    }
    delete require.cache[YTDLP_MODULE];
  }
}

// Regression for the "Downloaded file not found" bug on slow downloads:
// yt-dlp was spawned with a default 2-minute timeout that also applied to the
// download subprocess. When a real download outran it, the process was killed
// by the timeout signal (exit code === null), and the close handler treated that
// signal-kill as SUCCESS — so the caller went on to look for a finished file
// that was never written. A killed subprocess must reject, never resolve.
test('runYtDlp rejects when the subprocess is killed by the spawn timeout', async () => {
  // `exec` so the shell becomes sleep — the timeout signal then kills the leaf
  // process directly (no orphaned child holding the stdout pipe open).
  const bin = fakeBin('exec sleep 10'); // outruns the timeout below, produces no output
  await assert.rejects(
    () => runYtDlp(['--dump-json'], { binary: bin, timeout: 300 }),
    /terminated|SIGTERM|timed out/i,
    'a timeout-killed download must surface as an error, not resolve as success',
  );
});

test('runYtDlp resolves when the subprocess exits 0', async () => {
  const bin = fakeBin('echo ok; exit 0');
  const { stdout } = await runYtDlp(['--version'], { binary: bin, timeout: 5000 });
  assert.match(stdout, /ok/);
});

test('runYtDlp rejects when the subprocess exits non-zero', async () => {
  const bin = fakeBin('echo "boom" 1>&2; exit 1');
  await assert.rejects(
    () => runYtDlp(['--bad'], { binary: bin, timeout: 5000 }),
    /exited with code 1/i,
  );
});

// Exact argv: also proves no `player_client` pin or `skip=hls` comes back, and that
// the caller's args (the URL) stay last. See JS_RUNTIME in ytdlp.js.
test('every yt-dlp invocation enables Node as JS runtime and adds nothing else', async () => {
  const bin = fakeBin('printf "%s\\n" "$@"');
  setForceIpv4(false);
  const { stdout } = await runYtDlp(['--dump-json', 'URL'], { binary: bin, timeout: 5000 });
  assert.deepEqual(stdout.trim().split('\n'), [
    '--js-runtimes',
    `node:${process.execPath}`,
    '--dump-json',
    'URL',
  ]);
});

// yt-dlp executes YouTube's player JS in a child that inherits its environment.
test('yt-dlp never sees the backend secrets, but keeps proxy settings', async () => {
  const env = { JWT_SECRET: 'sekrit', DATABASE_URL: 'postgres://x', https_proxy: 'http://p' };
  await withFreshYtDlp(env, async (ytdlp) => {
    const { stdout } = await ytdlp.runYtDlp([], { binary: fakeBin('env'), timeout: 5000 });
    assert.doesNotMatch(stdout, /JWT_SECRET|DATABASE_URL/);
    assert.match(stdout, /^https_proxy=http:\/\/p$/m);
    assert.match(stdout, /^HOME=/m);
  });
});

// Regression for 0XC-126: setForceIpv4 is the seam server.js's boot-time IPv6
// probe uses to flip this on/off after the fact — confirm it actually reaches
// the spawned args, in both directions.
test('setForceIpv4(true) prepends --force-ipv4 to every yt-dlp invocation', async () => {
  const bin = fakeBin('echo "$@"');
  try {
    setForceIpv4(true);
    const { stdout } = await runYtDlp(['--dump-json'], { binary: bin, timeout: 5000 });
    assert.match(stdout, /--force-ipv4/);
  } finally {
    setForceIpv4(false);
  }
});

test('setForceIpv4(false) omits --force-ipv4', async () => {
  const bin = fakeBin('echo "$@"');
  setForceIpv4(false);
  const { stdout } = await runYtDlp(['--dump-json'], { binary: bin, timeout: 5000 });
  assert.doesNotMatch(stdout, /--force-ipv4/);
});

// Regression for 0XC-126: the module comment promises that a consumer who
// requires ytdlp.js directly and never calls setForceIpv4 (a standalone
// script, or any other test file that never boots server.js) still gets the
// pre-refactor behavior of reading YTDLP_FORCE_IPV4 at load time. Nothing
// exercised that fallback — every existing test only covers the
// server.js-driven `setForceIpv4` seam. Force a fresh module evaluation (via
// the require cache) with the env var set, and confirm the *never-called*
// default still reaches the spawned args.
test('with setForceIpv4 never called, a freshly loaded module defaults forceIpv4 from YTDLP_FORCE_IPV4', async () => {
  await withFreshYtDlp({ YTDLP_FORCE_IPV4: 'true' }, async (ytdlp) => {
    const bin = fakeBin('echo "$@"');
    const { stdout } = await ytdlp.runYtDlp(['--dump-json'], { binary: bin, timeout: 5000 });
    assert.match(
      stdout,
      /--force-ipv4/,
      'a module that never had setForceIpv4 called on it must still honor YTDLP_FORCE_IPV4 from load time',
    );
  });
});

// --- getVideoInfo's sourceKey construction (0XC-117) ------------------------
// getVideoInfo has no `binary` injection seam of its own — it always spawns
// whatever `ytDlpBin` resolved to at module load (preferring `~/.local/bin/yt-dlp`
// over the system binary). We exploit exactly that lookup: point `HOME` at a
// throwaway directory containing a fake `~/.local/bin/yt-dlp` that prints fixed
// --dump-json output, then re-require the module so it re-resolves `ytDlpBin`
// against the new HOME. Node isolates each test FILE in its own process, so
// mutating HOME here can't leak into other test files.

// A minimal --dump-json payload with one video-only format, so getVideoInfo's
// "no video-only formats yet, retry" loop never triggers and the fake binary is
// invoked exactly once.
const BASE_INFO = {
  title: 'Test video',
  duration: 100,
  thumbnail: 'https://example.com/thumb.jpg',
  uploader: 'Someone',
  upload_date: '20260101',
  webpage_url: 'https://example.com/watch?v=dQw4w9WgXcQ',
  formats: [
    { format_id: '137', ext: 'mp4', vcodec: 'avc1', acodec: 'none', resolution: '1920x1080' },
    { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2' },
  ],
};

// Write a fake `~/.local/bin/yt-dlp` under a throwaway HOME that prints fixed
// --dump-json output, and return that throwaway HOME.
function fakeInfoHome(infoOverrides) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-home-'));
  tmpDirs.push(home);
  const binDir = path.join(home, '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const payload = JSON.stringify({ ...BASE_INFO, ...infoOverrides });
  fs.writeFileSync(
    path.join(binDir, 'yt-dlp'),
    `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(payload)});\n`,
    { mode: 0o755 },
  );
  return home;
}

const withFakeYtDlp = (infoOverrides, fn) =>
  withFreshYtDlp({ HOME: fakeInfoHome(infoOverrides) }, fn);

test('getVideoInfo builds a namespaced sourceKey from the extractor and id', async () => {
  await withFakeYtDlp({ id: 'dQw4w9WgXcQ', extractor: 'youtube' }, async (ytdlp) => {
    const info = await ytdlp.getVideoInfo('https://example.com/watch?v=dQw4w9WgXcQ');
    assert.equal(info.sourceKey, 'youtube:dQw4w9WgXcQ');
  });
});

test('getVideoInfo falls back to a null sourceKey when the extractor is missing', async () => {
  await withFakeYtDlp({ id: 'dQw4w9WgXcQ', extractor: undefined }, async (ytdlp) => {
    const info = await ytdlp.getVideoInfo('https://example.com/watch?v=dQw4w9WgXcQ');
    assert.equal(info.sourceKey, null);
  });
});

test('getVideoInfo falls back to a null sourceKey when the id is missing', async () => {
  await withFakeYtDlp({ id: undefined, extractor: 'youtube' }, async (ytdlp) => {
    const info = await ytdlp.getVideoInfo('https://example.com/watch?v=dQw4w9WgXcQ');
    assert.equal(info.sourceKey, null);
  });
});

// --- HLS handling -----------------------------------------------------------
const HLS_VIDEO = { format_id: '270', vcodec: 'avc1', acodec: 'none', protocol: 'm3u8_native' };
const HLS_COMBINED = { format_id: '91', vcodec: 'avc1', acodec: 'mp4a', protocol: 'm3u8_native' };
const formatIds = ({ formats }) =>
  [...formats.video, ...formats.audio, ...formats.combined].map((f) => f.formatId);

test('getVideoInfo drops the unsized HLS twins of a regular YouTube video', async () => {
  const formats = [...BASE_INFO.formats, HLS_VIDEO, HLS_COMBINED];
  await withFakeYtDlp({ id: 'x', extractor: 'youtube', formats }, async (ytdlp) => {
    assert.deepEqual(formatIds(await ytdlp.getVideoInfo('https://example.com/x')), ['137', '140']);
  });
});

// Real live streams list only combined HLS formats, so this also pins that the
// missing video-only ladder doesn't send them through the retry loop.
test("getVideoInfo keeps a YouTube live stream's HLS formats, without retrying", async (t) => {
  const timer = t.mock.method(global, 'setTimeout', (fn) => setImmediate(fn));
  const live = { id: 'x', extractor: 'youtube', is_live: true, formats: [HLS_COMBINED] };
  await withFakeYtDlp(live, async (ytdlp) => {
    const info = await ytdlp.getVideoInfo('https://example.com/x');
    assert.deepEqual(formatIds(info), ['91']);
    assert.ok(!timer.mock.calls.some((c) => c.arguments[1] === 500), 'must not back off and retry');
  });
});

test('getVideoInfo falls back to HLS when every retry comes back without https video', async (t) => {
  t.mock.method(global, 'setTimeout', (fn) => setImmediate(fn));
  const formats = [BASE_INFO.formats[1], HLS_VIDEO];
  await withFakeYtDlp({ id: 'x', extractor: 'youtube', formats }, async (ytdlp) => {
    assert.deepEqual(formatIds(await ytdlp.getVideoInfo('https://example.com/x')), ['270', '140']);
  });
});

test('getVideoInfo leaves HLS formats from other sites alone', async () => {
  const formats = [...BASE_INFO.formats, HLS_VIDEO];
  await withFakeYtDlp({ id: 'x', extractor: 'vimeo', formats }, async (ytdlp) => {
    const ids = formatIds(await ytdlp.getVideoInfo('https://example.com/x'));
    assert.deepEqual(ids, ['137', '270', '140']);
  });
});
