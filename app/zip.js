/*
 * Watch History ETL - minimal ZIP reader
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

  var EOCD_MIN_SIZE = 22;
  var EOCD_MAX_COMMENT = 65535;
  var MAX_CENTRAL_DIR_BYTES = MAX_ENTRY_UNCOMPRESSED; // guard against corrupt huge CD size

  function toUint8Array(buf) {
    if (buf instanceof Uint8Array) return buf;
    return new Uint8Array(buf);
  }

  function createBufferSource(buffer) {
    var bytes = toUint8Array(buffer);
    return {
      size: bytes.byteLength,
      read: function (offset, length) {
        return bytes.subarray(offset, offset + length);
      }
    };
  }

  function createBlobSource(blob) {
    if (!blob || typeof blob.size !== 'number' || typeof blob.slice !== 'function') {
      throw new Error('Blob/Fileソースが不正です');
    }
    return {
      size: blob.size,
      read: function (offset, length) {
        return blob.slice(offset, offset + length).arrayBuffer().then(function (buf) {
          return new Uint8Array(buf);
        });
      }
    };
  }

  function validateSource(source) {
    if (!source || typeof source.size !== 'number' || !isFinite(source.size) || source.size < 0 ||
        typeof source.read !== 'function') {
      throw new Error('ZIP読み込みソースが不正です');
    }
  }

  function readSlice(source, offset, length) {
    if (offset < 0 || length < 0 || offset + length > source.size) {
      return Promise.reject(new Error('ZIPの読み込み範囲がファイルサイズを超えています'));
    }
    if (length === 0) return Promise.resolve(new Uint8Array(0));
    return Promise.resolve()
      .then(function () { return source.read(offset, length); })
      .then(function (chunk) {
        var bytes = toUint8Array(chunk);
        if (bytes.byteLength < length) {
          throw new Error('ZIPの読み込みが途中で終了しました');
        }
        return bytes.byteLength === length ? bytes : bytes.subarray(0, length);
      });
  }

  function findEndOfCentralDirectory(view) {
    var len = view.byteLength;
    var min = Math.max(0, len - EOCD_MIN_SIZE - EOCD_MAX_COMMENT);
    for (var i = len - EOCD_MIN_SIZE; i >= min; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        var commentLen = view.getUint16(i + 20, true);
        if (i + EOCD_MIN_SIZE + commentLen === len) return i;
      }
    }
    return -1;
  }

  function parseEOCD(tailBytes, tailOffset, totalSize) {
    var view = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength);
    var eocd = findEndOfCentralDirectory(view);
    if (eocd < 0) return null;
    var diskNumber = view.getUint16(eocd + 4, true);
    var cdStartDisk = view.getUint16(eocd + 6, true);
    var count = view.getUint16(eocd + 10, true);
    var cdSize = view.getUint32(eocd + 12, true);
    var cdOffset = view.getUint32(eocd + 16, true);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new Error('ZIP64形式のZIPは未対応です');
    }
    if (diskNumber !== 0 || cdStartDisk !== 0) {
      throw new Error('分割アーカイブ（マルチディスクZIP）は未対応です');
    }
    var eocdAbsOffset = tailOffset + eocd;
    if (cdOffset + cdSize > totalSize || cdOffset + cdSize > eocdAbsOffset) {
      throw new Error('ZIPのセントラルディレクトリが壊れています');
    }
    if (cdSize > MAX_CENTRAL_DIR_BYTES) {
      throw new Error('ZIPのセントラルディレクトリが上限サイズを超えています');
    }
    return { count: count, cdSize: cdSize, cdOffset: cdOffset, eocdOffset: eocdAbsOffset };
  }

  function parseCentralDirectory(cdBytes, count) {
    var view = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);
    var decoder = new TextDecoder('utf-8');
    var entries = [];
    var offset = 0;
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
      var nameBytes = cdBytes.subarray(offset + 46, offset + 46 + nameLen);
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

  // List entries from the central directory of a ZIP held in an ArrayBuffer
  // (or Uint8Array / Buffer). Returns [{name, method, flags, compressedSize,
  // uncompressedSize, localHeaderOffset, isDirectory, zip64, encrypted}].
  function listEntries(buffer) {
    var bytes = toUint8Array(buffer);
    var meta = parseEOCD(bytes, 0, bytes.byteLength);
    if (!meta) throw new Error('ZIPの終端レコードが見つかりませんでした');
    var cdBytes = bytes.subarray(meta.cdOffset, meta.cdOffset + meta.cdSize);
    return parseCentralDirectory(cdBytes, meta.count);
  }

  // List entries using partial reads from a `{size, read(offset, length)}` source.
  // Reads only the EOCD tail (22 bytes fast path, up to 65557 bytes if commented)
  // and the Central Directory range, never touching entry payloads.
  function listEntriesFromSource(source) {
    try {
      validateSource(source);
    } catch (e) {
      return Promise.reject(e);
    }
    if (source.size < EOCD_MIN_SIZE) {
      return Promise.reject(new Error('ZIPの終端レコードが見つかりませんでした'));
    }
    var fastOffset = source.size - EOCD_MIN_SIZE;
    return readSlice(source, fastOffset, EOCD_MIN_SIZE).then(function (tail22) {
      var meta = parseEOCD(tail22, fastOffset, source.size);
      if (meta) return meta;
      if (source.size === EOCD_MIN_SIZE) {
        throw new Error('ZIPの終端レコードが見つかりませんでした');
      }
      var maxTail = Math.min(source.size, EOCD_MIN_SIZE + EOCD_MAX_COMMENT);
      var tailOffset = source.size - maxTail;
      return readSlice(source, tailOffset, maxTail).then(function (tailBytes) {
        var found = parseEOCD(tailBytes, tailOffset, source.size);
        if (!found) throw new Error('ZIPの終端レコードが見つかりませんでした');
        return found;
      });
    }).then(function (meta) {
      return readSlice(source, meta.cdOffset, meta.cdSize).then(function (cdBytes) {
        return parseCentralDirectory(cdBytes, meta.count);
      });
    });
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

  // Extract one entry using partial reads from a `{size, read(offset, length)}` source.
  // Reads only the 30-byte local header and the entry's compressed payload.
  // `inflateRaw` takes a Uint8Array (and optional maxBytes) and returns a
  // Promise<Uint8Array> (or Uint8Array). Stored entries ignore it.
  // Optional `options.maxBytes` enforces an upper bound on actual output bytes.
  function extractEntryFromSource(source, entry, inflateRaw, options) {
    try {
      validateSource(source);
    } catch (e) {
      return Promise.reject(e);
    }
    var maxBytes = (options && typeof options.maxBytes === 'number' &&
      isFinite(options.maxBytes) && options.maxBytes >= 0)
      ? options.maxBytes : MAX_ENTRY_UNCOMPRESSED;
    if (entry.method !== 0 && entry.method !== 8) {
      return Promise.reject(new Error('圧縮方式 ' + entry.method + ' は未対応です'));
    }
    if (entry.method === 8 && typeof inflateRaw !== 'function') {
      return Promise.reject(new Error('この環境では deflate の展開ができません'));
    }
    var off = entry.localHeaderOffset;
    if (typeof off !== 'number' || !isFinite(off) || off < 0 || off + 30 > source.size) {
      return Promise.reject(new Error('ローカルヘッダが見つかりません: ' + entry.displayName));
    }
    return readSlice(source, off, 30).then(function (headerBytes) {
      var view = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
      if (view.getUint32(0, true) !== 0x04034b50) {
        throw new Error('ローカルヘッダが見つかりません: ' + entry.displayName);
      }
      var nameLen = view.getUint16(26, true);
      var extraLen = view.getUint16(28, true);
      var dataStart = off + 30 + nameLen + extraLen;
      if (typeof entry.compressedSize !== 'number' || !isFinite(entry.compressedSize) ||
          entry.compressedSize < 0 || dataStart > source.size ||
          dataStart + entry.compressedSize > source.size) {
        throw new Error('圧縮データの範囲がZIPファイルサイズを超えています: ' + entry.displayName);
      }
      if (entry.method === 0 && entry.compressedSize > maxBytes) {
        throw new Error('展開後サイズが上限（' + formatBytes(maxBytes) + '）を超えました: ' + entry.displayName);
      }
      return readSlice(source, dataStart, entry.compressedSize);
    }).then(function (data) {
      if (entry.method === 0) {
        if (data.byteLength > maxBytes) {
          throw new Error('展開後サイズが上限（' + formatBytes(maxBytes) + '）を超えました: ' + entry.displayName);
        }
        return new Uint8Array(data);
      }
      return Promise.resolve()
        .then(function () { return inflateRaw(new Uint8Array(data), maxBytes); })
        .then(function (out) {
          var arr = toUint8Array(out);
          if (arr.byteLength > maxBytes) {
            throw new Error('展開後サイズが上限（' + formatBytes(maxBytes) + '）を超えました: ' + entry.displayName);
          }
          return arr;
        });
    });
  }

  // Extract one entry from an in-memory ArrayBuffer / Uint8Array / Buffer.
  function extractEntry(buffer, entry, inflateRaw, options) {
    return extractEntryFromSource(createBufferSource(buffer), entry, inflateRaw, options);
  }

  var api = {
    MAX_ENTRY_UNCOMPRESSED: MAX_ENTRY_UNCOMPRESSED,
    MAX_TOTAL_UNCOMPRESSED: MAX_TOTAL_UNCOMPRESSED,
    TARGET_EXTENSIONS: TARGET_EXTENSIONS,
    isTargetEntry: isTargetEntry,
    sanitizeDisplayName: sanitizeDisplayName,
    createBufferSource: createBufferSource,
    createBlobSource: createBlobSource,
    listEntries: listEntries,
    listEntriesFromSource: listEntriesFromSource,
    planExtraction: planExtraction,
    extractEntry: extractEntry,
    extractEntryFromSource: extractEntryFromSource,
    formatBytes: formatBytes
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.TakeoutZip = api;
})(typeof window !== 'undefined' ? window : globalThis);
