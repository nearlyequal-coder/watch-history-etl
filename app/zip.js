/*
 * Takeout整形MVP (仮) - minimal ZIP reader
 * Shared by the browser app (window.TakeoutZip) and Node tests (module.exports).
 *
 * No external dependencies and no network access. Entry listing, target
 * selection, size limits and name sanitizing are shared logic. Only the
 * raw-deflate decompression step is platform specific and is injected:
 *   - Browser: DecompressionStream('deflate-raw')
 *   - Node:    zlib.inflateRawSync
 *
 * Supported compression methods: 0 (stored) and 8 (deflate).
 * ZIP64 and encrypted entries are reported as unsupported.
 */
(function (global) {
  'use strict';

  var MAX_ENTRY_UNCOMPRESSED = 256 * 1024 * 1024; // 256 MB per entry
  var MAX_TOTAL_UNCOMPRESSED = 512 * 1024 * 1024; // 512 MB across one selection

  var TARGET_EXTENSIONS = ['.json', '.csv', '.html', '.htm'];

  function endsWith(s, suffix) {
    return s.length >= suffix.length && s.slice(-suffix.length) === suffix;
  }

  function extensionOf(name) {
    var base = String(name || '').split('/').pop().split('\\').pop();
    var dot = base.lastIndexOf('.');
    return dot >= 0 ? base.slice(dot).toLowerCase() : '';
  }

  function isTargetEntry(entry) {
    if (!entry || entry.isDirectory) return false;
    var name = String(entry.name || '');
    if (/(^|[\/\\])__MACOSX[\/\\]/.test(name)) return false;
    var base = name.split('/').pop().split('\\').pop();
    if (base.indexOf('._') === 0) return false;
    return TARGET_EXTENSIONS.indexOf(extensionOf(name)) !== -1;
  }

  // Never use a raw entry name as a file path: strip drive letters, leading
  // slashes and any ".." segments. The result is only used as a display name.
  function sanitizeDisplayName(name) {
    var s = String(name == null ? '' : name).replace(/\\/g, '/');
    s = s.replace(/^[A-Za-z]:/, '');
    var parts = s.split('/').filter(function (p) {
      return p !== '' && p !== '.' && p !== '..';
    });
    return parts.join('/') || '(名称なし)';
  }

  function findEndOfCentralDirectory(view) {
    var len = view.byteLength;
    var min = Math.max(0, len - 22 - 65535);
    for (var i = len - 22; i >= min; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        var commentLen = view.getUint16(i + 20, true);
        if (i + 22 + commentLen === len) return i;
      }
    }
    return -1;
  }

  // List entries from the central directory of a ZIP held in an ArrayBuffer
  // (or Uint8Array / Buffer). Returns [{name, method, flags, compressedSize,
  // uncompressedSize, localHeaderOffset, isDirectory, zip64, encrypted}].
  function listEntries(buffer) {
    var bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var eocd = findEndOfCentralDirectory(view);
    if (eocd < 0) throw new Error('ZIPの終端レコードが見つかりませんでした');
    var diskNumber = view.getUint16(eocd + 4, true);
    var cdStartDisk = view.getUint16(eocd + 6, true);
    var count = view.getUint16(eocd + 10, true);
    var cdSize = view.getUint32(eocd + 12, true);
    var offset = view.getUint32(eocd + 16, true);
    if (count === 0xffff || cdSize === 0xffffffff || offset === 0xffffffff) {
      throw new Error('ZIP64形式のZIPは未対応です');
    }
    if (diskNumber !== 0 || cdStartDisk !== 0) {
      throw new Error('分割アーカイブ（マルチディスクZIP）は未対応です');
    }
    var decoder = new TextDecoder('utf-8');
    var entries = [];
    for (var n = 0; n < count; n++) {
      if (offset + 46 > view.byteLength || view.getUint32(offset, true) !== 0x02014b50) {
        throw new Error('ZIPのセントラルディレクトリが壊れています');
      }
      var flags = view.getUint16(offset + 8, true);
      var method = view.getUint16(offset + 10, true);
      var compressedSize = view.getUint32(offset + 20, true);
      var uncompressedSize = view.getUint32(offset + 24, true);
      var nameLen = view.getUint16(offset + 28, true);
      var extraLen = view.getUint16(offset + 30, true);
      var commentLen = view.getUint16(offset + 32, true);
      var localHeaderOffset = view.getUint32(offset + 42, true);
      var nextOffset = offset + 46 + nameLen + extraLen + commentLen;
      if (nextOffset > view.byteLength) {
        throw new Error('ZIPのセントラルディレクトリが壊れています');
      }
      var nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLen);
      var name = decoder.decode(nameBytes);
      entries.push({
        name: name,
        displayName: sanitizeDisplayName(name),
        method: method,
        flags: flags,
        compressedSize: compressedSize,
        uncompressedSize: uncompressedSize,
        localHeaderOffset: localHeaderOffset,
        isDirectory: /[\/\\]$/.test(name),
        encrypted: (flags & 0x1) !== 0,
        zip64: compressedSize === 0xffffffff || uncompressedSize === 0xffffffff ||
               localHeaderOffset === 0xffffffff
      });
      offset = nextOffset;
    }
    return entries;
  }

  // Decide what to extract. Pure logic, shared by browser and Node.
  // Optional `options.alreadyPlannedBytes` carries cumulative size across
  // multiple ZIPs in one selection.
  // Returns {toExtract, unsupported:[{entry,reason}], oversize:[{entry,reason}],
  //          nonTargetCount, nonTargetNames, totalPlannedBytes, cumulativePlannedBytes}
  function planExtraction(entries, options) {
    var plan = { toExtract: [], unsupported: [], oversize: [], nonTargetCount: 0, nonTargetNames: [] };
    var initialTotal = (options && typeof options.alreadyPlannedBytes === 'number' &&
      isFinite(options.alreadyPlannedBytes) && options.alreadyPlannedBytes > 0)
      ? options.alreadyPlannedBytes : 0;
    var total = initialTotal;
    (entries || []).forEach(function (entry) {
      if (entry.isDirectory) return;
      if (!isTargetEntry(entry)) {
        plan.nonTargetCount++;
        plan.nonTargetNames.push(entry.displayName);
        return;
      }
      if (entry.zip64) {
        plan.unsupported.push({ entry: entry, reason: 'ZIP64形式のため未対応です' });
        return;
      }
      if (entry.encrypted) {
        plan.unsupported.push({ entry: entry, reason: '暗号化されているため未対応です' });
        return;
      }
      if (entry.method !== 0 && entry.method !== 8) {
        plan.unsupported.push({ entry: entry, reason: '圧縮方式 ' + entry.method + ' は未対応です' });
        return;
      }
      if (typeof entry.uncompressedSize !== 'number' || !isFinite(entry.uncompressedSize) || entry.uncompressedSize < 0) {
        plan.unsupported.push({ entry: entry, reason: '展開後サイズが不正です' });
        return;
      }
      if (entry.uncompressedSize > MAX_ENTRY_UNCOMPRESSED) {
        plan.oversize.push({
          entry: entry,
          reason: '展開後サイズが1件あたりの上限（' + formatBytes(MAX_ENTRY_UNCOMPRESSED) + '）を超えています'
        });
        return;
      }
      if (total + entry.uncompressedSize > MAX_TOTAL_UNCOMPRESSED) {
        plan.oversize.push({
          entry: entry,
          reason: '展開後サイズの合計が上限（' + formatBytes(MAX_TOTAL_UNCOMPRESSED) + '）を超えます'
        });
        return;
      }
      total += entry.uncompressedSize;
      plan.toExtract.push(entry);
    });
    plan.totalPlannedBytes = total - initialTotal;
    plan.cumulativePlannedBytes = total;
    return plan;
  }

  function formatBytes(n) {
    if (n >= 1024 * 1024) return Math.round(n / (1024 * 1024)) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' bytes';
  }

  // Extract one entry. `inflateRaw` is an injected function taking a
  // Uint8Array of raw deflate data (and optional maxBytes) and returning a
  // Promise<Uint8Array> (or a Uint8Array). Stored entries ignore it.
  // Optional `options.maxBytes` enforces an upper bound on actual output bytes.
  function extractEntry(buffer, entry, inflateRaw, options) {
    var bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var off = entry.localHeaderOffset;
    var maxBytes = (options && typeof options.maxBytes === 'number' &&
      isFinite(options.maxBytes) && options.maxBytes >= 0)
      ? options.maxBytes : MAX_ENTRY_UNCOMPRESSED;
    if (off + 30 > view.byteLength || view.getUint32(off, true) !== 0x04034b50) {
      return Promise.reject(new Error('ローカルヘッダが見つかりません: ' + entry.displayName));
    }
    var nameLen = view.getUint16(off + 26, true);
    var extraLen = view.getUint16(off + 28, true);
    var dataStart = off + 30 + nameLen + extraLen;
    if (dataStart > view.byteLength || dataStart + entry.compressedSize > view.byteLength) {
      return Promise.reject(new Error('圧縮データの範囲がZIPファイルサイズを超えています: ' + entry.displayName));
    }
    var data = bytes.subarray(dataStart, dataStart + entry.compressedSize);
    if (entry.method === 0) {
      if (data.byteLength > maxBytes) {
        return Promise.reject(new Error('展開後サイズが上限（' + formatBytes(maxBytes) + '）を超えました: ' + entry.displayName));
      }
      return Promise.resolve(new Uint8Array(data));
    }
    if (entry.method === 8) {
      if (typeof inflateRaw !== 'function') {
        return Promise.reject(new Error('この環境では deflate の展開ができません'));
      }
      return Promise.resolve()
        .then(function () { return inflateRaw(new Uint8Array(data), maxBytes); })
        .then(function (out) {
          var arr = out instanceof Uint8Array ? out : new Uint8Array(out);
          if (arr.byteLength > maxBytes) {
            throw new Error('展開後サイズが上限（' + formatBytes(maxBytes) + '）を超えました: ' + entry.displayName);
          }
          return arr;
        });
    }
    return Promise.reject(new Error('圧縮方式 ' + entry.method + ' は未対応です'));
  }

  var api = {
    MAX_ENTRY_UNCOMPRESSED: MAX_ENTRY_UNCOMPRESSED,
    MAX_TOTAL_UNCOMPRESSED: MAX_TOTAL_UNCOMPRESSED,
    TARGET_EXTENSIONS: TARGET_EXTENSIONS,
    isTargetEntry: isTargetEntry,
    sanitizeDisplayName: sanitizeDisplayName,
    listEntries: listEntries,
    planExtraction: planExtraction,
    extractEntry: extractEntry,
    formatBytes: formatBytes
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.TakeoutZip = api;
})(typeof window !== 'undefined' ? window : globalThis);
