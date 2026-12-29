/*
 * Watch History ETL - core logic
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
    var src = text.replace(/^\ufeff/, '');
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
        if (src[i + 1] === '\n') i++;
        row.push(field); field = '';
        rows.push(row); row = [];
      } else field += c;
    }
    if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
    return rows.filter(function (r) {
      return r.length > 1 || (r.length === 1 && r[0].trim() !== '');
    });
  }

  function maxRowWidth(rows) {
    var max = 0;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].length > max) max = rows[i].length;
    }
    return max;
  }

  function csvEscape(v) {
    var s = safeStr(v);
    // Spreadsheet formula-injection guard: a cell starting with =, +, - or @
    // can be interpreted as a formula when opened in Excel etc.
    if (/^[=+\-@\t]/.test(s)) s = "'" + s;
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function toCSV(headers, rows) {
    var lines = [headers.map(csvEscape).join(',')];
    rows.forEach(function (r) { lines.push(r.map(csvEscape).join(',')); });
    return lines.join('\r\n') + '\r\n';
  }

  /* ------------- column detection by content, not header names ------------- */
  function findFirstVideoIdRow(rows, col) {
    for (var i = 0; i < rows.length; i++) {
      if (isVideoId((rows[i][col] || '').trim())) return i;
    }
    return -1;
  }

  function detectVideoIdColumn(rows) {
    if (!rows.length) return -1;
    var width = maxRowWidth(rows);
    var best = -1, bestRatio = 0, bestHits = 0;
    for (var col = 0; col < width; col++) {
      var total = 0, hit = 0;
      var firstIdRow = -1;
      for (var rIdx = 0; rIdx < rows.length; rIdx++) {
        var v = (rows[rIdx][col] || '').trim();
        if (v) {
          total++;
          if (isVideoId(v)) {
            if (firstIdRow < 0) firstIdRow = rIdx;
            hit++;
          }
        }
      }
      if (hit === 0) continue;
      var ratio = total > 0 ? hit / total : 0;
      // Allow a few leading metadata/sub-header rows (older Takeout playlist CSV format).
      if (firstIdRow > 0 && firstIdRow <= 5) {
        var remRows = rows.length - firstIdRow;
        var suffixRatio = remRows > 0 ? hit / remRows : 0;
        if (suffixRatio > ratio) ratio = suffixRatio;
      }
      if (ratio > bestRatio || (ratio === bestRatio && hit > bestHits)) {
        bestRatio = ratio;
        bestHits = hit;
        best = col;
      }
    }
    return bestRatio >= 0.5 ? best : -1;
  }

  function looksLikeDate(v) {
    var s = safeStr(v).trim();
    if (!s) return false;
    if (/^\d{4}-\d{1,2}-\d{1,2}([T ]\d{1,2}:\d{2})?/.test(s)) return true;
    if (/^\d{4}\/\d{1,2}\/\d{1,2}/.test(s)) return true;
    if (/^\d{4}年\d{1,2}月\d{1,2}日/.test(s)) return true;
    // English Takeout timestamps: "2025 Jan 05, 01:02:03 PM UTC",
    // "Jan 5, 2025, 1:02:03 PM UTC", "Jan 10, 2025, 10:00:00 AM JST", "5 Jan 2025".
    if (/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/i.test(s) && /\b\d{4}\b/.test(s)) {
      if (!isNaN(Date.parse(s))) return true;
      var withoutTz = s.replace(/\s+[A-Z]{2,5}$/, '');
      if (withoutTz !== s && !isNaN(Date.parse(withoutTz))) return true;
    }
    return false;
  }

  function detectDateColumn(rows, excludeCol) {
    if (!rows.length) return -1;
    var targetRows = rows;
    if (typeof excludeCol === 'number' && excludeCol >= 0) {
      var idRows = rows.filter(function (r) { return isVideoId((r[excludeCol] || '').trim()); });
      if (idRows.length) targetRows = idRows;
    }
    var width = maxRowWidth(targetRows);
    var best = -1, bestRatio = 0;
    for (var col = 0; col < width; col++) {
      if (col === excludeCol) continue;
      var total = 0, hit = 0;
      targetRows.forEach(function (r) {
        var v = (r[col] || '').trim();
        if (v) { total++; if (looksLikeDate(v)) hit++; }
      });
      if (total > 0 && hit / total > bestRatio) { bestRatio = hit / total; best = col; }
    }
    return bestRatio >= 0.5 ? best : -1;
  }

  // Split a parsed CSV into header row (if present) and data rows.
  // Supports both a single header row and a few leading metadata/sub-header rows.
  function splitHeader(rows, idCol) {
    if (!rows.length) return { header: null, data: [] };
    if (idCol >= 0) {
      var firstIdRow = findFirstVideoIdRow(rows, idCol);
      if (firstIdRow === 0) return { header: null, data: rows };
      if (firstIdRow > 0) return { header: rows[firstIdRow - 1], data: rows.slice(firstIdRow) };
      return { header: rows[0], data: rows.slice(1) };
    }
    return { header: null, data: rows };
  }

  /* ---------------- watch history: JSON ---------------- */
  var DELETED_TITLE_RE = /^(?:\[?(?:deleted video|private video|unavailable video|削除された動画|非公開動画|非公開の動画)\]?|a video that has been removed|a private video|a deleted video)$/i;

  function isYoutubeHost(host) {
    return /(^|\.)youtube\.com$|(^|\.)youtu\.be$/i.test(safeStr(host));
  }

  function extractVideoIdFromUrl(urlStr) {
    var s = safeStr(urlStr).trim();
    if (!s) return null;
    try {
      var u = new URL(s);
      if (!isYoutubeHost(u.hostname)) return null;
      var v = u.searchParams.get('v');
      if (isVideoId(v || '')) return v.trim();
      var seg = u.pathname.split('/').filter(Boolean);
      // youtu.be/<id>
      if (/(^|\.)youtu\.be$/i.test(u.hostname)) {
        if (seg.length && isVideoId(seg[0])) return seg[0];
        return null;
      }
      // youtube.com/shorts/<id>, /embed/<id>, /live/<id>, /v/<id>
      if (seg.length >= 2 && /^(shorts|embed|live|v)$/i.test(seg[0]) && isVideoId(seg[1])) {
        return seg[1];
      }
      return null;
    } catch (e) {
      if (!/youtube\.com|youtu\.be/i.test(s)) return null;
      var m = s.match(/[?&]v=([A-Za-z0-9_-]{11})/);
      return m ? m[1] : null;
    }
  }

  function normalizeHistoryTitle(rawTitle) {
    var t = safeStr(rawTitle).trim();
    t = t.replace(/^Watched[\s\u00a0]+/, '');
    t = t.replace(/[\s\u3000]*を視聴しました$/, '');
    return t.trim();
  }

  function entryContainsAdsMarker(entry) {
    if (!entry || !Array.isArray(entry.details)) return false;
    for (var i = 0; i < entry.details.length; i++) {
      var item = entry.details[i];
      if (item && typeof item.name === 'string' && /Google Ads|Google\s*広告/i.test(item.name)) {
        return true;
      }
    }
    return false;
  }

  function classifyEntry(entry, videoId, channel, titleUrl) {
    var signals = [];
    if (entry && entry.header === 'YouTube Music') signals.push('header');
    var host = '';
    if (titleUrl) { try { host = new URL(titleUrl).hostname; } catch (e) { host = ''; } }
    if (host === 'music.youtube.com') signals.push('music-domain');
    if (channel && / - (?:Topic|トピック)$/.test(channel)) signals.push('topic-channel');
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
    try { data = JSON.parse(safeStr(text).replace(/^\ufeff/, '')); } catch (e) { return { entries: [], error: 'JSON parse failed: ' + e.message }; }
    if (!Array.isArray(data)) return { entries: [], error: 'watch history JSON is not an array' };
    var searchExcluded = 0;
    data = data.filter(function (raw) {
      if (isSearchHistoryItem(raw)) { searchExcluded++; return false; }
      return true;
    });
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
      var titleIsDeletedMarker = DELETED_TITLE_RE.test(title);
      if (videoId && (titleIsUrl || (!channel && title === safeStr(titleUrl)) || titleIsDeletedMarker)) {
        deletedWithId = true;
      }
      if (!videoId && !titleUrl &&
          (titleIsDeletedMarker ||
           /video that has been removed|削除された動画|非公開(?:の)?動画/i.test(safeStr(entry.title)))) {
        deletedWithoutId = true;
      }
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
    return { entries: entries, error: null, searchExcluded: searchExcluded };
  }

  /* ---------------- watch history: HTML (simple parser) ---------------- */
  function decodeEntities(s) {
    return safeStr(s)
      .replace(/&#x([0-9a-fA-F]+);/g, function (_, hex) {
        var cp = parseInt(hex, 16);
        return (cp >= 0 && cp <= 0x10ffff) ? String.fromCodePoint(cp) : _;
      })
      .replace(/&#(\d+);/g, function (_, dec) {
        var cp = parseInt(dec, 10);
        return (cp >= 0 && cp <= 0x10ffff) ? String.fromCodePoint(cp) : _;
      })
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');
  }
  function stripTags(s) { return decodeEntities(safeStr(s).replace(/<[^>]*>/g, '')).trim(); }

  // Simple parser for the Takeout watch-history HTML shape: repeated outer-cell
  // (or content-cell) blocks whose first watch anchor is the video title,
  // optionally followed by a channel anchor and a caption/details cell.
  function parseHistoryHTML(text) {
    var src = safeStr(text).replace(/^\ufeff/, '');
    var entries = [];
    var blocks = src.split(/class="[^"]*outer-cell[^"]*"/i);
    if (blocks.length <= 1) blocks = src.split(/class="[^"]*content-cell[^"]*"/i);
    var chunks = blocks.length > 1 ? blocks.slice(1) : [src];
    var anchorRe = /<a\b[^>]+href=(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/gi;
    chunks.forEach(function (chunk) {
      var headerMatch = chunk.match(/class="[^"]*header-cell[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
      var headerText = headerMatch ? stripTags(headerMatch[1]) : '';
      var anchors = [];
      var m;
      anchorRe.lastIndex = 0;
      while ((m = anchorRe.exec(chunk)) !== null) {
        var href = decodeEntities(m[1] !== undefined ? m[1] : m[2]);
        anchors.push({ href: href, text: stripTags(m[3]) });
      }
      var watch = null, channel = null;
      anchors.forEach(function (a) {
        var id = extractVideoIdFromUrl(a.href);
        if (id && !watch) watch = { id: id, title: a.text, url: a.href };
        else if (!channel && /channel\/|user\/|@/.test(a.href)) channel = a.text;
      });
      var captionMatch = chunk.match(/class="[^"]*mdl-typography--caption[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
      var isAd = captionMatch
        ? /From Google Ads|Google\s*広告/i.test(stripTags(captionMatch[1]))
        : /From Google Ads|Google\s*広告より/i.test(stripTags(chunk.replace(/<a\b[\s\S]*?<\/a>/gi, '')));
      if (watch) {
        var normTitle = normalizeHistoryTitle(watch.title);
        var titleIsUrl = /^https?:\/\//.test(normTitle);
        var deletedWithId = titleIsUrl || (!channel && normTitle === watch.url) || DELETED_TITLE_RE.test(normTitle);
        var cls = classifyEntry(headerText ? { header: headerText } : {}, watch.id, channel, watch.url);
        entries.push({
          videoId: watch.id,
          title: deletedWithId ? '' : normTitle,
          rawTitle: watch.title,
          channel: channel,
          time: null,
          kind: cls.kind, signals: cls.signals,
          isAd: isAd,
          deletedWithId: deletedWithId, deletedWithoutId: false
        });
      } else if (/削除された動画|非公開(?:の)?動画|video that has been removed|private video|deleted video/i.test(stripTags(chunk))) {
        entries.push({
          videoId: null, title: '', rawTitle: stripTags(chunk).slice(0, 80),
          channel: null, time: null, kind: 'unknown', signals: [],
          isAd: isAd, deletedWithId: false, deletedWithoutId: true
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
    var width = maxRowWidth(data);
    if (width - 1 >= 2) return { type: 'musicLibrary', rows: rows };
    return { type: 'unknown', rows: rows };
  }

  function parseMusicLibrary(text) {
    var rows = parseCSV(text);
    var idCol = detectVideoIdColumn(rows);
    if (idCol < 0) return { songs: [], error: 'no video ID column found' };
    var split = splitHeader(rows, idCol);
    var header = split.header;
    function headerCols(re) {
      var found = [];
      if (!header) return found;
      for (var i = 0; i < header.length; i++) {
        if (i !== idCol && re.test(header[i].trim())) found.push(i);
      }
      return found;
    }
    function headerCol(re) {
      var found = headerCols(re);
      return found.length ? found[0] : -1;
    }
    var titleCol = headerCol(/song|曲名|^曲$/i);
    if (titleCol < 0) titleCol = headerCol(/title|タイトル/i);
    var artistCols = headerCols(/artist|アーティスト/i);
    var albumCol = headerCol(/album|アルバム/i);
    var others = [];
    var width = maxRowWidth(rows);
    for (var i = 0; i < width; i++) if (i !== idCol) others.push(i);
    if (titleCol < 0) titleCol = others.length ? others[0] : -1;
    if (!artistCols.length && others.length >= 2) {
      var lastOther = others[others.length - 1];
      if (lastOther !== titleCol) artistCols = [lastOther];
    }
    if (albumCol < 0) {
      var mid = others.filter(function (c) { return c !== titleCol && artistCols.indexOf(c) === -1; });
      albumCol = mid.length ? mid[0] : -1;
    }
    var songs = split.data.map(function (r) {
      var artists = artistCols
        .map(function (c) { return (r[c] || '').trim(); })
        .filter(Boolean);
      return {
        videoId: (r[idCol] || '').trim(),
        title: titleCol >= 0 ? (r[titleCol] || '').trim() : '',
        album: albumCol >= 0 ? (r[albumCol] || '').trim() : '',
        artist: artists.join(', ')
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
  // Search-history entries share the watch-history JSON shape. Measured on a
  // real export (2026-12-28, aggregate structure only): in the search-history
  // file, most entries carry "YouTube の検索履歴" (search history) as their
  // FIRST activityControls element and a search-results titleUrl, while watch
  // entries carry the watch-history control first. Later activityControls
  // elements overlap between the two files, so only the first one is a
  // reliable signal, together with the results-URL shape.
  function isSearchHistoryItem(item) {
    if (!item || typeof item !== 'object') return false;
    if (Array.isArray(item.activityControls) && item.activityControls.length) {
      if (/検索履歴|search history/i.test(safeStr(item.activityControls[0]))) return true;
    }
    if (/(?:youtube\.com\/results|music\.youtube\.com\/search)/i.test(safeStr(item.titleUrl))) return true;
    return false;
  }

  function looksLikeWatchHistoryItem(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.titleUrl && extractVideoIdFromUrl(item.titleUrl)) return true;
    var rawTitle = safeStr(item.title).trim();
    if (/^Watched[\s\u00a0]|[\s\u3000]*を視聴しました$|削除された動画|非公開(?:の)?動画|video that has been removed/i.test(rawTitle)) {
      return true;
    }
    if (Array.isArray(item.activityControls)) {
      for (var i = 0; i < item.activityControls.length; i++) {
        if (/watch history|再生履歴/i.test(safeStr(item.activityControls[i]))) return true;
      }
    }
    return false;
  }

  function detectFileType(name, text) {
    var t = safeStr(text).replace(/^\ufeff/, '').trim();
    if (!t) return 'unknown';
    if (t[0] === '[' || t[0] === '{') {
      try {
        var d = JSON.parse(t);
        if (Array.isArray(d) && d.length) {
          var hasWatch = false, hasSearch = false;
          for (var i = 0; i < d.length; i++) {
            if (isSearchHistoryItem(d[i])) hasSearch = true;
            else if (looksLikeWatchHistoryItem(d[i])) hasWatch = true;
          }
          if (hasSearch && !hasWatch) return 'searchHistory';
          if (hasWatch) return 'historyJSON';
        }
      } catch (e) { /* fall through */ }
      return 'unknown';
    }
    if (t[0] === '<') {
      if (/(?:youtube\.com\/(?:watch\?[^"'\s]*v=|shorts\/|live\/|embed\/)|youtu\.be\/)[A-Za-z0-9_-]{11}/i.test(t)) {
        return 'historyHTML';
      }
      if (/class="[^"]*(?:outer-cell|content-cell)[^"]*"/i.test(t) &&
          /を視聴しました|Watched[\s\u00a0]|削除された動画|非公開(?:の)?動画|video that has been removed/i.test(t)) {
        return 'historyHTML';
      }
      return 'unknown';
    }
    return classifyCSV(text).type;
  }

  /* ---------------- dictionary + enrichment ---------------- */
  // Dictionary excludes ads and deleted entries (their titles are not real).
  function buildDictionary(historyEntries, songs) {
    var fromHistory = {}, fromMusic = {};
    var historyIds = {}, rangeFrom = null, rangeTo = null;
    (historyEntries || []).forEach(function (e) {
      if (!e) return;
      if (e.videoId) historyIds[e.videoId] = true;
      if (e.time) {
        if (!rangeFrom || e.time < rangeFrom) rangeFrom = e.time;
        if (!rangeTo || e.time > rangeTo) rangeTo = e.time;
      }
      if (!e.videoId || e.isAd || e.deletedWithId || e.deletedWithoutId) return;
      if (!e.title) return;
      if (!fromHistory[e.videoId]) {
        fromHistory[e.videoId] = { title: e.title, channelOrArtist: e.channel || '', watched: true };
      } else if (!fromHistory[e.videoId].channelOrArtist && e.channel) {
        fromHistory[e.videoId].channelOrArtist = e.channel;
      }
    });
    (songs || []).forEach(function (s) {
      if (!s || !s.videoId || !s.title) return;
      if (!fromMusic[s.videoId]) {
        fromMusic[s.videoId] = { title: s.title, channelOrArtist: s.artist || '', watched: !!fromHistory[s.videoId] };
      }
    });
    return {
      fromHistory: fromHistory, fromMusic: fromMusic,
      historyIds: historyIds,
      historyRange: { from: rangeFrom, to: rangeTo }
    };
  }

  function enrichPlaylists(playlists, dict) {
    var rows = [], unmatched = [];
    var stats = {
      total: 0, fromHistory: 0, fromMusic: 0, unmatched: 0,
      notInHistory: 0, inRangeTotal: 0, inRangeCompleted: 0, inRangeRate: 0
    };
    var rangeFromMs = dict.historyRange && dict.historyRange.from ? Date.parse(dict.historyRange.from) : NaN;
    (playlists || []).forEach(function (pl) {
      (pl.items || []).forEach(function (it) {
        stats.total++;
        var hit = null, source = '';
        if (dict.fromHistory[it.videoId]) { hit = dict.fromHistory[it.videoId]; source = 'history'; stats.fromHistory++; }
        else if (dict.fromMusic[it.videoId]) { hit = dict.fromMusic[it.videoId]; source = 'musicLibrary'; stats.fromMusic++; }
        else {
          stats.unmatched++;
          if (!dict.historyIds || !dict.historyIds[it.videoId]) stats.notInHistory++;
        }
        if (!isNaN(rangeFromMs) && it.addedAt) {
          var addedMs = Date.parse(it.addedAt);
          if (!isNaN(addedMs) && addedMs >= rangeFromMs) {
            stats.inRangeTotal++;
            if (hit) stats.inRangeCompleted++;
          }
        }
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
    stats.inRangeRate = stats.inRangeTotal ? stats.inRangeCompleted / stats.inRangeTotal : 0;
    return { rows: rows, unmatched: unmatched, stats: stats };
  }

  function historyStats(entries) {
    var s = {
      total: 0, adsExcluded: 0, video: 0, music: 0, unknown: 0,
      deletedWithId: 0, deletedWithoutId: 0, rangeFrom: null, rangeTo: null
    };
    (entries || []).forEach(function (e) {
      s.total++;
      if (e.time) {
        if (!s.rangeFrom || e.time < s.rangeFrom) s.rangeFrom = e.time;
        if (!s.rangeTo || e.time > s.rangeTo) s.rangeTo = e.time;
      }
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
    isSearchHistoryItem: isSearchHistoryItem,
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
