/*
 * Takeout整形MVP (仮) - core logic
 * Shared by the browser app (window.TakeoutCore) and Node tests (module.exports).
 * No network access, no external dependencies. Null-safe throughout.
 */
(function (global) {
  'use strict';

  var VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

  function isVideoId(v) {
    return typeof v === 'string' && VIDEO_ID_RE.test(v.trim());
  }

  function safeStr(v) {
    if (v === null || v === undefined) return '';
    return String(v);
  }

  /* ---------------- CSV parsing (RFC4180-ish, BOM aware) ---------------- */
  function parseCSV(text) {
    if (typeof text !== 'string') return [];
    var src = text.replace(/^﻿/, '');
    var rows = [];
    var row = [];
    var field = '';
    var inQuotes = false;
    var i, c;
    for (i = 0; i < src.length; i++) {
      c = src[i];
      if (inQuotes) {
        if (c === '"') {
          if (src[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else field += c;
      } else if (c === '"') {
        inQuotes = true;
      } else if (c === ',') {
        row.push(field); field = '';
      } else if (c === '\n') {
        row.push(field); field = '';
        rows.push(row); row = [];
      } else if (c === '\r') {
        /* skip, handled by \n */
      } else field += c;
    }
    if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
    return rows.filter(function (r) {
      return r.length > 1 || (r.length === 1 && r[0].trim() !== '');
    });
  }

  function csvEscape(v) {
    var s = safeStr(v);
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function toCSV(headers, rows) {
    var lines = [headers.map(csvEscape).join(',')];
    rows.forEach(function (r) { lines.push(r.map(csvEscape).join(',')); });
    return lines.join('\r\n') + '\r\n';
  }

  /* ------------- column detection by content, not header names ------------- */
  function detectVideoIdColumn(rows) {
    if (!rows.length) return -1;
    var width = Math.max.apply(null, rows.map(function (r) { return r.length; }));
    var best = -1, bestRatio = 0;
    for (var col = 0; col < width; col++) {
      var total = 0, hit = 0;
      rows.forEach(function (r) {
        var v = (r[col] || '').trim();
        if (v) { total++; if (isVideoId(v)) hit++; }
      });
      if (total > 0 && hit / total > bestRatio) { bestRatio = hit / total; best = col; }
    }
    return bestRatio >= 0.5 ? best : -1;
  }

  function looksLikeDate(v) {
    var s = safeStr(v).trim();
    if (!s) return false;
    if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2})?/.test(s)) return true;
    if (/^\d{4}\/\d{1,2}\/\d{1,2}/.test(s)) return true;
    // Takeout playlist timestamps like "2025 Jan 05, 01:02:03 PM UTC" / Japanese dates
    if (/\d{4}.*(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|年)/.test(s) && /\d/.test(s)) {
      return !isNaN(Date.parse(s)) || /年/.test(s);
    }
    return false;
  }

  function detectDateColumn(rows, excludeCol) {
    if (!rows.length) return -1;
    var width = Math.max.apply(null, rows.map(function (r) { return r.length; }));
    var best = -1, bestRatio = 0;
    for (var col = 0; col < width; col++) {
      if (col === excludeCol) continue;
      var total = 0, hit = 0;
      rows.forEach(function (r) {
        var v = (r[col] || '').trim();
        if (v) { total++; if (looksLikeDate(v)) hit++; }
      });
      if (total > 0 && hit / total > bestRatio) { bestRatio = hit / total; best = col; }
    }
    return bestRatio >= 0.5 ? best : -1;
  }

  // Split a parsed CSV into header row (if present) and data rows.
  // A header row is one whose video-ID column does NOT contain a video ID.
  function splitHeader(rows, idCol) {
    if (!rows.length) return { header: null, data: [] };
    var first = rows[0];
    if (idCol >= 0 && !isVideoId((first[idCol] || '').trim())) {
      return { header: first, data: rows.slice(1) };
    }
    return { header: null, data: rows };
  }

  /* ---------------- watch history: JSON ---------------- */
  function extractVideoIdFromUrl(urlStr) {
    var s = safeStr(urlStr).trim();
    if (!s) return null;
    try {
      var u = new URL(s);
      var v = u.searchParams.get('v');
      if (isVideoId(v || '')) return v;
      // youtu.be/<id> form
      var seg = u.pathname.split('/').filter(Boolean);
      if (seg.length && isVideoId(seg[seg.length - 1])) return seg[seg.length - 1];
      return null;
    } catch (e) {
      var m = s.match(/[?&]v=([A-Za-z0-9_-]{11})/);
      return m ? m[1] : null;
    }
  }

  function normalizeHistoryTitle(rawTitle) {
    var t = safeStr(rawTitle).trim();
    if (t.indexOf('Watched ') === 0) t = t.slice('Watched '.length);
    var suffix = ' を視聴しました';
    if (t.slice(-suffix.length) === suffix) t = t.slice(0, -suffix.length);
    return t.trim();
  }

  function entryContainsAdsMarker(entry) {
    try { return JSON.stringify(entry).indexOf('Google Ads') !== -1; }
    catch (e) { return false; }
  }

  function classifyEntry(entry, videoId, channel, titleUrl) {
    var signals = [];
    if (entry && entry.header === 'YouTube Music') signals.push('header');
    var host = '';
    if (titleUrl) { try { host = new URL(titleUrl).hostname; } catch (e) { host = ''; } }
    if (host === 'music.youtube.com') signals.push('music-domain');
    if (channel && / - Topic$/.test(channel)) signals.push('topic-channel');
    if (signals.length) return { kind: 'music', signals: signals };
    if (entry && entry.header) return { kind: 'video', signals: [] };
    if (videoId || titleUrl) return { kind: 'video', signals: [] };
    return { kind: 'unknown', signals: [] };
  }

  // Returns normalized entries:
  // {videoId, title, channel, time, kind('video'|'music'|'unknown'), isAd,
  //  deletedWithId, deletedWithoutId}
  function parseHistoryJSON(text) {
    var data;
    try { data = JSON.parse(text); } catch (e) { return { entries: [], error: 'JSON parse failed: ' + e.message }; }
    if (!Array.isArray(data)) return { entries: [], error: 'watch history JSON is not an array' };
    var entries = data.map(function (raw) {
      var entry = (raw && typeof raw === 'object') ? raw : {};
      var titleUrl = safeStr(entry.titleUrl) || null;
      var videoId = titleUrl ? extractVideoIdFromUrl(titleUrl) : null;
      var title = normalizeHistoryTitle(entry.title);
      var channel = null;
      if (Array.isArray(entry.subtitles) && entry.subtitles.length &&
          entry.subtitles[0] && typeof entry.subtitles[0].name === 'string') {
        channel = entry.subtitles[0].name;
      }
      var isAd = entryContainsAdsMarker(entry);
      var deletedWithId = false, deletedWithoutId = false;
      var titleIsUrl = /^https?:\/\//.test(title);
      if (videoId && (titleIsUrl || !channel && title === safeStr(titleUrl))) deletedWithId = true;
      if (!videoId && !titleUrl &&
          (/video that has been removed/i.test(safeStr(entry.title)) ||
           /削除された動画/.test(safeStr(entry.title)))) deletedWithoutId = true;
      var cls = classifyEntry(entry, videoId, channel, titleUrl);
      return {
        videoId: videoId,
        title: (deletedWithId || deletedWithoutId) ? '' : title,
        rawTitle: title,
        channel: channel,
        time: safeStr(entry.time) || null,
        kind: cls.kind,
        signals: cls.signals,
        isAd: isAd,
        deletedWithId: deletedWithId,
        deletedWithoutId: deletedWithoutId
      };
    });
    return { entries: entries, error: null };
  }

  /* ---------------- watch history: HTML (simple parser) ---------------- */
  function decodeEntities(s) {
    return safeStr(s)
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
  }
  function stripTags(s) { return decodeEntities(safeStr(s).replace(/<[^>]*>/g, '')).trim(); }

  // Simple parser for the Takeout watch-history HTML shape: repeated blocks
  // whose first anchor is a watch URL (title), optionally followed by a
  // channel anchor. Blocks without a watch URL but containing a removed-video
  // notice count as deletedWithoutId.
  function parseHistoryHTML(text) {
    var src = safeStr(text);
    var entries = [];
    var blocks = src.split(/class="[^"]*content-cell[^"]*"/);
    var chunks = blocks.length > 1 ? blocks.slice(1) : [src];
    var anchorRe = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    chunks.forEach(function (chunk) {
      var anchors = [];
      var m;
      anchorRe.lastIndex = 0;
      while ((m = anchorRe.exec(chunk)) !== null) {
        anchors.push({ href: decodeEntities(m[1]), text: stripTags(m[2]) });
      }
      var watch = null, channel = null;
      anchors.forEach(function (a) {
        var id = extractVideoIdFromUrl(a.href);
        if (id && !watch) watch = { id: id, title: a.text, url: a.href };
        else if (!channel && /channel\/|user\/|@/.test(a.href)) channel = a.text;
      });
      if (watch) {
        var cls = classifyEntry({}, watch.id, channel, watch.url);
        entries.push({
          videoId: watch.id,
          title: normalizeHistoryTitle(watch.title),
          rawTitle: watch.title,
          channel: channel,
          time: null,
          kind: cls.kind, signals: cls.signals,
          isAd: /Google Ads/.test(chunk),
          deletedWithId: false, deletedWithoutId: false
        });
      } else if (/削除された動画|video that has been removed/i.test(stripTags(chunk))) {
        entries.push({
          videoId: null, title: '', rawTitle: stripTags(chunk).slice(0, 80),
          channel: null, time: null, kind: 'unknown', signals: [],
          isAd: false, deletedWithId: false, deletedWithoutId: true
        });
      }
    });
    return { entries: entries, error: null };
  }

  /* ---------------- CSV files: music library / playlists ---------------- */
  function classifyCSV(text) {
    var rows = parseCSV(text);
    if (!rows.length) return { type: 'unknown', rows: rows };
    var idColAll = detectVideoIdColumn(rows);
    var splitAll = splitHeader(rows, idColAll);
    var data = splitAll.data;
    if (!data.length || idColAll < 0) return { type: 'unknown', rows: rows };
    var dateCol = detectDateColumn(data, idColAll);
    // Playlists carry an added-at timestamp column; the music library does not.
    if (dateCol >= 0) return { type: 'playlist', rows: rows };
    var width = Math.max.apply(null, data.map(function (r) { return r.length; }));
    if (width - 1 >= 2) return { type: 'musicLibrary', rows: rows };
    return { type: 'unknown', rows: rows };
  }

  function parseMusicLibrary(text) {
    var rows = parseCSV(text);
    var idCol = detectVideoIdColumn(rows);
    if (idCol < 0) return { songs: [], error: 'no video ID column found' };
    var split = splitHeader(rows, idCol);
    var header = split.header;
    function headerCol(re) {
      if (!header) return -1;
      for (var i = 0; i < header.length; i++) if (re.test(header[i])) return i;
      return -1;
    }
    var titleCol = headerCol(/song|title|曲名|タイトル/i);
    var artistCol = headerCol(/artist|アーティスト/i);
    var albumCol = headerCol(/album|アルバム/i);
    var others = [];
    var width = Math.max.apply(null, rows.map(function (r) { return r.length; }));
    for (var i = 0; i < width; i++) if (i !== idCol) others.push(i);
    if (titleCol < 0) titleCol = others.length ? others[0] : -1;
    if (artistCol < 0) artistCol = others.length ? others[others.length - 1] : -1;
    if (albumCol < 0) {
      var mid = others.filter(function (c) { return c !== titleCol && c !== artistCol; });
      albumCol = mid.length ? mid[0] : -1;
    }
    var songs = split.data.map(function (r) {
      return {
        videoId: (r[idCol] || '').trim(),
        title: titleCol >= 0 ? (r[titleCol] || '').trim() : '',
        album: albumCol >= 0 ? (r[albumCol] || '').trim() : '',
        artist: artistCol >= 0 ? (r[artistCol] || '').trim() : ''
      };
    }).filter(function (s) { return isVideoId(s.videoId); });
    return { songs: songs, error: null };
  }

  function parsePlaylist(text, name) {
    var rows = parseCSV(text);
    var idCol = detectVideoIdColumn(rows);
    if (idCol < 0) return { name: name || '', items: [], error: 'no video ID column found' };
    var split = splitHeader(rows, idCol);
    var dateCol = detectDateColumn(split.data, idCol);
    var items = split.data.map(function (r) {
      return {
        videoId: (r[idCol] || '').trim(),
        addedAt: dateCol >= 0 ? (r[dateCol] || '').trim() : ''
      };
    }).filter(function (it) { return isVideoId(it.videoId); });
    return { name: name || '', items: items, error: null };
  }

  /* ---------------- file type detection by content ---------------- */
  function detectFileType(name, text) {
    var t = safeStr(text).replace(/^﻿/, '').trim();
    if (!t) return 'unknown';
    if (t[0] === '[' || t[0] === '{') {
      try {
        var d = JSON.parse(t);
        if (Array.isArray(d) && d.length && typeof d[0] === 'object' &&
            ('title' in d[0] || 'titleUrl' in d[0] || 'header' in d[0])) return 'historyJSON';
      } catch (e) { /* fall through */ }
      return 'unknown';
    }
    if (t[0] === '<') return 'historyHTML';
    return classifyCSV(text).type === 'unknown' ? 'unknown' : classifyCSV(text).type;
  }

  /* ---------------- dictionary + enrichment ---------------- */
  // Dictionary excludes ads and deleted entries (their titles are not real).
  function buildDictionary(historyEntries, songs) {
    var fromHistory = {}, fromMusic = {};
    (historyEntries || []).forEach(function (e) {
      if (!e || !e.videoId || e.isAd || e.deletedWithId || e.deletedWithoutId) return;
      if (!e.title) return;
      if (!fromHistory[e.videoId]) {
        fromHistory[e.videoId] = { title: e.title, channelOrArtist: e.channel || '', watched: true };
      }
    });
    (songs || []).forEach(function (s) {
      if (!s || !s.videoId || !s.title) return;
      if (!fromMusic[s.videoId]) {
        fromMusic[s.videoId] = { title: s.title, channelOrArtist: s.artist || '', watched: !!fromHistory[s.videoId] };
      }
    });
    return { fromHistory: fromHistory, fromMusic: fromMusic };
  }

  function enrichPlaylists(playlists, dict) {
    var rows = [], unmatched = [];
    var stats = { total: 0, fromHistory: 0, fromMusic: 0, unmatched: 0 };
    (playlists || []).forEach(function (pl) {
      (pl.items || []).forEach(function (it) {
        stats.total++;
        var hit = null, source = '';
        if (dict.fromHistory[it.videoId]) { hit = dict.fromHistory[it.videoId]; source = 'history'; stats.fromHistory++; }
        else if (dict.fromMusic[it.videoId]) { hit = dict.fromMusic[it.videoId]; source = 'musicLibrary'; stats.fromMusic++; }
        else stats.unmatched++;
        var row = {
          playlist: pl.name, videoId: it.videoId, addedAt: it.addedAt || '',
          title: hit ? hit.title : '', channelOrArtist: hit ? hit.channelOrArtist : '',
          source: source, watched: hit ? !!hit.watched : false
        };
        rows.push(row);
        if (!hit) unmatched.push(row);
      });
    });
    stats.completionRate = stats.total ? (stats.fromHistory + stats.fromMusic) / stats.total : 0;
    return { rows: rows, unmatched: unmatched, stats: stats };
  }

  function historyStats(entries) {
    var s = { total: 0, adsExcluded: 0, video: 0, music: 0, unknown: 0, deletedWithId: 0, deletedWithoutId: 0 };
    (entries || []).forEach(function (e) {
      s.total++;
      if (e.isAd) { s.adsExcluded++; return; }
      if (e.deletedWithId) s.deletedWithId++;
      if (e.deletedWithoutId) s.deletedWithoutId++;
      if (e.kind === 'music') s.music++;
      else if (e.kind === 'video') s.video++;
      else s.unknown++;
    });
    return s;
  }

  function enrichedToCSV(enriched) {
    return toCSV(
      ['Playlist', 'Video ID', 'Added At', 'Title', 'Channel / Artist', 'Source', 'Watched'],
      enriched.rows.map(function (r) {
        return [r.playlist, r.videoId, r.addedAt, r.title, r.channelOrArtist, r.source, r.watched ? 'yes' : ''];
      })
    );
  }

  function unmatchedToCSV(enriched) {
    return toCSV(
      ['Playlist', 'Video ID', 'Added At'],
      enriched.unmatched.map(function (r) { return [r.playlist, r.videoId, r.addedAt]; })
    );
  }

  var api = {
    VIDEO_ID_RE: VIDEO_ID_RE,
    isVideoId: isVideoId,
    parseCSV: parseCSV,
    toCSV: toCSV,
    detectVideoIdColumn: detectVideoIdColumn,
    detectDateColumn: detectDateColumn,
    extractVideoIdFromUrl: extractVideoIdFromUrl,
    normalizeHistoryTitle: normalizeHistoryTitle,
    parseHistoryJSON: parseHistoryJSON,
    parseHistoryHTML: parseHistoryHTML,
    classifyCSV: classifyCSV,
    parseMusicLibrary: parseMusicLibrary,
    parsePlaylist: parsePlaylist,
    detectFileType: detectFileType,
    buildDictionary: buildDictionary,
    enrichPlaylists: enrichPlaylists,
    historyStats: historyStats,
    enrichedToCSV: enrichedToCSV,
    unmatchedToCSV: unmatchedToCSV
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.TakeoutCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
