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
check('enriched CSV neutralizes titles starting with formula characters', () => {
  const e2 = Core.enrichPlaylists(
    [{ name: 'p', items: [{ videoId: 'ZZZZZZZZZZZ', addedAt: '' }] }],
    { fromHistory: { ZZZZZZZZZZZ: { title: '=2+5', channel: 'Ch', kind: 'youtube' } }, fromMusic: {} });
  const csv = Core.enrichedToCSV(e2);
  assert.ok(csv.includes("'=2+5"));
  assert.ok(!csv.includes(',=2+5'));
});

/* --- edge cases: locale, HTML/JSON parity, deleted/private, CSV variations --- */
check('japanese suffix without space or with full-width space is stripped', () => {
  assert.strictEqual(Core.normalizeHistoryTitle('合成タイトルを視聴しました'), '合成タイトル');
  assert.strictEqual(Core.normalizeHistoryTitle('合成タイトル　を視聴しました'), '合成タイトル');
  assert.strictEqual(Core.normalizeHistoryTitle('Watched\u00a0NBSP Title'), 'NBSP Title');
});

check('japanese " - トピック" channel is classified as YouTube Music', () => {
  const j = JSON.stringify([{
    header: 'YouTube',
    title: '合成楽曲 を視聴しました',
    titleUrl: 'https://www.youtube.com/watch?v=NNNNNNNNNNN',
    subtitles: [{ name: 'サンプル歌手 - トピック' }]
  }]);
  const r = Core.parseHistoryJSON(j);
  assert.strictEqual(r.entries[0].kind, 'music');
  assert.ok(r.entries[0].signals.includes('topic-channel'));
});

check('ads: Japanese details excluded, normal video mentioning Google Ads is kept', () => {
  const j = JSON.stringify([
    {
      header: 'YouTube',
      title: '広告動画 を視聴しました',
      titleUrl: 'https://www.youtube.com/watch?v=OOOOOOOOOOO',
      details: [{ name: 'Google 広告より' }]
    },
    {
      header: 'YouTube',
      title: 'Watched How to use Google Ads in 2025',
      titleUrl: 'https://www.youtube.com/watch?v=PPPPPPPPPPP',
      subtitles: [{ name: 'Marketing Tips' }]
    }
  ]);
  const r = Core.parseHistoryJSON(j);
  assert.strictEqual(r.entries[0].isAd, true);
  assert.strictEqual(r.entries[1].isAd, false);
});

check('extractVideoIdFromUrl handles shorts/live/youtu.be and ignores /user/11chars', () => {
  assert.strictEqual(Core.extractVideoIdFromUrl('https://www.youtube.com/shorts/QQQQQQQQQQQ'), 'QQQQQQQQQQQ');
  assert.strictEqual(Core.extractVideoIdFromUrl('https://www.youtube.com/live/RRRRRRRRRRR?si=abc'), 'RRRRRRRRRRR');
  assert.strictEqual(Core.extractVideoIdFromUrl('https://youtu.be/SSSSSSSSSSS'), 'SSSSSSSSSSS');
  assert.strictEqual(Core.extractVideoIdFromUrl('https://www.youtube.com/user/ElevenChars'), null);
  assert.strictEqual(Core.extractVideoIdFromUrl('https://example.com/path/ElevenChars'), null);
});

check('deleted/private placeholder titles with ID are marked deletedWithId and excluded from dict', () => {
  const j = JSON.stringify([
    { header: 'YouTube', title: '非公開動画 を視聴しました', titleUrl: 'https://www.youtube.com/watch?v=TTTTTTTTTTT' },
    { header: 'YouTube', title: 'Watched Private video', titleUrl: 'https://www.youtube.com/watch?v=UUUUUUUUUUU' },
    { header: 'YouTube', title: '非公開動画 を視聴しました' }
  ]);
  const r = Core.parseHistoryJSON(j);
  assert.strictEqual(r.entries[0].deletedWithId, true);
  assert.strictEqual(r.entries[0].title, '');
  assert.strictEqual(r.entries[1].deletedWithId, true);
  assert.strictEqual(r.entries[2].deletedWithoutId, true);
  const d = Core.buildDictionary(r.entries, []);
  assert.strictEqual(d.fromHistory['TTTTTTTTTTT'], undefined);
  assert.strictEqual(d.fromHistory['UUUUUUUUUUU'], undefined);
});

