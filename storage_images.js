'use strict';
const crypto = require('crypto');
// Read-only browsing of product pictures already uploaded to Supabase Storage
// (bucket ro-product-images). Used by the Admin "Choose from Supabase" picker.
//
// Listing a folder needs the service key (Storage has no public "list"
// permission), so it happens only here, on the server; the key is never sent to
// the browser. This module ONLY lists: it never uploads, renames, moves or
// deletes anything. Pictures are then used through their public URLs.

const STORAGE_BUCKET = 'ro-product-images';
// Folders that always exist (used when the bucket cannot be listed). The picker
// shows every top-level folder that actually exists in the bucket.
const STORAGE_FOLDERS = ['cabinets', 'pdf-catalog'];
// Preferred default folder per product category (category key_name): the first
// one that exists in the bucket is opened first. The admin can switch folders.
// The first folder of each list is where new uploads go; all of them already
// exist in the bucket (checked 30 Nov 2026), so no folder is created or renamed.
const CATEGORY_FOLDER_PREFERENCES = {
  cabinets: ['cabinets'],
  pumps: ['booster-pumps', 'pdf-catalog'],
  membranes: ['membrane', 'membranes', 'pdf-catalog'],
  systems: ['ro', 'pdf-catalog'],
  filters: ['filters', 'pdf-catalog'],
  pipes: ['pipes', 'pdf-catalog'],
  spares: ['spareparts', 'pdf-catalog'],
};
// Other names for the same categories (any case; spaces, _ or - between words).
const CATEGORY_ALIASES = {
  cabinet: 'cabinets',
  pump: 'pumps',
  'booster-pump': 'pumps',
  'booster-pumps': 'pumps',
  membrane: 'membranes',
  filter: 'filters',
  'filters-and-cartridges': 'filters',
  pipe: 'pipes',
  'pipes-and-tubing': 'pipes',
  spare: 'spares',
  'spare-part': 'spares',
  'spare-parts': 'spares',
  spareparts: 'spares',
  'spare-parts-and-valves': 'spares',
  system: 'systems',
  ro: 'systems',
  'ro-system': 'systems',
  'ro-systems': 'systems',
  'water-purifier': 'systems',
  'water-purifiers': 'systems',
};

/** The category key (cabinets, pumps, ...) for a key or one of its other names; '' if unknown. */
function categoryKeyFor(value) {
  const name = String(value ?? '').trim().toLowerCase().replace(/&/g, 'and').replace(/[\s_]+/g, '-').replace(/-+/g, '-');
  if (CATEGORY_FOLDER_PREFERENCES[name]) return name;
  return CATEGORY_ALIASES[name] || '';
}
const FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,62}$/;
/** Default folder per category among the folders that exist. */
function categoryFolders(folders) {
  const out = {};
  for (const [category, prefs] of Object.entries(CATEGORY_FOLDER_PREFERENCES)) {
    const hit = prefs.find(f => folders.includes(f));
    if (hit) out[category] = hit;
  }
  return out;
}
const CATEGORY_FOLDERS = categoryFolders(STORAGE_FOLDERS);
const PAGE_SIZE = 100;
const IMAGE_FILE = /\.(jpe?g|png|webp|gif)$/i;

/** Public URL of an object: every path segment is encoded, so names with spaces or symbols work. */
function storagePublicUrl(supabaseUrl, objectPath) {
  const base = String(supabaseUrl || '').replace(/\/+$/, '');
  const encoded = String(objectPath).split('/').map(encodeURIComponent).join('/');
  return `${base}/storage/v1/object/public/${STORAGE_BUCKET}/${encoded}`;
}

/**
 * A product image value must be ONE thing: an absolute http(s) URL, a site path
 * (/api/product-images/..., /uploads/...), a bare file name (purifier.jpg), or an
 * uploaded data:image. Returns a message for anything else, e.g. two URLs run
 * together after pasting into the middle of an existing URL. Blank = no problem.
 */
