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

  /* --- partial-read source tests (File.slice abstraction) --- */
  function createRecordingSource(buf) {
    const reads = [];
    return {
      reads,
      size: buf.length,
      read(offset, length) {
        reads.push([offset, offset + length]);
        return Promise.resolve(buf.subarray(offset, offset + length));
      }
    };
  }

  function rangesOverlap(aStart, aEnd, bStart, bEnd) {
    return aStart < bEnd && aEnd > bStart;
  }

  function localEntryRange(buf, entry) {
    const off = entry.localHeaderOffset;
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const dataStart = off + 30 + nameLen + extraLen;
    return { start: off, dataStart, end: dataStart + entry.compressedSize };
  }

  await checkAsync('partial-read source: pipeline matches full-buffer result and never reads non-target entries', async () => {
    const rec = createRecordingSource(zipBuf);
    const srcEntries = await Zip.listEntriesFromSource(rec);
    assert.strictEqual(srcEntries.length, 5);

    const srcPlan = Zip.planExtraction(srcEntries);
    assert.strictEqual(srcPlan.toExtract.length, 3);
    assert.strictEqual(srcPlan.nonTargetCount, 2);

    const srcTexts = {};
    for (const entry of srcPlan.toExtract) {
      const bytes = await Zip.extractEntryFromSource(rec, entry, inflateRawNode);
      assert.strictEqual(bytes.length, entry.uncompressedSize);
      srcTexts[entry.name.split('/').pop()] = new TextDecoder('utf-8').decode(bytes);
    }

    // Verify pipeline numbers match existing implementation
    const pHist = Core.parseHistoryJSON(srcTexts['watch-history.json']);
    const pHs = Core.historyStats(pHist.entries);
    assert.strictEqual(pHist.entries.length, 9);
    assert.strictEqual(pHs.video, 5);
    assert.strictEqual(pHs.music, 3);
    assert.strictEqual(pHs.adsExcluded, 1);
    assert.strictEqual(pHs.deletedWithId, 1);
    assert.strictEqual(pHs.deletedWithoutId, 1);

    const pMusic = Core.parseMusicLibrary(srcTexts['Music library songs.csv']);
    const pPl = Core.parsePlaylist(srcTexts['Watch later-videos.csv'], 'Watch later-videos');
    const pDict = Core.buildDictionary(pHist.entries, pMusic.songs);
    const pEnriched = Core.enrichPlaylists([pPl], pDict);
    assert.strictEqual(pEnriched.stats.total, 5);
    assert.strictEqual(pEnriched.stats.fromHistory, 2);
    assert.strictEqual(pEnriched.stats.fromMusic, 1);
    assert.strictEqual(pEnriched.stats.unmatched, 2);
    assert.strictEqual(pEnriched.stats.completionRate, 0.6);

    // Verify no read overlapped any non-target entry's local header or payload
    const nonTargets = srcEntries.filter((e) => !Zip.isTargetEntry(e));
    assert.strictEqual(nonTargets.length, 2);
    for (const nt of nonTargets) {
      const r = localEntryRange(zipBuf, nt);
      for (const [rs, re] of rec.reads) {
        assert.strictEqual(
          rangesOverlap(rs, re, r.start, r.end),
          false,
          'read [' + rs + ', ' + re + ') overlapped non-target ' + nt.name + ' [' + r.start + ', ' + r.end + ')'
        );
      }
    }
    const totalReadBytes = rec.reads.reduce((sum, [s, e]) => sum + (e - s), 0);
    assert.ok(totalReadBytes < zipBuf.length, 'expected fewer bytes read than total ZIP size');
  });

  await checkAsync('partial-read source: handles ZIP with multi-MB non-target media and macOS metadata without reading them', async () => {
    const sampleDir = path.join(__dirname, '..', 'sample');
    const histData = fs.readFileSync(path.join(sampleDir, 'watch-history.json'));
    const plData = fs.readFileSync(path.join(sampleDir, 'Watch later-videos.csv'));
    const bigMedia = Buffer.alloc(4 * 1024 * 1024, 0x55); // 4 MB synthetic dummy video
    const macMeta = Buffer.from('synthetic-appledouble');

    const bigZip = buildZip([
      { name: 'Takeout/YouTube and YouTube Music/videos/large-dummy.mp4', data: bigMedia, method: 0 },
      { name: '__MACOSX/Takeout/._watch-history.json', data: macMeta, method: 0 },
      { name: 'Takeout/YouTube and YouTube Music/history/watch-history.json', data: histData, method: 8 },
      { name: 'Takeout/YouTube and YouTube Music/playlists/Watch later-videos.csv', data: plData, method: 8 },
    ]);

    const rec = createRecordingSource(bigZip);
    const list = await Zip.listEntriesFromSource(rec);
    const p = Zip.planExtraction(list);
    assert.strictEqual(p.toExtract.length, 2);
    assert.strictEqual(p.nonTargetCount, 2);

    const extracted = {};
    for (const entry of p.toExtract) {
      const bytes = await Zip.extractEntryFromSource(rec, entry, inflateRawNode);
      extracted[entry.name.split('/').pop()] = new TextDecoder('utf-8').decode(bytes);
    }
    assert.strictEqual(Core.parseHistoryJSON(extracted['watch-history.json']).entries.length, 9);
    assert.strictEqual(Core.parsePlaylist(extracted['Watch later-videos.csv'], 'wl').items.length, 5);

    for (const nt of list.filter((e) => !Zip.isTargetEntry(e))) {
      const r = localEntryRange(bigZip, nt);
      for (const [rs, re] of rec.reads) {
        assert.strictEqual(rangesOverlap(rs, re, r.start, r.end), false);
      }
    }
    const totalReadBytes = rec.reads.reduce((sum, [s, e]) => sum + (e - s), 0);
    assert.ok(totalReadBytes < 16 * 1024, 'expected < 16KB read from > 4MB ZIP, got ' + totalReadBytes);
  });

  await checkAsync('partial-read source: processes virtual 2.5GB ZIP without touching 2.5GB non-target video range', async () => {
    const sampleDir = path.join(__dirname, '..', 'sample');
    const readSample = (name) => fs.readFileSync(path.join(sampleDir, name));
    const virtualVideoBytes = Math.floor(2.5 * 1024 * 1024 * 1024); // 2.5 GB (standard non-ZIP64 < 4GB)

    const items = [
      { name: 'Takeout/YouTube and YouTube Music/videos/huge-2.5gb.mp4', virtualSize: virtualVideoBytes },
      { name: 'Takeout/YouTube and YouTube Music/history/watch-history.json', data: readSample('watch-history.json'), method: 8 },
      { name: 'Takeout/YouTube and YouTube Music/playlists/Watch later-videos.csv', data: readSample('Watch later-videos.csv'), method: 8 },
      { name: 'Takeout/YouTube and YouTube Music/music library/Music library songs.csv', data: readSample('Music library songs.csv'), method: 8 },
    ];

    const segments = [];
    const forbidden = [];
    const centrals = [];
    let offset = 0;
    for (const it of items) {
      const nameBuf = Buffer.from(it.name, 'utf8');
      if (it.virtualSize) {
        const entryLen = 30 + nameBuf.length + it.virtualSize;
        forbidden.push({ name: it.name, start: offset, end: offset + entryLen });
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0x0800, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt32LE(it.virtualSize, 20);
        central.writeUInt32LE(it.virtualSize, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt32LE(offset, 42);
        centrals.push(Buffer.concat([central, nameBuf]));
        offset += entryLen;
      } else {
        const method = it.method || 0;
        const stored = method === 8 ? zlib.deflateRawSync(it.data) : it.data;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt32LE(stored.length, 18);
        local.writeUInt32LE(it.data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        const entryBuf = Buffer.concat([local, nameBuf, stored]);
        segments.push({ start: offset, end: offset + entryBuf.length, buf: entryBuf });

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0x0800, 8);
        central.writeUInt16LE(method, 10);
        central.writeUInt32LE(stored.length, 20);
        central.writeUInt32LE(it.data.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt32LE(offset, 42);
        centrals.push(Buffer.concat([central, nameBuf]));
        offset += entryBuf.length;
      }
    }
    const cdOffset = offset;
    const cdBuf = Buffer.concat(centrals);
    segments.push({ start: cdOffset, end: cdOffset + cdBuf.length, buf: cdBuf });
    offset += cdBuf.length;

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(items.length, 8);
    eocd.writeUInt16LE(items.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    segments.push({ start: offset, end: offset + 22, buf: eocd });
    const totalSize = offset + 22;

    let totalReadBytes = 0;
    const sparseSource = {
      size: totalSize,
      read(reqOffset, reqLen) {
        const reqEnd = reqOffset + reqLen;
        for (const f of forbidden) {
          if (rangesOverlap(reqOffset, reqEnd, f.start, f.end)) {
            return Promise.reject(new Error('forbidden non-target range read: ' + f.name));
          }
        }
        const out = new Uint8Array(reqLen);
        for (const seg of segments) {
          if (rangesOverlap(reqOffset, reqEnd, seg.start, seg.end)) {
            const copyStart = Math.max(reqOffset, seg.start);
            const copyEnd = Math.min(reqEnd, seg.end);
            out.set(seg.buf.subarray(copyStart - seg.start, copyEnd - seg.start), copyStart - reqOffset);
          }
        }
        totalReadBytes += reqLen;
        return Promise.resolve(out);
      }
    };

    const list = await Zip.listEntriesFromSource(sparseSource);
    assert.strictEqual(list.length, 4);
    const p = Zip.planExtraction(list);
    assert.strictEqual(p.toExtract.length, 3);
    assert.strictEqual(p.nonTargetCount, 1);

    const outTexts = {};
    for (const entry of p.toExtract) {
      const bytes = await Zip.extractEntryFromSource(sparseSource, entry, inflateRawNode);
      outTexts[entry.name.split('/').pop()] = new TextDecoder('utf-8').decode(bytes);
    }
    const h = Core.parseHistoryJSON(outTexts['watch-history.json']);
    const m = Core.parseMusicLibrary(outTexts['Music library songs.csv']);
    const pl = Core.parsePlaylist(outTexts['Watch later-videos.csv'], 'Watch later-videos');
    const enr = Core.enrichPlaylists([pl], Core.buildDictionary(h.entries, m.songs));
    assert.strictEqual(h.entries.length, 9);
    assert.strictEqual(enr.stats.completionRate, 0.6);
    assert.ok(totalReadBytes < 16 * 1024, 'expected < 16KB read from 2.5GB virtual ZIP, got ' + totalReadBytes);
  });

  await checkAsync('partial-read source: preserves EOCD comment, ZIP64, multi-disk, range, and maxBytes checks', async () => {
    // 1) Comment containing fake EOCD signature falls back to tail search
    const base = buildZip([{ name: 'a.json', data: Buffer.from('[]'), method: 0 }]);
    const comment = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00]);
    const withComment = Buffer.concat([base, comment]);
    withComment.writeUInt16LE(comment.length, base.length - 2);
    const listed = await Zip.listEntriesFromSource(Zip.createBufferSource(withComment));
    assert.strictEqual(listed.length, 1);
    assert.strictEqual(listed[0].name, 'a.json');

    // 2) ZIP64 rejected
    const zip64Cd = Buffer.from(base);
    zip64Cd.writeUInt32LE(0xffffffff, zip64Cd.length - 10);
    await assert.rejects(() => Zip.listEntriesFromSource(Zip.createBufferSource(zip64Cd)), /ZIP64/);

    // 3) Multi-disk rejected
    const multiDisk = Buffer.from(base);
    multiDisk.writeUInt16LE(1, multiDisk.length - 18);
    await assert.rejects(() => Zip.listEntriesFromSource(Zip.createBufferSource(multiDisk)), /マルチディスク/);

    // 4) Out-of-bounds compressed range rejected
    const badEntry = Object.assign({}, listed[0], { compressedSize: 999999 });
    await assert.rejects(
      () => Zip.extractEntryFromSource(Zip.createBufferSource(base), badEntry, inflateRawNode),
      /範囲がZIPファイルサイズを超えて/
    );

    // 5) Stored entry exceeding maxBytes rejects before reading payload
    const bigStored = buildZip([{ name: 's.json', data: Buffer.alloc(1024, 0x42), method: 0 }]);
    const recStored = createRecordingSource(bigStored);
    const storedEntry = (await Zip.listEntriesFromSource(recStored))[0];
    const readsBefore = recStored.reads.length;
    await assert.rejects(
      () => Zip.extractEntryFromSource(recStored, storedEntry, inflateRawNode, { maxBytes: 100 }),
      /上限/
    );
    // Only the 30-byte local header should have been read, never the 1024-byte payload
    assert.strictEqual(recStored.reads.length - readsBefore, 1);
    assert.strictEqual(recStored.reads[recStored.reads.length - 1][1] - recStored.reads[recStored.reads.length - 1][0], 30);

    // 6) Deflate entry exceeding maxBytes rejected
    const bigDeflate = buildZip([{ name: 'd.json', data: Buffer.alloc(1024, 0x43), method: 8 }]);
    const deflateEntry = (await Zip.listEntriesFromSource(Zip.createBufferSource(bigDeflate)))[0];
    await assert.rejects(
      () => Zip.extractEntryFromSource(Zip.createBufferSource(bigDeflate), deflateEntry, inflateRawNode, { maxBytes: 100 }),
      /上限/
    );
  });

  await checkAsync('createBlobSource reads via Blob.slice without loading full Blob', async () => {
    const sliceCalls = [];
    const fakeBlob = {
      size: zipBuf.length,
      slice(start, end) {
        sliceCalls.push([start, end]);
        const sub = zipBuf.subarray(start, end);
        const ab = sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
        return { arrayBuffer: () => Promise.resolve(ab) };
      }
    };
    const src = Zip.createBlobSource(fakeBlob);
    const list = await Zip.listEntriesFromSource(src);
    const p = Zip.planExtraction(list);
    assert.strictEqual(p.toExtract.length, 3);
    const first = await Zip.extractEntryFromSource(src, p.toExtract[0], inflateRawNode);
    assert.strictEqual(first.byteLength, p.toExtract[0].uncompressedSize);
    assert.ok(sliceCalls.length >= 4);
    assert.ok(sliceCalls.every(([s, e]) => (e - s) < zipBuf.length));
  });

  await checkAsync('partial-read sources: multi-ZIP cumulative 512MB total budget is enforced across ZIPs', async () => {
    const z1 = buildZip([{ name: 'a.json', data: Buffer.from('[]'), method: 8 }]);
    const z2 = buildZip([{ name: 'b.json', data: Buffer.from('[{"t":1}]'), method: 8 }]);
    const s1 = Zip.createBufferSource(z1);
    const s2 = Zip.createBufferSource(z2);

    const e1 = await Zip.listEntriesFromSource(s1);
    const e2 = await Zip.listEntriesFromSource(s2);

    // Simulate budget nearly full before 2nd ZIP (only 4 bytes left under 512MB)
    const usedBytes = Zip.MAX_TOTAL_UNCOMPRESSED - 4;
    const p1 = Zip.planExtraction(e1, { alreadyPlannedBytes: usedBytes });
    assert.strictEqual(p1.toExtract.length, 1); // 2 bytes <= 4 remaining
    const b1 = await Zip.extractEntryFromSource(s1, p1.toExtract[0], inflateRawNode, {
      maxBytes: Math.min(Zip.MAX_ENTRY_UNCOMPRESSED, Zip.MAX_TOTAL_UNCOMPRESSED - usedBytes)
    });
    const afterFirst = usedBytes + b1.byteLength; // 2 bytes left

    // 2nd ZIP has 9-byte entry -> exceeds remaining 2 bytes in planExtraction
    const p2 = Zip.planExtraction(e2, { alreadyPlannedBytes: afterFirst });
    assert.strictEqual(p2.toExtract.length, 0);
    assert.strictEqual(p2.oversize.length, 1);

    // Even if extracted directly with remaining budget, extractEntryFromSource rejects
    await assert.rejects(
      () => Zip.extractEntryFromSource(s2, e2[0], inflateRawNode, {
        maxBytes: Math.max(0, Zip.MAX_TOTAL_UNCOMPRESSED - afterFirst)
      }),
      /上限/
    );
  });

  console.log('\nAll ' + passed + ' ZIP checks passed.');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