check('HTML outer-cell parses header-cell (YTM), caption ads, deletedWithId, and numeric entities', () => {
  const h = [
    '<div class="outer-cell"><div class="header-cell"><p>YouTube Music</p></div>',
    '<div class="content-cell"><a href="https://www.youtube.com/watch?v=VVVVVVVVVVV">Rock &#x27;n&#x27; Roll &amp;lt;Live&amp;gt;</a> を視聴しました<br>',
    '<a href="https://www.youtube.com/channel/UCsynthetic99">Band</a></div></div>',
    '<div class="outer-cell"><div class="header-cell"><p>YouTube</p></div>',
    '<div class="content-cell"><a href="https://www.youtube.com/watch?v=WWWWWWWWWWW">Ad Video</a></div>',
    '<div class="content-cell mdl-typography--caption"><b>詳細:</b><br>Google 広告より</div></div>',
    '<div class="outer-cell"><div class="content-cell">',
    '<a href="https://www.youtube.com/watch?v=XXXXXXXXXXX">https://www.youtube.com/watch?v=XXXXXXXXXXX</a></div></div>'
  ].join('\n');
  const r = Core.parseHistoryHTML(h);
  assert.strictEqual(r.entries.length, 3);
  assert.strictEqual(r.entries[0].kind, 'music');
  assert.strictEqual(r.entries[0].title, "Rock 'n' Roll &lt;Live&gt;");
  assert.strictEqual(r.entries[1].isAd, true);
  assert.strictEqual(r.entries[2].deletedWithId, true);
  assert.strictEqual(r.entries[2].title, '');
});

check('detectFileType classifies search-history JSON separately, rejects search HTML and archive_browser.html, accepts BOM JSON', () => {
  const searchJson = JSON.stringify([{
    header: 'YouTube',
    title: 'Searched for synthetic query',
    titleUrl: 'https://www.youtube.com/results?search_query=synthetic',
    activityControls: ['YouTube search history']
  }]);
  const archiveHtml = '<!DOCTYPE html><html><body><h1>Google Takeout</h1><a href="YouTube/file.csv">file</a></body></html>';
  const searchHtml = '<div class="outer-cell"><div class="content-cell"><a href="https://www.youtube.com/results?search_query=cat">cat</a> を検索しました</div></div>';
  assert.strictEqual(Core.detectFileType('search-history.json', searchJson), 'searchHistory');
  assert.strictEqual(Core.detectFileType('archive_browser.html', archiveHtml), 'unknown');
  assert.strictEqual(Core.detectFileType('search-history.html', searchHtml), 'unknown');
  const bomJson = '\ufeff' + histText;
  assert.strictEqual(Core.detectFileType('watch-history.json', bomJson), 'historyJSON');
  assert.strictEqual(Core.parseHistoryJSON(bomJson).error, null);
});

check('playlist CSV: handles older 2-section metadata header and month-first/Japanese timestamps', () => {
  const legacyCsv = [
    'Playlist ID,Channel ID,Time Created,Time Updated,Title,Description,Visibility',
    'PLsynthetic00000001,UCsynthetic00000001,2020-01-01 00:00:00 UTC,2025-01-01 00:00:00 UTC,ElevenChars,,Private',
    '',
    'Video ID,Time Added',
    'AAAAAAAAAAA,"Jan 5, 2025, 1:02:03 PM UTC"',
    'BBBBBBBBBBB,"Jan 10, 2025, 10:00:00 AM JST"'
  ].join('\r\n');
  assert.strictEqual(Core.detectFileType('legacy.csv', legacyCsv), 'playlist');
  const pl = Core.parsePlaylist(legacyCsv, 'legacy');
  assert.strictEqual(pl.items.length, 2);
  assert.strictEqual(pl.items[0].videoId, 'AAAAAAAAAAA');
  assert.strictEqual(pl.items[0].addedAt, 'Jan 5, 2025, 1:02:03 PM UTC');
  assert.strictEqual(pl.items[1].addedAt, 'Jan 10, 2025, 10:00:00 AM JST');

  const jaCsv = '動画 ID,追加日時\nAAAAAAAAAAA,2025年1月5日 12:34:56 JST\n';
  assert.strictEqual(Core.detectFileType('ja.csv', jaCsv), 'playlist');
});

