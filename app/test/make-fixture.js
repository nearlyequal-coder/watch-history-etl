/* Builds the synthetic ZIP fixture used by test-zip.js.
 * Run directly: node test/make-fixture.js
 * Writes test/fixtures/sample-takeout.zip containing the sample/ files
 * (deflate compressed), plus a dummy media file and a non-target text file
 * under a path-traversal-like name, to exercise skip / sanitize logic.
 * All data is synthetic.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// entries: [{name, data: Buffer, method: 0|8}]
function buildZip(entries) {
  const chunks = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const method = e.method || 0;
    const stored = method === 8 ? zlib.deflateRawSync(e.data) : e.data;
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, stored);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuf]));
    offset += 30 + nameBuf.length + stored.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

function buildSampleZipBuffer() {
  const sampleDir = path.join(__dirname, '..', 'sample');
  const read = (name) => fs.readFileSync(path.join(sampleDir, name));
  return buildZip([
    { name: 'Takeout/YouTube and YouTube Music/history/watch-history.json', data: read('watch-history.json'), method: 8 },
    { name: 'Takeout/YouTube and YouTube Music/playlists/Watch later-videos.csv', data: read('Watch later-videos.csv'), method: 8 },
    { name: 'Takeout/YouTube and YouTube Music/music library/Music library songs.csv', data: read('Music library songs.csv'), method: 8 },
    { name: 'Takeout/YouTube and YouTube Music/videos/dummy-video.mp4', data: Buffer.from('SYNTHETIC-DUMMY-MEDIA'), method: 8 },
    { name: '../../evil-notes.txt', data: Buffer.from('synthetic non-target file'), method: 0 },
  ]);
}

if (require.main === module) {
  const outDir = path.join(__dirname, 'fixtures');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, 'sample-takeout.zip');
  fs.writeFileSync(out, buildSampleZipBuffer());
  console.log('wrote ' + out);
}

module.exports = { buildZip, buildSampleZipBuffer, crc32 };
