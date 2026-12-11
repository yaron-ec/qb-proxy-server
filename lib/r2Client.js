/* eslint-disable no-undef */
/**
 * r2Client — Shared Cloudflare R2 / AWS S3 client.
 *
 * Extracted from server.js so webhook receivers (SignNow, Meta) can upload
 * files to R2 without duplicating the S3 configuration.
 *
 * Env: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_URL
 *  OR: S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_BUCKET_NAME, S3_PUBLIC_URL
 */
'use strict';

const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const R2_ACCOUNT_ID        = process.env.R2_ACCOUNT_ID;
const R2_ACCESS_KEY_ID     = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
const R2_BUCKET_NAME       = process.env.R2_BUCKET_NAME;
const R2_PUBLIC_URL        = (process.env.R2_PUBLIC_URL || '').replace(/\/$/, '');

const S3_REGION            = process.env.S3_REGION || 'us-east-1';
const S3_ACCESS_KEY_ID     = process.env.S3_ACCESS_KEY_ID;
const S3_SECRET_ACCESS_KEY = process.env.S3_SECRET_ACCESS_KEY;
const S3_BUCKET_NAME       = process.env.S3_BUCKET_NAME;
const S3_PUBLIC_URL        = (process.env.S3_PUBLIC_URL || '').replace(/\/$/, '');

let s3Client = null;
let activeBucket = null;
let activePublicUrl = null;

if (R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET_NAME) {
  s3Client = new S3Client({
    region: 'auto',
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
  });
  activeBucket = R2_BUCKET_NAME;
  activePublicUrl = R2_PUBLIC_URL;
} else if (S3_ACCESS_KEY_ID && S3_SECRET_ACCESS_KEY && S3_BUCKET_NAME) {
  s3Client = new S3Client({
    region: S3_REGION,
    credentials: { accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY },
  });
  activeBucket = S3_BUCKET_NAME;
  activePublicUrl = S3_PUBLIC_URL || `https://${S3_BUCKET_NAME}.s3.${S3_REGION}.amazonaws.com`;
}

function isConfigured() { return !!s3Client; }

/**
 * Upload a Buffer to R2/S3 and return the public URL + key.
 * @param {Buffer} buffer
 * @param {string} contentType
 * @param {string} fileName
 * @returns {Promise<{url: string, key: string}>}
 */
async function uploadBuffer(buffer, contentType, fileName) {
  if (!s3Client) throw new Error('R2/S3 not configured');
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const ts = now.getTime();
  const sanitized = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const key = `uploads/${year}/${month}/${ts}-${sanitized}`;
  await s3Client.send(new PutObjectCommand({
    Bucket: activeBucket,
    Key: key,
    Body: buffer,
    ContentType: contentType,
    ContentDisposition: `inline; filename="${sanitized}"`,
  }));
  const url = activePublicUrl ? `${activePublicUrl}/${key}` : `https://${activeBucket}/${key}`;
  return { url, key };
}

/**
 * Upload a Buffer to a CALLER-CHOSEN, deterministic key (unlike
 * uploadBuffer above, which always generates a fresh timestamped key).
 * Use this when a later re-fetch of the same logical document (e.g. an
 * estimate's PDF, re-fetched after a QuickBooks revision) should overwrite
 * the SAME object rather than accumulate a new one every time.
 * @param {string} key
 * @param {Buffer} buffer
 * @param {string} contentType
 * @param {string} fileName — used only for the Content-Disposition filename
 * @returns {Promise<void>}
 */
