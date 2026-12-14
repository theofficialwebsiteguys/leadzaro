'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { ProjectKickoffAsset } = require('../../models');
const { getStorageProvider } = require('../../core/storage/storageProvider');

/**
 * Client uploads for a kickoff (ADR 0018): logos, photos and existing
 * content. The server decides what is accepted — by extension, with the
 * stored content type taken from that extension rather than the browser's
 * claim, and with byte signatures checked for the formats our signed links
 * can show inline. A row is written only after storage accepted the bytes;
 * if writing the row fails, the stored object is removed again.
 */

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 40;
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;

const TYPES = {
  '.png': { mime: 'image/png', accepts: ['image/png'], magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  '.jpg': { mime: 'image/jpeg', accepts: ['image/jpeg', 'image/pjpeg'], magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  '.jpeg': { mime: 'image/jpeg', accepts: ['image/jpeg', 'image/pjpeg'], magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  '.gif': { mime: 'image/gif', accepts: ['image/gif'], magic: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8' },
  '.webp': { mime: 'image/webp', accepts: ['image/webp'], magic: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
  '.heic': { mime: 'image/heic', accepts: ['image/heic', 'image/heif'], magic: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp' },
  '.heif': { mime: 'image/heif', accepts: ['image/heic', 'image/heif'], magic: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp' },
  '.svg': { mime: 'image/svg+xml', accepts: ['image/svg+xml'], magic: (b) => /<svg[\s>]/i.test(b.subarray(0, 4096).toString('utf8')) },
  '.pdf': { mime: 'application/pdf', accepts: ['application/pdf'], magic: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
  '.ai': { mime: 'application/postscript', accepts: ['application/postscript', 'application/illustrator', 'application/pdf'] },
  '.eps': { mime: 'application/postscript', accepts: ['application/postscript', 'image/x-eps', 'application/eps'] },
  '.doc': { mime: 'application/msword', accepts: ['application/msword'] },
  '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', accepts: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'], magic: (b) => b[0] === 0x50 && b[1] === 0x4b },
  '.xls': { mime: 'application/vnd.ms-excel', accepts: ['application/vnd.ms-excel'] },
  '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', accepts: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'], magic: (b) => b[0] === 0x50 && b[1] === 0x4b },
  '.pptx': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', accepts: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'], magic: (b) => b[0] === 0x50 && b[1] === 0x4b },
  '.txt': { mime: 'text/plain', accepts: ['text/plain'] },
  '.csv': { mime: 'text/csv', accepts: ['text/csv', 'application/vnd.ms-excel', 'text/plain'] },
  '.rtf': { mime: 'application/rtf', accepts: ['application/rtf', 'text/rtf'] },
};
// Browsers send these when they don't recognize a type; the extension then decides.
const GENERIC_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream']);

function invalid(message, statusCode = 422, code = undefined) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function present(asset) {
  return {
    id: asset.id,
    kind: asset.kind,
    originalName: asset.originalName,
    mimeType: asset.mimeType,
    sizeBytes: asset.sizeBytes,
    uploadedAt: asset.createdAt,
  };
}

/** The accepted type for an upload, or an error the client can act on. */
function classify(originalName, claimedType, buffer) {
  const ext = path.extname(String(originalName || '')).toLowerCase();
  const type = TYPES[ext];
  if (!type) throw invalid('That file type isn’t supported. Upload images (JPG, PNG, HEIC, WebP, SVG), PDFs, logo files (AI, EPS) or documents (Word, Excel, text).', 415, 'unsupported_type');
  const claimed = String(claimedType || '').toLowerCase();
  if (!GENERIC_TYPES.has(claimed) && !type.accepts.includes(claimed)) throw invalid('The file’s contents don’t match its name. Try saving it again and uploading the new copy.', 415, 'type_mismatch');
  if (type.magic && !type.magic(buffer)) throw invalid('The file’s contents don’t match its name. Try saving it again and uploading the new copy.', 415, 'type_mismatch');
  return type.mime;
}

function cleanName(originalName) {
  // Shown back to the client and the team; never used as a storage path.
  const base = String(originalName || 'file').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return base.slice(-200) || 'file';
}

async function listStored(kickoffId) {
  return ProjectKickoffAsset.findAll({ where: { kickoffId, status: 'stored' }, order: [['createdAt', 'ASC']] });
}

async function upload(kickoff, { buffer, originalName, mimeType, kind }) {
  if (!kickoff.submittedAt) throw invalid('Save your project details before uploading files.', 409);
  if (!ProjectKickoffAsset.KINDS.includes(kind)) throw invalid('Choose what this file is for.');
  if (!buffer || !buffer.length) throw invalid('That file is empty.');
  if (buffer.length > MAX_FILE_BYTES) throw invalid('That file is larger than 20 MB. Try a smaller copy, or send it to us later.', 413, 'too_large');
  const mime = classify(originalName, mimeType, buffer);

  const stored = await listStored(kickoff.id);
  if (stored.length >= MAX_FILES) throw invalid(`You’ve uploaded the maximum of ${MAX_FILES} files here. Remove one, or send the rest when we talk.`, 409, 'too_many');
  const total = stored.reduce((sum, a) => sum + a.sizeBytes, 0);
  if (total + buffer.length > MAX_TOTAL_BYTES) throw invalid('That would go over the 300 MB total for this project. Send larger files when we talk.', 409, 'total_too_large');

  const name = cleanName(originalName);
  const key = `kickoffs/${kickoff.id}/${crypto.randomUUID()}${path.extname(name).toLowerCase()}`;
  const provider = getStorageProvider();
  const result = await provider.upload({ key, buffer, contentType: mime });
  try {
    const asset = await ProjectKickoffAsset.create({
      kickoffId: kickoff.id,
      agencyOrganizationId: kickoff.agencyOrganizationId,
      kind,
      status: 'stored',
      storageKey: result.key,
      originalName: name,
      mimeType: mime,
      sizeBytes: buffer.length,
    });
    return present(asset);
  } catch (err) {
    await provider.delete(result.key).catch(() => null);
    throw err;
  }
}

/** Removes one of this kickoff's own files. Another kickoff's asset is "not found". */
async function remove(kickoff, assetId) {
  const asset = await ProjectKickoffAsset.findOne({ where: { id: assetId, kickoffId: kickoff.id, status: 'stored' } });
  if (!asset) throw invalid('File not found', 404);
  await getStorageProvider().delete(asset.storageKey);
  await asset.update({ status: 'removed', removedAt: new Date() });
  return { removed: true };
}

/** Short-lived links for the team's view (the caller has already checked access). */
async function withSignedUrls(assets) {
  const provider = getStorageProvider();
  return Promise.all(assets.map(async (asset) => {
    let url = null;
    try {
      url = (await provider.getSignedUrl(asset.storageKey, { expiresInSeconds: 900, contentType: asset.mimeType, downloadName: asset.originalName })).url;
    } catch {
      url = null;
    }
    return { ...present(asset), url };
  }));
}

module.exports = {
  upload, remove, listStored, present, withSignedUrls, classify, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, TYPES,
};
