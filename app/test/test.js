/* Node tests for core.js using only the synthetic sample data in ../sample/.
 * Run: node test/test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const Core = require('../core.js');

const sampleDir = path.join(__dirname, '..', 'sample');
const read = (name) => fs.readFileSync(path.join(sampleDir, name), 'utf8');

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('ok - ' + name);
}

/* --- history JSON --- */
const histText = read('watch-history.json');
const hist = Core.parseHistoryJSON(histText);
check('history JSON parses without error', () => assert.strictEqual(hist.error, null));
check('history JSON entry count is 9', () => assert.strictEqual(hist.entries.length, 9));
check('english "Watched " prefix is stripped', () =>
  assert.strictEqual(hist.entries[0].title, 'Synthetic Cats Video'));
check('japanese suffix is stripped', () =>
  assert.strictEqual(hist.entries[1].title, '合成サンプル動画タイトル'));
check('\\u003d escape in titleUrl yields the video ID', () =>
  assert.strictEqual(hist.entries[1].videoId, 'BBBBBBBBBBB'));
check('null-safe: entry without subtitles/time does not throw and has null channel', () => {
  const e = hist.entries[8];
  assert.strictEqual(e.videoId, 'HHHHHHHHHHH');
  assert.strictEqual(e.channel, null);
  assert.strictEqual(e.time, null);
});

const hs = Core.historyStats(hist.entries);
check('YT/YTM split: video=5, music=3, unknown=0', () => {
  assert.strictEqual(hs.video, 5);
  assert.strictEqual(hs.music, 3);
  assert.strictEqual(hs.unknown, 0);
});
check('music via header, via domain, via - Topic are all music', () => {
  assert.strictEqual(hist.entries[2].kind, 'music');
  assert.strictEqual(hist.entries[3].kind, 'music');
  assert.strictEqual(hist.entries[4].kind, 'music');
});
check('ad record (From Google Ads) is counted as excluded: 1', () =>
  assert.strictEqual(hs.adsExcluded, 1));
check('deleted patterns are split: withId=1, withoutId=1', () => {
  assert.strictEqual(hs.deletedWithId, 1);
  assert.strictEqual(hs.deletedWithoutId, 1);
});

/* --- history HTML --- */
const html = Core.parseHistoryHTML(read('再生履歴_sample.html'));
check('history HTML parses 2 entries', () => assert.strictEqual(html.entries.length, 2));
check('history HTML extracts ID, normalized title, channel', () => {
  assert.strictEqual(html.entries[0].videoId, 'LLLLLLLLLLL');
  assert.strictEqual(html.entries[0].title, '合成HTML動画タイトル');
  assert.strictEqual(html.entries[0].channel, 'サンプルHTMLチャンネル');
  assert.strictEqual(html.entries[1].videoId, 'MMMMMMMMMMM');
});

/* --- CSV classification by content --- */
const musicText = read('Music library songs.csv');
const playlistText = read('Watch later-videos.csv');
check('file type detection by content', () => {
  assert.strictEqual(Core.detectFileType('watch-history.json', histText), 'historyJSON');
  assert.strictEqual(Core.detectFileType('x.html', read('再生履歴_sample.html')), 'historyHTML');
  assert.strictEqual(Core.detectFileType('x.csv', musicText), 'musicLibrary');
  assert.strictEqual(Core.detectFileType('y.csv', playlistText), 'playlist');
});

const music = Core.parseMusicLibrary(musicText);
check('music library parses 3 songs, quoted comma title intact', () => {
  assert.strictEqual(music.songs.length, 3);
  assert.strictEqual(music.songs[1].title, 'Synthetic Song, Delta Version');
  assert.strictEqual(music.songs[1].artist, 'Synthetic Artist Delta');
});

const playlist = Core.parsePlaylist(playlistText, 'Watch later-videos');
check('playlist parses 5 items with added-at dates', () => {
  assert.strictEqual(playlist.items.length, 5);
  assert.strictEqual(playlist.items[0].addedAt, '2025-01-02T00:00:00+00:00');
});

/* --- dictionary + enrichment --- */
const dict = Core.buildDictionary(hist.entries, music.songs);
check('dictionary excludes ads and deleted entries', () => {
  assert.strictEqual(dict.fromHistory['FFFFFFFFFFF'], undefined); // ad
  assert.strictEqual(dict.fromHistory['GGGGGGGGGGG'], undefined); // deleted with ID
});
const enriched = Core.enrichPlaylists([playlist], dict);
check('enrichment totals: total=5, history=2, music=1, unmatched=2', () => {
  assert.strictEqual(enriched.stats.total, 5);
  assert.strictEqual(enriched.stats.fromHistory, 2);
  assert.strictEqual(enriched.stats.fromMusic, 1);
  assert.strictEqual(enriched.stats.unmatched, 2);
});
check('completion rate is 60%', () =>
  assert.strictEqual(enriched.stats.completionRate, 0.6));
check('history has priority over music library for the same ID', () => {
  const row = enriched.rows.find((r) => r.videoId === 'CCCCCCCCCCC');
  assert.strictEqual(row.source, 'history');
  assert.strictEqual(row.watched, true);
});
check('music-only ID is completed from the music library', () => {
  const row = enriched.rows.find((r) => r.videoId === 'IIIIIIIIIII');
  assert.strictEqual(row.source, 'musicLibrary');
  assert.strictEqual(row.title, 'Synthetic Song, Delta Version');
});
check('unmatched CSV lists exactly the 2 unmatched IDs', () => {
  const csv = Core.unmatchedToCSV(enriched);
  assert.ok(csv.includes('KKKKKKKKKKK'));
  assert.ok(csv.includes('GGGGGGGGGGG'));
  assert.ok(!csv.includes('AAAAAAAAAAA'));
});
check('enriched CSV escapes titles containing commas', () => {
  const csv = Core.enrichedToCSV(enriched);
  assert.ok(csv.includes('"Synthetic Song, Delta Version"'));
});

console.log('\nAll ' + passed + ' checks passed.');