async function uploadBufferAtKey(key, buffer, contentType, fileName) {
  if (!s3Client) throw new Error('R2/S3 not configured');
  const sanitized = (fileName || key.split('/').pop() || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
  await s3Client.send(new PutObjectCommand({
    Bucket: activeBucket,
    Key: key,
    Body: buffer,
    ContentType: contentType,
    ContentDisposition: `inline; filename="${sanitized}"`,
  }));
}

/**
 * Generate a presigned download URL for a private R2 object.
 * @param {string} key
 * @param {string} disposition
 * @param {string} [overrideFileName] — a human-readable filename to present
 *   to the browser instead of the storage key's own last path segment
 *   (e.g. a deterministic key like "estimates/<id>/estimate.pdf" would
 *   otherwise download/display as the generic literal "estimate.pdf" for
 *   every single document). Sanitized the same way uploadBufferAtKey's own
 *   fileName already is. Omit it to keep the pre-existing, key-derived
 *   filename behavior unchanged for every other caller.
 * @returns {Promise<string>}
 */
async function getSignedDownloadUrl(key, disposition = 'inline', overrideFileName) {
  if (!s3Client) throw new Error('R2/S3 not configured');
  const isAttachment = disposition === 'attachment';
  const fileName = overrideFileName
    ? overrideFileName.replace(/[^a-zA-Z0-9._-]/g, '_')
    : (key.split('/').pop() || 'file');
  const command = new GetObjectCommand({
    Bucket: activeBucket,
    Key: key,
    ResponseContentDisposition: isAttachment ? `attachment; filename="${fileName}"` : `inline; filename="${fileName}"`,
  });
  return getSignedUrl(s3Client, command, { expiresIn: 600 });
}

/**
 * Download an object's full body as a Buffer. Used by lib/databaseBackup.js
 * to fetch an encrypted backup for restore/verification — never exposed to
 * any public/authenticated HTTP route (every existing document-serving
 * route uses getSignedDownloadUrl instead, so the browser downloads
 * directly from R2 and this server process never buffers a customer file
 * in memory). A backup is downloaded here specifically because restore
 * needs the raw bytes in-process to decrypt/decompress/parse before
 * writing to Postgres.
 * @param {string} key
 * @returns {Promise<Buffer>}
 */
async function getObjectBuffer(key) {
  if (!s3Client) throw new Error('R2/S3 not configured');
  const res = await s3Client.send(new GetObjectCommand({ Bucket: activeBucket, Key: key }));
  const chunks = [];
  for await (const chunk of res.Body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/**
 * List every object key under a prefix, handling pagination transparently.
 * Used by lib/databaseBackup.js to enforce 30-day backup retention (find
 * and delete objects older than the cutoff) without needing a separate
 * manifest of what's been uploaded — R2's own listing is the source of
 * truth. Bounded to a reasonable number of pages so a misconfigured
 * prefix (or an unexpectedly huge bucket) can never loop indefinitely.
 * @param {string} prefix
 * @returns {Promise<Array<{key: string, size: number, lastModified: Date}>>}
 */
async function listObjectsWithPrefix(prefix) {
  if (!s3Client) throw new Error('R2/S3 not configured');
  const out = [];
  let continuationToken = undefined;
  let pages = 0;
  const MAX_PAGES = 50; // 50k objects at 1k/page — far beyond any realistic backup prefix
  do {
    const res = await s3Client.send(new ListObjectsV2Command({
      Bucket: activeBucket,
      Prefix: prefix,
      ContinuationToken: continuationToken,
    }));
    for (const obj of res.Contents || []) {
      out.push({ key: obj.Key, size: obj.Size, lastModified: obj.LastModified });
    }
    continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    pages += 1;
  } while (continuationToken && pages < MAX_PAGES);
  return out;
}

/**
 * Delete an object from R2/S3. Best-effort: returns { success, error }.
 * Preserves the storage_key in the DB even on failure (retry-ready).
 * @param {string} key — R2 object key (uploads/YYYY/MM/...)
 * @returns {Promise<{success: boolean, error?: string}>}
 */
async function deleteObject(key) {
  if (!s3Client) throw new Error("R2/S3 not configured");
  if (!key) return { success: false, error: "no key provided" };
  try {
    await s3Client.send(new DeleteObjectCommand({ Bucket: activeBucket, Key: key }));
    return { success: true };
  } catch (e) {
    // Non-fatal: the DB row keeps storage_key for a later retry.
    console.warn("[r2Client] deleteObject failed for key " + key + ":", e.message);
    return { success: false, error: e.message };
  }
}

module.exports = { s3Client, activeBucket, activePublicUrl, isConfigured, uploadBuffer, uploadBufferAtKey, getSignedDownloadUrl, getObjectBuffer, listObjectsWithPrefix, deleteObject };