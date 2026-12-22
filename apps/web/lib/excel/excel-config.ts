import zlib from 'node:zlib';

if (typeof window !== 'undefined') {
  throw new Error('excel-config is strictly server-only.');
}

function parsePositiveInt(envVal: string | undefined, fallback: number): number {
  if (!envVal) return fallback;
  const parsed = Number(envVal);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export interface ExcelOperationalLimits {
  maxUploadBytes: number;
  maxDecompressedBytes: number;
  maxZipEntries: number;
  maxWorkbookRows: number;
  maxWorkbookSheets: number;
  maxEstimatedCells: number;
  maxSharedStrings: number;
  maxExportRows: number;
}

export function getExcelOperationalLimits(): ExcelOperationalLimits {
  return {
    maxUploadBytes: parsePositiveInt(
      process.env.PATIENT_IMPORT_MAX_UPLOAD_BYTES,
      10 * 1024 * 1024 // 10 MB
    ),
    maxDecompressedBytes: parsePositiveInt(
      process.env.PATIENT_IMPORT_MAX_DECOMPRESSED_BYTES,
      50 * 1024 * 1024 // 50 MB
    ),
    maxZipEntries: parsePositiveInt(process.env.PATIENT_IMPORT_MAX_ZIP_ENTRIES, 500),
    maxWorkbookRows: parsePositiveInt(process.env.PATIENT_IMPORT_MAX_ROWS, 5000),
    maxWorkbookSheets: parsePositiveInt(process.env.PATIENT_IMPORT_MAX_SHEETS, 10),
    maxEstimatedCells: parsePositiveInt(process.env.PATIENT_IMPORT_MAX_CELLS, 250_000),
    maxSharedStrings: parsePositiveInt(process.env.PATIENT_IMPORT_MAX_SHARED_STRINGS, 100_000),
    maxExportRows: parsePositiveInt(process.env.PATIENT_EXPORT_MAX_ROWS, 25_000),
  };
}

export const ALLOWED_XLSX_MIME_TYPES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream', // Some browsers/OS send octet-stream for .xlsx; magic bytes verify ZIP/XLSX
]);

/**
 * Verifies the uploaded buffer starts with the ZIP local file header (`PK\x03\x04`),
 * ensuring we never trust file extension or MIME type alone.
 */
export function hasXlsxZipMagicBytes(buffer: Buffer): boolean {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    return false;
  }
  return (
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  );
}

export interface ZipSafetyInspectionResult {
  ok: boolean;
  reason?:
    | 'INVALID_XLSX_ARCHIVE'
    | 'TOO_MANY_ZIP_ENTRIES'
    | 'ZIP_BOMB_DETECTED'
    | 'EXTERNAL_WORKBOOK_LINKS_NOT_ALLOWED';
  message?: string;
  entryCount?: number;
  totalUncompressedBytes?: number;
}

/**
 * Inspects the ZIP End of Central Directory and Central Directory headers
 * before ExcelJS decompresses anything, protecting against ZIP bombs and
 * external workbook link relationships.
 */
