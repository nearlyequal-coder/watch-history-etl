/* Browser UI for Watch History ETL. All processing is local; no network calls. */
(function () {
  'use strict';
  var Core = window.TakeoutCore;
  var Zip = window.TakeoutZip;
  var state = { enriched: null };

  var fileInput = document.getElementById('fileInput');
  var fileList = document.getElementById('fileList');
  var fileErrors = document.getElementById('fileErrors');
  var zipInfo = document.getElementById('zipInfo');
  var statsEl = document.getElementById('stats');
  var previewEl = document.getElementById('preview');
  var btnEnriched = document.getElementById('downloadEnriched');
  var btnUnmatched = document.getElementById('downloadUnmatched');

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function download(filename, text) {
    var blob = new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  btnEnriched.addEventListener('click', function () {
    if (state.enriched) download('enriched-playlists.csv', Core.enrichedToCSV(state.enriched));
  });
  btnUnmatched.addEventListener('click', function () {
    if (state.enriched) download('unmatched-ids.csv', Core.unmatchedToCSV(state.enriched));
  });

  function hasDecompressionStream() {
    return typeof DecompressionStream !== 'undefined';
  }

  // Raw-deflate decompression using only the browser's standard feature,
  // aborting early if actual output bytes exceed maxBytes.
  function inflateRawBrowser(bytes, maxBytes) {
    var limit = typeof maxBytes === 'number' ? maxBytes : Zip.MAX_ENTRY_UNCOMPRESSED;
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    var reader = stream.getReader();
    var chunks = [];
    var total = 0;
    function pump() {
      return reader.read().then(function (res) {
        if (res.done) {
          var out = new Uint8Array(total);
          var offset = 0;
          chunks.forEach(function (c) { out.set(c, offset); offset += c.byteLength; });
          return out;
        }
        var chunk = res.value;
        total += chunk.byteLength;
        if (total > limit) {
          return reader.cancel().then(function () {
            throw new Error('展開後サイズが上限（' + Zip.formatBytes(limit) + '）を超えました');
          });
        }
        chunks.push(chunk);
        return pump();
      });
    }
    return pump();
  }

  function decodeText(bytes) {
    return new TextDecoder('utf-8').decode(bytes);
  }

  // Expand one selected .zip file into text inputs plus display notes using
  // partial reads (File.slice) so non-target entries are never read into memory.
  // `budget` tracks cumulative uncompressed bytes across multiple selected ZIPs.
  // Returns a Promise of {inputs, notes, errors}.
  function expandZipFile(file, budget) {
    var notes = [], errors = [], inputs = [];
    var source;
    try {
      source = Zip.createBlobSource(file);
    } catch (e) {
      errors.push(file.name + ': 読み込みに失敗しました: ' + e.message);
      return Promise.resolve({ inputs: inputs, notes: notes, errors: errors });
    }
    return Zip.listEntriesFromSource(source).then(function (entries) {
      var plan = Zip.planExtraction(entries, { alreadyPlannedBytes: budget.usedBytes });
      notes.push(file.name + ': 全' + entries.length + '件のエントリのうち対象 ' +
        plan.toExtract.length + '件を展開します（対象外 ' + plan.nonTargetCount +
        '件は読み込み・展開しませんでした）');
      plan.unsupported.forEach(function (u) {
        errors.push(file.name + ' / ' + u.entry.displayName + ': ' + u.reason);
      });
      plan.oversize.forEach(function (o) {
        errors.push(file.name + ' / ' + o.entry.displayName + ': ' + o.reason);
      });
      var needsDeflate = plan.toExtract.some(function (e) { return e.method === 8; });
      if (needsDeflate && !hasDecompressionStream()) {
        errors.push(file.name + ': このブラウザは DecompressionStream に対応していないため、' +
          'deflate圧縮のエントリを展開できません。ZIPを解凍してから中のファイルを直接選んでください。');
        plan.toExtract = plan.toExtract.filter(function (e) { return e.method === 0; });
      }
      var chain = Promise.resolve();
      plan.toExtract.forEach(function (entry) {
        chain = chain.then(function () {
          var remaining = Math.max(0, Zip.MAX_TOTAL_UNCOMPRESSED - budget.usedBytes);
          var maxBytes = Math.min(Zip.MAX_ENTRY_UNCOMPRESSED, remaining);
          return Zip.extractEntryFromSource(source, entry, inflateRawBrowser, { maxBytes: maxBytes }).then(function (bytes) {
            budget.usedBytes += bytes.byteLength;
            inputs.push({ name: entry.displayName, text: decodeText(bytes) });
          }).catch(function (e) {
            errors.push(file.name + ' / ' + entry.displayName + ': 展開に失敗しました: ' + e.message);
          });
        });
      });
      return chain.then(function () { return { inputs: inputs, notes: notes, errors: errors }; });
    }).catch(function (e) {
      errors.push(file.name + ': ZIPとして読み込めませんでした: ' + e.message);
      return { inputs: inputs, notes: notes, errors: errors };
    });
  }

  fileInput.addEventListener('change', function () {
    var files = Array.prototype.slice.call(fileInput.files || []);
    fileList.innerHTML = '';
    zipInfo.innerHTML = '';
    fileErrors.textContent = '';
    if (!files.length) return;
    var started = Date.now();
    var totalSize = files.reduce(function (n, f) { return n + f.size; }, 0);
    var historyEntries = [], songs = [], playlists = [], errors = [], kinds = [], zipNotes = [];
    var searchExcludedTotal = 0, searchHistoryFiles = 0;
    var zipBudget = { usedBytes: 0 };

    // First turn every selected file (plain or .zip) into text inputs.
    var inputsPromise = files.reduce(function (chain, f) {
      return chain.then(function (inputs) {
        if (/\.zip$/i.test(f.name)) {
          return expandZipFile(f, zipBudget).then(function (r) {
            zipNotes = zipNotes.concat(r.notes);
            errors = errors.concat(r.errors);
            return inputs.concat(r.inputs);
          });
        }
        return f.text().then(function (text) {
          return inputs.concat([{ name: f.name, text: text }]);
        }).catch(function (e) {
          errors.push(f.name + ': 読み込みに失敗しました: ' + e.message);
          return inputs;
        });
      });
    }, Promise.resolve([]));

    inputsPromise.then(function (inputs) {
      inputs.forEach(function (input) {
        var text = input.text;
        var baseName = input.name.split('/').pop();
        var type = Core.detectFileType(baseName, text);
        kinds.push(input.name + ' → ' + type);
        if (type === 'historyJSON') {
          var r = Core.parseHistoryJSON(text);
          if (r.error) errors.push(input.name + ': ' + r.error);
          else {
            historyEntries = historyEntries.concat(r.entries);
            searchExcludedTotal += r.searchExcluded || 0;
          }
        } else if (type === 'searchHistory') {
          searchHistoryFiles++;
          var rs = Core.parseHistoryJSON(text);
          if (!rs.error) {
            historyEntries = historyEntries.concat(rs.entries);
            searchExcludedTotal += rs.searchExcluded || 0;
          }
        } else if (type === 'historyHTML') {
          historyEntries = historyEntries.concat(Core.parseHistoryHTML(text).entries);
        } else if (type === 'musicLibrary') {
          var m = Core.parseMusicLibrary(text);
          if (m.error) errors.push(input.name + ': ' + m.error); else songs = songs.concat(m.songs);
        } else if (type === 'playlist') {
          var p = Core.parsePlaylist(text, baseName.replace(/\.csv$/i, ''));
          if (p.error) errors.push(input.name + ': ' + p.error); else playlists.push(p);
        } else {
          errors.push(input.name + ': 種別を推定できませんでした（未対応形式です）');
        }
      });

      zipNotes.forEach(function (n) {
        var li = document.createElement('li');
        li.textContent = n;
        zipInfo.appendChild(li);
      });
      kinds.forEach(function (k) {
        var li = document.createElement('li');
        li.textContent = k;
        fileList.appendChild(li);
      });
      fileErrors.textContent = errors.join('\n');

      var hs = Core.historyStats(historyEntries);
      var dict = Core.buildDictionary(historyEntries, songs);
      var enriched = Core.enrichPlaylists(playlists, dict);
      state.enriched = enriched;
      var s = enriched.stats;
      var pct = (s.total ? (s.completionRate * 100).toFixed(1) : '0.0') + '%';
      var elapsed = Date.now() - started;

      statsEl.innerHTML =
        '<table>' +
        '<tr><th>入力ファイル合計サイズ</th><td>' + totalSize.toLocaleString() + ' bytes</td></tr>' +
        '<tr><th>処理時間</th><td>' + elapsed.toLocaleString() + ' ms</td></tr>' +
        '<tr><th>視聴履歴の総件数</th><td>' + hs.total + '</td></tr>' +
        (hs.rangeFrom ? '<tr><th>視聴履歴のカバー期間</th><td>' + esc(hs.rangeFrom.slice(0, 10)) + ' 〜 ' + esc(hs.rangeTo.slice(0, 10)) + '</td></tr>' : '') +
        (searchExcludedTotal ? '<tr><th>検索履歴として対象外にした件数</th><td>' + searchExcludedTotal + '</td></tr>' : '') +
        '<tr><th>広告として除外した件数</th><td>' + hs.adsExcluded + '</td></tr>' +
        '<tr><th>YouTube と判定した件数</th><td>' + hs.video + '</td></tr>' +
        '<tr><th>YouTube Music と判定した件数</th><td>' + hs.music + '</td></tr>' +
        '<tr><th>判定できなかった件数</th><td>' + hs.unknown + '</td></tr>' +
        '<tr><th>削除動画（IDが残る）</th><td>' + hs.deletedWithId + '</td></tr>' +
        '<tr><th>削除動画（IDも消えた）</th><td>' + hs.deletedWithoutId + '</td></tr>' +
        '<tr><th>対象プレイリスト数</th><td>' + playlists.length + '</td></tr>' +
        '<tr><th>プレイリストの動画ID総件数</th><td>' + s.total + '</td></tr>' +
        '<tr><th>視聴履歴から補完</th><td>' + s.fromHistory + '</td></tr>' +
        '<tr><th>Music library から補完</th><td>' + s.fromMusic + '</td></tr>' +
        '<tr><th>補完できなかった件数</th><td>' + s.unmatched + '</td></tr>' +
        '<tr><th>補完できなかった内訳（視聴履歴に存在しない）</th><td>' + s.notInHistory + '</td></tr>' +
        '<tr><th>補完率</th><td>' + pct + '</td></tr>' +
        (s.inRangeTotal ? '<tr><th>期間内の補完率（追加日が履歴の期間内）</th><td>' + (s.inRangeRate * 100).toFixed(1) + '%（' + s.inRangeCompleted + ' / ' + s.inRangeTotal + '）</td></tr>' : '') +
        '</table>';

      btnEnriched.disabled = !s.total;
      btnUnmatched.disabled = !s.total;

      if (enriched.rows.length) {
        var html = '<h3>補完結果のプレビュー（先頭10件）</h3><table>' +
          '<tr><th>Video ID</th><th>タイトル</th><th>チャンネル / アーティスト</th><th>補完元</th></tr>';
        enriched.rows.slice(0, 10).forEach(function (r) {
          html += '<tr><td>' + esc(r.videoId) + '</td><td>' + esc(r.title) + '</td><td>' +
            esc(r.channelOrArtist) + '</td><td>' + esc(r.source) + '</td></tr>';
        });
        previewEl.innerHTML = html + '</table>';
      } else {
        previewEl.innerHTML = '';
      }
    });
  });
})();
