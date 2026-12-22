/* Node tests for zip.js using the synthetic ZIP fixture.
 * Run: node test/make-fixture.js && node test/test-zip.js
 * Node-side decompression uses zlib.inflateRawSync; entry listing, target
 * selection, limits and sanitizing are the shared zip.js logic.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const zlib = require('zlib');
const Core = require('../core.js');
const Zip = require('../zip.js');

const { buildZip, buildSampleZipBuffer } = require('./make-fixture.js');

const fixturePath = path.join(__dirname, 'fixtures', 'sample-takeout.zip');
if (!fs.existsSync(fixturePath)) {
  fs.mkdirSync(path.dirname(fixturePath), { recursive: true });
  fs.writeFileSync(fixturePath, buildSampleZipBuffer());
}
const zipBuf = fs.readFileSync(fixturePath);

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('ok - ' + name);
}
function checkAsync(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    passed++;
    console.log('ok - ' + name);
  });
}

const inflateRawNode = (bytes) => Promise.resolve(zlib.inflateRawSync(Buffer.from(bytes)));

const entries = Zip.listEntries(zipBuf);
check('lists all 5 entries from the central directory', () =>
  assert.strictEqual(entries.length, 5));
check('deflate entries report method 8 and real sizes', () => {
  const hist = entries.find((e) => /watch-history\.json$/.test(e.name));
  assert.strictEqual(hist.method, 8);
  assert.ok(hist.uncompressedSize > 0);
});
check('media and non-target entries are not targets', () => {
  assert.strictEqual(Zip.isTargetEntry(entries.find((e) => /\.mp4$/.test(e.name))), false);
  assert.strictEqual(Zip.isTargetEntry(entries.find((e) => /\.txt$/.test(e.name))), false);
  assert.strictEqual(Zip.isTargetEntry(entries.find((e) => /\.json$/.test(e.name))), true);
});
check('path-traversal-like names are sanitized for display', () => {
  const evil = entries.find((e) => /\.txt$/.test(e.name));
  assert.strictEqual(evil.displayName, 'evil-notes.txt');
  assert.strictEqual(Zip.sanitizeDisplayName('..\\..\\win.txt'), 'win.txt');
  assert.strictEqual(Zip.sanitizeDisplayName('/abs/path.csv'), 'abs/path.csv');
});

const plan = Zip.planExtraction(entries);
check('plan extracts exactly the 3 target entries and skips 2 non-targets', () => {
  assert.strictEqual(plan.toExtract.length, 3);
  assert.strictEqual(plan.nonTargetCount, 2);
  assert.strictEqual(plan.unsupported.length, 0);
  assert.strictEqual(plan.oversize.length, 0);
});
check('size limits are exported and positive', () => {
  assert.ok(Zip.MAX_ENTRY_UNCOMPRESSED > 0);
  assert.ok(Zip.MAX_TOTAL_UNCOMPRESSED >= Zip.MAX_ENTRY_UNCOMPRESSED);
});
check('an entry over the per-entry limit is planned as oversize, not extracted', () => {
  const big = [{
    name: 'big.json', method: 0, flags: 0, isDirectory: false, encrypted: false,
    zip64: false, compressedSize: 1, uncompressedSize: Zip.MAX_ENTRY_UNCOMPRESSED + 1,
    localHeaderOffset: 0, displayName: 'big.json',
  }];
  const p = Zip.planExtraction(big);
  assert.strictEqual(p.toExtract.length, 0);
  assert.strictEqual(p.oversize.length, 1);
});
check('an unsupported compression method is reported, not extracted', () => {
  const weird = [{
    name: 'weird.csv', method: 99, flags: 0, isDirectory: false, encrypted: false,
    zip64: false, compressedSize: 1, uncompressedSize: 1,
    localHeaderOffset: 0, displayName: 'weird.csv',
  }];
  const p = Zip.planExtraction(weird);
  assert.strictEqual(p.toExtract.length, 0);
  assert.strictEqual(p.unsupported.length, 1);
});

(async () => {
  const texts = {};
  for (const entry of plan.toExtract) {
    const bytes = await Zip.extractEntry(zipBuf, entry, inflateRawNode);
    assert.strictEqual(bytes.length, entry.uncompressedSize);
    texts[entry.name.split('/').pop()] = new TextDecoder('utf-8').decode(bytes);
  }
  await checkAsync('extracted entry sizes match the central directory', () => Promise.resolve());

  /* --- full pipeline on the extracted texts: must match the v0.1 numbers --- */
  const hist = Core.parseHistoryJSON(texts['watch-history.json']);
  const hs = Core.historyStats(hist.entries);
  await checkAsync('pipeline from ZIP: history 9, YT 5, YTM 3, ads excluded 1', () => {
    assert.strictEqual(hist.entries.length, 9);
    assert.strictEqual(hs.video, 5);
    assert.strictEqual(hs.music, 3);
    assert.strictEqual(hs.adsExcluded, 1);
    assert.strictEqual(hs.deletedWithId, 1);
    assert.strictEqual(hs.deletedWithoutId, 1);
  });
  const music = Core.parseMusicLibrary(texts['Music library songs.csv']);
  const playlist = Core.parsePlaylist(texts['Watch later-videos.csv'], 'Watch later-videos');
  const dict = Core.buildDictionary(hist.entries, music.songs);
  const enriched = Core.enrichPlaylists([playlist], dict);
  await checkAsync('pipeline from ZIP: playlist 5 items, completion rate 60%', () => {
    assert.strictEqual(enriched.stats.total, 5);
    assert.strictEqual(enriched.stats.fromHistory, 2);
    assert.strictEqual(enriched.stats.fromMusic, 1);
    assert.strictEqual(enriched.stats.unmatched, 2);
    assert.strictEqual(enriched.stats.completionRate, 0.6);
  });

  /* --- edge cases: cumulative limit, actual byte limit, macOS metadata, EOCD/ZIP64 --- */
  check('macOS metadata entries (__MACOSX/ and ._*) are skipped as non-targets', () => {
    assert.strictEqual(Zip.isTargetEntry({ name: '__MACOSX/Takeout/._watch-history.json', isDirectory: false }), false);
    assert.strictEqual(Zip.isTargetEntry({ name: 'Takeout/._playlist.csv', isDirectory: false }), false);
    assert.strictEqual(Zip.isTargetEntry({ name: 'Takeout/playlist.csv', isDirectory: false }), true);
  });

  check('cumulative total limit across multiple ZIPs is enforced via alreadyPlannedBytes', () => {
    const half = 200 * 1024 * 1024;
    const mk = (name, size) => ({
      name, displayName: name, method: 8, flags: 0, isDirectory: false,
      encrypted: false, zip64: false, compressedSize: 10, uncompressedSize: size, localHeaderOffset: 0,
    });
    const p1 = Zip.planExtraction([mk('a.json', half), mk('b.json', half)]);
    assert.strictEqual(p1.toExtract.length, 2);
    assert.strictEqual(p1.cumulativePlannedBytes, 400 * 1024 * 1024);

    const p2 = Zip.planExtraction(
      [mk('c.json', half), mk('d.csv', 50 * 1024 * 1024)],
      { alreadyPlannedBytes: p1.cumulativePlannedBytes }
    );
    assert.strictEqual(p2.oversize.length, 1);
    assert.strictEqual(p2.oversize[0].entry.name, 'c.json');
    assert.strictEqual(p2.toExtract.length, 1);
    assert.strictEqual(p2.toExtract[0].name, 'd.csv');
    assert.strictEqual(p2.cumulativePlannedBytes, 450 * 1024 * 1024);
  });

  await checkAsync('extractEntry rejects deflate/stored output exceeding maxBytes even if header under-reports', async () => {
    const payload = Buffer.alloc(1024, 0x41);
    const zDeflate = buildZip([{ name: 'bomb.json', data: payload, method: 8 }]);
    const eDeflate = Zip.listEntries(zDeflate)[0];
    await assert.rejects(
      () => Zip.extractEntry(zDeflate, eDeflate, inflateRawNode, { maxBytes: 100 }),
      /上限/
    );
    const zStored = buildZip([{ name: 'stored.json', data: payload, method: 0 }]);
    const eStored = Zip.listEntries(zStored)[0];
    await assert.rejects(
      () => Zip.extractEntry(zStored, eStored, inflateRawNode, { maxBytes: 100 }),
      /上限/
    );
  });

  await checkAsync('extractEntry rejects entry whose compressed range exceeds buffer length', async () => {
    const z = buildZip([{ name: 'ok.json', data: Buffer.from('[]'), method: 0 }]);
    const entry = Object.assign({}, Zip.listEntries(z)[0], { compressedSize: 999999 });
    await assert.rejects(
      () => Zip.extractEntry(z, entry, inflateRawNode),
      /範囲がZIPファイルサイズを超えて/
    );
  });

  check('listEntries validates EOCD comment length and rejects ZIP64 cdSize / multi-disk', () => {
    // Valid ZIP with a comment that contains a fake EOCD signature (0x06054b50)
    const base = buildZip([{ name: 'a.json', data: Buffer.from('[]'), method: 0 }]);
    const comment = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00]);
    const withComment = Buffer.concat([base, comment]);
    withComment.writeUInt16LE(comment.length, base.length - 2);
    const listed = Zip.listEntries(withComment);
    assert.strictEqual(listed.length, 1);
    assert.strictEqual(listed[0].name, 'a.json');

    // ZIP64 central directory size sentinel (0xffffffff)
    const zip64Cd = Buffer.from(base);
    zip64Cd.writeUInt32LE(0xffffffff, zip64Cd.length - 10);
    assert.throws(() => Zip.listEntries(zip64Cd), /ZIP64/);

    // Multi-disk ZIP (diskNumber = 1)
    const multiDisk = Buffer.from(base);
    multiDisk.writeUInt16LE(1, multiDisk.length - 18);
    assert.throws(() => Zip.listEntries(multiDisk), /マルチディスク/);
  });

  console.log('\nAll ' + passed + ' ZIP checks passed.');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