check('music library CSV: handles Japanese headers and multiple Artist Name columns', () => {
  const multiArtistCsv = [
    'Video ID,Song Title,Album Title,Artist Name 1,Artist Name 2',
    'YYYYYYYYYYY,Duet Track,Album X,Artist One,Artist Two'
  ].join('\n');
  assert.strictEqual(Core.detectFileType('songs.csv', multiArtistCsv), 'musicLibrary');
  const m1 = Core.parseMusicLibrary(multiArtistCsv);
  assert.strictEqual(m1.songs[0].title, 'Duet Track');
  assert.strictEqual(m1.songs[0].album, 'Album X');
  assert.strictEqual(m1.songs[0].artist, 'Artist One, Artist Two');

  const jaMusicCsv = '動画 ID,曲,アルバム,アーティスト\nZZZZZZZZZZZ,合成曲,合成盤,合成歌手\n';
  const m2 = Core.parseMusicLibrary(jaMusicCsv);
  assert.strictEqual(m2.songs[0].title, '合成曲');
  assert.strictEqual(m2.songs[0].artist, '合成歌手');
});

check('buildDictionary backfills missing channel from later history entry for same videoId', () => {
  const d = Core.buildDictionary([
    { videoId: 'AAAAAAAAAAA', title: 'Title A', channel: null, isAd: false, deletedWithId: false, deletedWithoutId: false },
    { videoId: 'AAAAAAAAAAA', title: 'Title A', channel: 'Channel A', isAd: false, deletedWithId: false, deletedWithoutId: false }
  ], []);
  assert.strictEqual(d.fromHistory['AAAAAAAAAAA'].channelOrArtist, 'Channel A');
});

/* --- search history exclusion + breakdown stats --- */
const searchJson = JSON.stringify([
  {
    header: 'YouTube', title: '合成クエリ',
    titleUrl: 'https://www.youtube.com/results?search_query=synthetic',
    time: '2026-12-01T00:00:00.000Z', products: ['YouTube'],
    activityControls: ['YouTube の検索履歴', 'YouTube の再生履歴']
  },
  {
    header: 'YouTube', title: 'Watched Synthetic Cats Video',
    titleUrl: 'https://www.youtube.com/watch?v=AAAAAAAAAAA',
    time: '2026-12-02T00:00:00.000Z', products: ['YouTube'],
    subtitles: [{ name: 'Synthetic Channel', url: 'https://www.youtube.com/channel/UCsynthetic' }],
    activityControls: ['YouTube の再生履歴']
  }
]);
check('pure search-history JSON is detected as searchHistory', () => {
  const pure = JSON.stringify([JSON.parse(searchJson)[0]]);
  assert.strictEqual(Core.detectFileType('search-history.json', pure), 'searchHistory');
});
check('mixed JSON is detected as historyJSON and search entries are excluded with a count', () => {
  assert.strictEqual(Core.detectFileType('watch-history.json', searchJson), 'historyJSON');
  const r = Core.parseHistoryJSON(searchJson);
  assert.strictEqual(r.error, null);
  assert.strictEqual(r.searchExcluded, 1);
  assert.strictEqual(r.entries.length, 1);
  assert.strictEqual(r.entries[0].videoId, 'AAAAAAAAAAA');
});
check('historyStats reports the coverage range', () => {
  const r = Core.parseHistoryJSON(searchJson);
  const s = Core.historyStats(r.entries);
  assert.strictEqual(s.rangeFrom, '2026-12-02T00:00:00.000Z');
  assert.strictEqual(s.rangeTo, '2026-12-02T00:00:00.000Z');
});
check('enrichPlaylists reports notInHistory and the in-range completion rate', () => {
  const dict = Core.buildDictionary([
    { videoId: 'AAAAAAAAAAA', title: 'Title A', channel: 'Channel A', time: '2026-12-02T00:00:00.000Z', isAd: false, deletedWithId: false, deletedWithoutId: false }
  ], []);
  const en = Core.enrichPlaylists([
    { name: 'P', items: [
      { videoId: 'AAAAAAAAAAA', addedAt: '2026-12-03T00:00:00+00:00' },
      { videoId: 'ZZZZZZZZZZZ', addedAt: '2026-12-03T00:00:00+00:00' },
      { videoId: 'YYYYYYYYYYY', addedAt: '2020-01-01T00:00:00+00:00' }
    ] }
  ], dict);
  assert.strictEqual(en.stats.notInHistory, 2);
  assert.strictEqual(en.stats.inRangeTotal, 2);
  assert.strictEqual(en.stats.inRangeCompleted, 1);
  assert.strictEqual(en.stats.inRangeRate, 0.5);
});

console.log('\nAll ' + passed + ' checks passed.');