function productImageProblem(value) {
  const text = String(value ?? '').trim();
  if (!text || /^data:image\//i.test(text)) return null;
  const joined = 'The image URL looks like two addresses joined together. Clear the field, paste the full URL once, and save again.';
  if (/\s/.test(text)) return 'The image URL must not contain spaces or line breaks (use %20 for spaces).';
  const schemes = text.match(/https?:\/\//gi) || [];
  if (/^https?:\/\//i.test(text)) {
    if (schemes.length > 1) return joined;
    try {
      const url = new URL(text);
      if (!url.hostname || !url.hostname.includes('.') && url.hostname !== 'localhost') return 'The image URL is not a valid web address.';
    } catch (_) { return 'The image URL is not a valid web address.'; }
    return null;
  }
  if (schemes.length || /^[a-z][a-z0-9+.-]*:/i.test(text)) return 'The image must start with https:// (or be a site path such as /api/product-images/...).';
  return null;
}

/** Checks the request against the folders that exist; returns { folder, search, offset } or { error }. */
function storageListRequest(query = {}, folders = STORAGE_FOLDERS) {
  const folder = String(query.folder ?? '').trim();
  if (!FOLDER_NAME.test(folder) || !folders.includes(folder)) return { error: `Unknown folder. Choose one of: ${folders.join(', ')}.` };
  const search = String(query.search ?? '').trim().slice(0, 100);
  const offset = query.offset === undefined || query.offset === '' ? 0 : Number(query.offset);
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000) return { error: 'Invalid page offset.' };
  return { folder, search, offset };
}

/** Top-level folders that exist in the bucket (read-only list of the bucket root). */
async function listStorageFolders({ supabaseUrl, serviceKey, fetchImpl = fetch }) {
  const base = String(supabaseUrl || '').replace(/\/+$/, '');
  const folders = [];
  for (let offset = 0; offset < 2000; offset += PAGE_SIZE) {
    const entries = await listPage({ base, serviceKey, prefix: '', offset, fetchImpl });
    folders.push(...entries.filter(e => e && !e.id && FOLDER_NAME.test(e.name || '')).map(e => e.name));
    if (entries.length < PAGE_SIZE) break;
  }
  return folders.sort((a, b) => a.localeCompare(b));
}

async function listPage({ base, serviceKey, folder, prefix, offset, fetchImpl }) {
  const response = await fetchImpl(`${base}/storage/v1/object/list/${STORAGE_BUCKET}`, {
    method: 'POST',
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefix: prefix ?? `${folder}/`, limit: PAGE_SIZE, offset, sortBy: { column: 'name', order: 'asc' } }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const error = new Error(`Storage list failed (HTTP ${response.status})`);
    error.status = response.status;
    throw error;
  }
  const entries = await response.json();
  if (!Array.isArray(entries)) throw new Error('Unexpected Storage response');
  return entries;
}

const toImage = (base, folder) => e => ({
  name: e.name,
  path: `${folder}/${e.name}`,
  url: storagePublicUrl(base, `${folder}/${e.name}`),
  size: Number(e.metadata?.size) || null,
  type: e.metadata?.mimetype || null,
  updatedAt: e.updated_at || null,
});
const isImage = e => e && e.id && e.name && IMAGE_FILE.test(e.name); // files only (folders have no id), pictures only
const MAX_SEARCH_SCAN = 5000;

/**
 * Lists one page (100) of pictures in an allowed folder.
 * Without a search: one Storage page at `offset`. With a search: the folder is
 * scanned page by page (Storage's own search only matches the start of a name)
 * and names CONTAINING the text (any case) are returned, 100 at a time.
 * Returns { images: [{ name, path, url, size, type, updatedAt }], offset, nextOffset, hasMore }.
 */
async function listStorageImages({ supabaseUrl, serviceKey, folder, search = '', offset = 0, fetchImpl = fetch }) {
  if (!FOLDER_NAME.test(String(folder || ''))) throw new Error('Unknown folder');
  const base = String(supabaseUrl || '').replace(/\/+$/, '');
  const needle = String(search || '').trim().toLowerCase();
  if (!needle) {
    const entries = await listPage({ base, serviceKey, folder, offset, fetchImpl });
    // A full page means there may be more (entries counts folders too).
    return { images: entries.filter(isImage).map(toImage(base, folder)), offset, nextOffset: offset + entries.length, hasMore: entries.length === PAGE_SIZE };
  }
  const matches = [];
  for (let at = 0; at < MAX_SEARCH_SCAN; at += PAGE_SIZE) {
    const entries = await listPage({ base, serviceKey, folder, offset: at, fetchImpl });
    matches.push(...entries.filter(e => isImage(e) && e.name.toLowerCase().includes(needle)));
    if (entries.length < PAGE_SIZE) break;
  }
  const page = matches.slice(offset, offset + PAGE_SIZE);
  return { images: page.map(toImage(base, folder)), offset, nextOffset: offset + page.length, hasMore: offset + PAGE_SIZE < matches.length };
}

// ---- Uploads (Admin) ---------------------------------------------------------
// New pictures are written to the same bucket, under the folder that the
// product's category already uses, with a server-made unique name. Nothing is
// overwritten (x-upsert: false) and nothing is ever deleted here.
const UPLOAD_LIMIT_BYTES = 5 * 1024 * 1024;
// Unknown, empty or unsafe categories are refused: there is no fallback folder.
const UNSUPPORTED_CATEGORY_MESSAGE = 'Unsupported product category. Please select a valid product category before uploading an image.';
/** The seven product category keys that have a picture folder. */
const SUPPORTED_CATEGORIES = Object.keys(CATEGORY_FOLDER_PREFERENCES);

/** Existing folder for this category's pictures, or '' when the category is not one of the seven. */
function uploadFolderForCategory(categoryKey) {
  const prefs = CATEGORY_FOLDER_PREFERENCES[categoryKeyFor(categoryKey)];
  return prefs ? prefs[0] : '';
}

/** JPG, PNG or WEBP from the file's own bytes (never its name or the browser's type); null otherwise. */
function detectImageType(bytes) {
  if (!bytes || bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ext: 'jpg', contentType: 'image/jpeg' };
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { ext: 'png', contentType: 'image/png' };
  }
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return { ext: 'webp', contentType: 'image/webp' };
  return null;
}