export function inspectXlsxZipSafety(
  buffer: Buffer,
  maxDecompressedBytes: number,
  maxZipEntries: number
): ZipSafetyInspectionResult {
  if (!hasXlsxZipMagicBytes(buffer) || buffer.length < 22) {
    return {
      ok: false,
      reason: 'INVALID_XLSX_ARCHIVE',
      message: 'Uploaded file is not a valid XLSX ZIP archive.',
    };
  }

  // Locate End of Central Directory signature PK\x05\x06 (search backwards up to 64KB + 22)
  const minOffset = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (
      buffer[i] === 0x50 &&
      buffer[i + 1] === 0x4b &&
      buffer[i + 2] === 0x05 &&
      buffer[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset === -1) {
    return {
      ok: false,
      reason: 'INVALID_XLSX_ARCHIVE',
      message: 'XLSX archive is missing a valid ZIP central directory.',
    };
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize > eocdOffset
  ) {
    return {
      ok: false,
      reason: 'INVALID_XLSX_ARCHIVE',
      message: 'Unsupported or malformed ZIP64/central directory structure.',
    };
  }

  if (totalEntries > maxZipEntries) {
    return {
      ok: false,
      reason: 'TOO_MANY_ZIP_ENTRIES',
      message: `XLSX archive contains too many entries (${totalEntries} > ${maxZipEntries}).`,
    };
  }

  let cursor = cdOffset;
  let totalHeaderUncompressedBytes = 0;
  let totalActualDecompressedBytes = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (
      cursor + 46 > eocdOffset ||
      buffer[cursor] !== 0x50 ||
      buffer[cursor + 1] !== 0x4b ||
      buffer[cursor + 2] !== 0x01 ||
      buffer[cursor + 3] !== 0x02
    ) {
      return {
        ok: false,
        reason: 'INVALID_XLSX_ARCHIVE',
        message: 'Corrupted ZIP central directory entry in XLSX archive.',
      };
    }

    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      return {
        ok: false,
        reason: 'ZIP_BOMB_DETECTED',
        message: 'ZIP64 oversized entries are not permitted in import workbooks.',
      };
    }

    totalHeaderUncompressedBytes += uncompressedSize;
    if (totalHeaderUncompressedBytes > maxDecompressedBytes) {
      return {
        ok: false,
        reason: 'ZIP_BOMB_DETECTED',
        message: `Decompressed workbook size exceeds maximum allowed limit (${Math.round(maxDecompressedBytes / (1024 * 1024))} MB).`,
      };
    }

    const nameEnd = cursor + 46 + fileNameLen;
    if (nameEnd > eocdOffset) {
      return {
        ok: false,
        reason: 'INVALID_XLSX_ARCHIVE',
        message: 'Truncated ZIP entry name in XLSX archive.',
      };
    }

    const entryName = buffer.toString('utf8', cursor + 46, nameEnd).toLowerCase();
    if (entryName.includes('externallinks/') || entryName.startsWith('xl/externallinks')) {
      return {
        ok: false,
        reason: 'EXTERNAL_WORKBOOK_LINKS_NOT_ALLOWED',
        message: 'External workbook links are not permitted in import workbooks.',
      };
    }

    // Actual bounded decompression from Local File Header (prevents spoofed CD headers)
    if (
      localHeaderOffset + 30 <= cdOffset &&
      buffer[localHeaderOffset] === 0x50 &&
      buffer[localHeaderOffset + 1] === 0x4b &&
      buffer[localHeaderOffset + 2] === 0x03 &&
      buffer[localHeaderOffset + 3] === 0x04
    ) {
      const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compressedSize;

      if (dataEnd > cdOffset) {
        return {
          ok: false,
          reason: 'INVALID_XLSX_ARCHIVE',
          message: 'Truncated ZIP entry payload in XLSX archive.',
        };
      }

      const remainingBudget = maxDecompressedBytes - totalActualDecompressedBytes;
      let entryBytes: Buffer | null = null;

      if (compressionMethod === 0) {
        if (compressedSize > remainingBudget) {
          return {
            ok: false,
            reason: 'ZIP_BOMB_DETECTED',
            message: `Decompressed workbook size exceeds maximum allowed limit (${Math.round(maxDecompressedBytes / (1024 * 1024))} MB).`,
          };
        }
        totalActualDecompressedBytes += compressedSize;
        if (entryName.endsWith('.rels')) {
          entryBytes = buffer.subarray(dataStart, dataEnd);
        }
      } else if (compressionMethod === 8) {
        try {
          const inflated = zlib.inflateRawSync(buffer.subarray(dataStart, dataEnd), {
            maxOutputLength: remainingBudget,
          });
          totalActualDecompressedBytes += inflated.length;
          if (entryName.endsWith('.rels')) {
            entryBytes = inflated;
          }
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if (code === 'ERR_BUFFER_TOO_LARGE') {
            return {
              ok: false,
              reason: 'ZIP_BOMB_DETECTED',
              message: `Actual decompressed workbook size exceeds maximum allowed limit (${Math.round(maxDecompressedBytes / (1024 * 1024))} MB).`,
            };
          }
          return {
            ok: false,
            reason: 'INVALID_XLSX_ARCHIVE',
            message: 'Corrupted compressed entry in XLSX archive.',
          };
        }
      }

      if (entryBytes && /TargetMode\s*=\s*["']External["']/i.test(entryBytes.toString('utf8'))) {
        return {
          ok: false,
          reason: 'EXTERNAL_WORKBOOK_LINKS_NOT_ALLOWED',
          message: 'External workbook relationships are not permitted in import workbooks.',
        };
      }
    }

    cursor = nameEnd + extraLen + commentLen;
  }

  return {
    ok: true,
    entryCount: totalEntries,
    totalUncompressedBytes: Math.max(totalHeaderUncompressedBytes, totalActualDecompressedBytes),
  };
}