/** Decodes a data:image/...;base64 text into bytes; null if it is not one. */
function decodeImageDataUrl(text) {
  const match = String(text ?? '').trim().match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return null;
  return Buffer.from(match[2].replace(/\s/g, ''), 'base64');
}

/**
 * Uploads one picture to the existing bucket; returns its public URL and path.
 * Throws an Error with .status (400 bad file, 413 too large, 502 Storage failed).
 * Messages never contain the service key or the Storage response body.
 */
async function uploadProductImage({ supabaseUrl, serviceKey, categoryKey, bytes, fetchImpl = fetch }) {
  // The category is checked first: an unsupported one never reaches Storage.
  const folder = uploadFolderForCategory(categoryKey);
  if (!folder || !FOLDER_NAME.test(folder)) throw Object.assign(new Error(UNSUPPORTED_CATEGORY_MESSAGE), { status: 400 });
  const type = detectImageType(bytes);
  if (!type) throw Object.assign(new Error('The file is not a JPG, PNG or WEBP picture.'), { status: 400 });
  if (bytes.length > UPLOAD_LIMIT_BYTES) throw Object.assign(new Error('Image file size exceeds the 5 MB limit.'), { status: 413 });
  const key = `${folder}/${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${type.ext}`;
  const base = String(supabaseUrl || '').replace(/\/+$/, '');
  const encoded = key.split('/').map(encodeURIComponent).join('/');
  let response;
  try {
    response = await fetchImpl(`${base}/storage/v1/object/${STORAGE_BUCKET}/${encoded}`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': type.contentType,
        'x-upsert': 'false',
        'Cache-Control': 'public, max-age=31536000',
      },
      body: bytes,
      signal: AbortSignal.timeout(30000),
    });
  } catch (_) {
    throw Object.assign(new Error('Could not reach Supabase Storage. Nothing was saved; please try again.'), { status: 502 });
  }
  if (!response.ok) {
    throw Object.assign(new Error(`Supabase Storage refused the upload (HTTP ${response.status}). Nothing was saved.`), { status: 502 });
  }
  return { url: storagePublicUrl(base, key), path: key, bytes: bytes.length, contentType: type.contentType };
}

module.exports = { STORAGE_BUCKET, STORAGE_FOLDERS, CATEGORY_FOLDERS, PAGE_SIZE, UPLOAD_LIMIT_BYTES, UNSUPPORTED_CATEGORY_MESSAGE, SUPPORTED_CATEGORIES, categoryFolders, storagePublicUrl, storageListRequest, listStorageFolders, listStorageImages, productImageProblem, categoryKeyFor, uploadFolderForCategory, detectImageType, decodeImageDataUrl, uploadProductImage };
