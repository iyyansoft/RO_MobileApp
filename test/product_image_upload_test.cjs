// Admin product picture upload -> Supabase Storage (bucket ro-product-images).
// The sandbox backend runs in this process; every call to the Storage host is
// answered by an in-memory stand-in, so no real Storage request is ever made.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startSandbox } = require('../scripts/local_sandbox.cjs');

const MOCK_BASE = 'https://mock-storage-project.supabase.test';
const SERVICE_KEY = 'service-role-test-key-never-shown';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x40, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(32, 2)]);
const dataUrl = (type, bytes) => `data:image/${type};base64,${bytes.toString('base64')}`;

let sandbox;
let base;
let token;
const realFetch = globalThis.fetch;
const storage = { objects: new Map(), calls: [], mode: 'ok' };

function mockStorage(url, init) {
  const path = url.slice(MOCK_BASE.length);
  const method = init?.method || 'GET';
  storage.calls.push({ method, path, headers: init?.headers || {}, body: init?.body });
  if (storage.mode === 'network') return Promise.reject(new TypeError('fetch failed'));
  if (storage.mode === 'fail500') return Promise.resolve(new Response('internal details that must not reach the browser', { status: 500 }));
  if (method === 'POST' && path.startsWith('/storage/v1/object/ro-product-images/')) {
    const key = decodeURIComponent(path.replace('/storage/v1/object/ro-product-images/', ''));
    if (storage.objects.has(key)) return Promise.resolve(new Response('{"error":"Duplicate"}', { status: 409 }));
    storage.objects.set(key, Buffer.from(init.body));
    return Promise.resolve(new Response('{"Key":"ro-product-images/' + key + '"}', { status: 200 }));
  }
  if (method === 'DELETE') return Promise.resolve(new Response('{}', { status: 200 }));
  return Promise.resolve(new Response('not found', { status: 404 }));
}

test.before(async () => {
  sandbox = await startSandbox({ port: 0, quiet: true });
  base = `http://127.0.0.1:${sandbox.port}`;
  // Storage is "configured" only for this process, with stand-in values.
  process.env.SUPABASE_URL = MOCK_BASE;
  process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY;
  globalThis.fetch = (input, init) => {
    const url = String(input && input.url ? input.url : input);
    return url.startsWith(MOCK_BASE) ? mockStorage(url, init) : realFetch(input, init);
  };
  const login = await realFetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sandbox.credentials.admin),
  });
  token = (await login.json()).token;
  assert.ok(token, 'admin login works in the sandbox');
});

test.after(async () => {
  globalThis.fetch = realFetch;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  await sandbox?.close();
});

test.beforeEach(() => {
  storage.calls.length = 0;
  storage.mode = 'ok';
});

const upload = (body, auth = token) => realFetch(`${base}/api/admin/product-images`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}`, 'x-admin-token': auth } : {}) },
  body: JSON.stringify(body),
});
// Upload requests only (object writes); folder listings are read-only and not counted.
const uploads = () => storage.calls.filter(c => c.method === 'POST' && c.path.startsWith('/storage/v1/object/ro-product-images/'));

async function firstProduct() {
  const list = (await (await realFetch(`${base}/api/products`)).json()).products;
  return list[0];
}
async function saveProduct(product, img) {
  return realFetch(`${base}/api/admin/products/${encodeURIComponent(product.id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-admin-token': token },
    body: JSON.stringify({ name: product.name, sku: product.sku, category: product.category, price: product.price, img }),
  });
}
async function savedImage(productId) {
  const list = (await (await realFetch(`${base}/api/products`)).json()).products;
  return list.find(p => p.id === productId)?.img;
}

test('1. successful Admin upload: stored in the bucket, URL and path returned', async () => {
  const res = await upload({ dataUrl: dataUrl('png', PNG), category: 'cabinets' });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.success, true);
  assert.match(body.path, /^cabinets\/\d+-[0-9a-f]{16}\.png$/, 'folder of the category, unique name');
  assert.equal(body.url, `${MOCK_BASE}/storage/v1/object/public/ro-product-images/${body.path}`);
  assert.equal(uploads().length, 1);
  const sent = uploads()[0];
  assert.equal(sent.headers['x-upsert'], 'false', 'never overwrites');
  assert.equal(sent.headers['Content-Type'], 'image/png');
  assert.equal(sent.headers.apikey, SERVICE_KEY, 'the server uses its own key');
  assert.ok(storage.objects.get(body.path).equals(PNG), 'the stored bytes are the picture sent');
});

test('2. unauthorized upload is refused and nothing reaches Storage', async () => {
  assert.equal((await upload({ dataUrl: dataUrl('png', PNG), category: 'cabinets' }, null)).status, 401);
  assert.equal((await upload({ dataUrl: dataUrl('png', PNG), category: 'cabinets' }, 'not-a-real-token')).status, 401);
  assert.equal(uploads().length, 0);
});

test('3. invalid files are refused: wrong type, wrong content, bad data', async () => {
  const gif = await upload({ dataUrl: `data:image/gif;base64,${Buffer.from('GIF89a').toString('base64')}`, category: 'cabinets' });
  assert.equal(gif.status, 400);
  const pdfAsPng = await upload({ dataUrl: dataUrl('png', Buffer.from('%PDF-1.7 this is not a picture at all')), category: 'cabinets' });
  assert.equal(pdfAsPng.status, 400, 'checked from the bytes, not the claimed type');
  assert.match((await pdfAsPng.json()).error, /not a JPG, PNG or WEBP/);
  assert.equal((await upload({ dataUrl: 'not an image at all', category: 'cabinets' })).status, 400);
  assert.equal((await upload({})).status, 400);
  assert.equal(uploads().length, 0);
  // Real JPG and WEBP content is accepted too.
  assert.equal((await upload({ dataUrl: dataUrl('jpeg', JPEG), category: 'cabinets' })).status, 200);
  assert.equal((await upload({ dataUrl: dataUrl('webp', WEBP), category: 'cabinets' })).status, 200);
});

test('4. files over 5 MB are refused before anything is sent to Storage', async () => {
  const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5 * 1024 * 1024 + 1, 9)]);
  const res = await upload({ dataUrl: dataUrl('png', big), category: 'cabinets' });
  assert.equal(res.status, 413);
  assert.match((await res.json()).error, /5 MB/);
  assert.equal(uploads().length, 0);
});

test('5. Storage failures are reported clearly and never expose the key or Storage details', async () => {
  storage.mode = 'fail500';
  const refused = await upload({ dataUrl: dataUrl('png', PNG), category: 'cabinets' });
  const refusedText = await refused.text();
  assert.equal(refused.status, 502);
  assert.match(refusedText, /Nothing was saved/);
  assert.ok(!refusedText.includes(SERVICE_KEY) && !refusedText.includes('internal details'), 'no key, no Storage body');

  storage.mode = 'network';
  const offline = await upload({ dataUrl: dataUrl('png', PNG), category: 'cabinets' });
  assert.equal(offline.status, 502);
  assert.match((await offline.json()).error, /Could not reach Supabase Storage/);
});

test('6. a picture with no Storage configured says so and uploads nothing', async () => {
  const saved = [process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY];
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    const res = await upload({ dataUrl: dataUrl('png', PNG), category: 'cabinets' });
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /not set up on this server/);
    assert.equal(uploads().length, 0);
  } finally {
    [process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY] = saved;
  }
});

test('7. saving a product keeps the uploaded picture', async () => {
  const product = await firstProduct();
  const up = await (await upload({ dataUrl: dataUrl('png', PNG), category: product.category })).json();
  const saved = await saveProduct(product, up.url);
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(await savedImage(product.id), up.url);
});

test('8. replacing the picture: the new upload is saved and the old file is never deleted', async () => {
  const product = await firstProduct();
  const first = await (await upload({ dataUrl: dataUrl('png', PNG), category: product.category })).json();
  await saveProduct(product, first.url);
  const second = await (await upload({ dataUrl: dataUrl('jpeg', JPEG), category: product.category })).json();
  assert.notEqual(second.url, first.url, 'a new unique name');
  assert.equal((await saveProduct(product, second.url)).status, 200);
  assert.equal(await savedImage(product.id), second.url);
  assert.ok(storage.objects.has(first.path), 'the replaced file is kept');
  assert.equal(storage.calls.filter(c => c.method === 'DELETE').length, 0);
});

test('9. a failed upload keeps the picture the product already has', async () => {
  const product = await firstProduct();
  const kept = await (await upload({ dataUrl: dataUrl('png', PNG), category: product.category })).json();
  await saveProduct(product, kept.url);
  storage.mode = 'fail500';
  const failed = await upload({ dataUrl: dataUrl('png', WEBP), category: product.category });
  assert.equal(failed.status, 502);
  assert.equal(await savedImage(product.id), kept.url, 'the saved picture is unchanged');
});

test('10. products without a picture still list and save normally', async () => {
  const product = await firstProduct();
  assert.equal((await saveProduct(product, '')).status, 200);
  assert.equal(await savedImage(product.id), '');
  const list = (await (await realFetch(`${base}/api/products`)).json()).products;
  assert.ok(list.some(p => p.id === product.id), 'the product is still listed');
  // Existing pictures already in the database still load.
  assert.equal((await realFetch(`${base}/api/product-images/img_0_missing.png`)).status, 404, 'unknown ids are 404, not a crash');
});

const UNSUPPORTED = 'Unsupported product category. Please select a valid product category before uploading an image.';

test('11. path tricks in the category are refused: no folder is built from user text', async () => {
  for (const category of ['../../escape', '../ro', 'cabinets/../x', 'cabinets/', '/cabinets', '..', '%2e%2e%2fro']) {
    const res = await upload({ dataUrl: dataUrl('png', PNG), category });
    assert.equal(res.status, 400, category);
    assert.equal((await res.json()).error, UNSUPPORTED, category);
  }
  assert.equal(uploads().length, 0, 'nothing sent to Storage');
});

test('12. the service key never appears in any answer', async () => {
  const answers = [
    await (await upload({ dataUrl: dataUrl('png', PNG), category: 'cabinets' })).text(),
    await (await upload({ dataUrl: 'junk', category: 'cabinets' })).text(),
    await (await upload({ dataUrl: dataUrl('png', PNG), category: 'cabinets' }, 'bad')).text(),
  ];
  for (const text of answers) assert.ok(!text.includes(SERVICE_KEY), 'the key is never sent back');
});

// ---- The Admin page in a real browser (headless Chrome, same mocked Storage) ----
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  .find(p => fs.existsSync(p));

test('13-15. Admin page: choose a picture -> preview + URL; Replace; Remove; failure keeps the old picture', { skip: CHROME ? false : 'Chrome not installed' }, async () => {
  const puppeteer = require('puppeteer-core');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-ui-'));
  const png1 = path.join(dir, 'first picture.png');
  const png2 = path.join(dir, 'second.png');
  // A real (decodable) 1x1 PNG: the browser must be able to read it.
  const REAL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(png1, REAL_PNG);
  fs.writeFileSync(png2, REAL_PNG);
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: process.env.CI ? ['--no-sandbox'] : [] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(`${base}/admin`, { waitUntil: 'networkidle0' });
    await page.type('#adminEmailInput', sandbox.credentials.admin.email);
    await page.type('#adminPasswordInput', sandbox.credentials.admin.password);
    await Promise.all([page.waitForResponse(r => r.url().includes('/api/admin/products')), page.keyboard.press('Enter')]);
    // The product form has a category (uploads need one of the seven).
    await page.evaluate(() => {
      const select = document.getElementById('prodCategory');
      if (!select.querySelector('option[value="cabinets"]')) select.insertAdjacentHTML('beforeend', '<option value="cabinets">Cabinet</option>');
      select.value = 'cabinets';
    });

    const state = () => page.evaluate(() => ({
      value: document.getElementById('prodImg').value,
      label: document.getElementById('prodUploadImageLabel').innerText,
      removeShown: getComputedStyle(document.getElementById('prodRemoveImageBtn')).display !== 'none',
      previewShown: getComputedStyle(document.getElementById('singleProdImgPreview')).display !== 'none',
      note: document.getElementById('singleProdImgNote').innerText,
      progressText: document.getElementById('prodImgProgressText').innerText,
      uploadButtonVisible: getComputedStyle(document.getElementById('prodUploadImageBtn')).display !== 'none',
    }));

    assert.equal((await state()).uploadButtonVisible, true, 'Upload Image is visible');
    assert.equal((await state()).label, 'Upload Image');

    // 1. choose a picture from the computer
    await (await page.$('#singleProdFileInput')).uploadFile(png1);
    await page.waitForFunction(() => document.getElementById('prodImg').value.startsWith('https://mock-storage-project'), { timeout: 20000 });
    let s = await state();
    assert.match(s.value, /^https:\/\/mock-storage-project\.supabase\.test\/storage\/v1\/object\/public\/ro-product-images\/cabinets\/\d+-[0-9a-f]{16}\.(jpg|png|webp)$/, 'URL filled in');
    assert.equal(s.previewShown, true, 'preview shown');
    assert.match(s.note, /Uploaded: first picture\.png/, 'selected file name shown');
    assert.equal(s.label, 'Replace Image');
    assert.equal(s.removeShown, true, 'Remove Image offered');
    const firstUrl = s.value;
    assert.equal(uploads().length, 1, 'one upload for one picture');

    // 2. Replace: a second picture replaces the URL
    await (await page.$('#singleProdFileInput')).uploadFile(png2);
    await page.waitForFunction(url => document.getElementById('prodImg').value !== url, { timeout: 20000 }, firstUrl);
    s = await state();
    assert.notEqual(s.value, firstUrl, 'replaced with the new URL');
    assert.equal(uploads().length, 2);

    // 3. a failed upload keeps the picture that is there
    const beforeFailure = s.value;
    storage.mode = 'fail500';
    await (await page.$('#singleProdFileInput')).uploadFile(png1);
    await page.waitForFunction(() => /Nothing was saved/.test(document.getElementById('prodImgProgressText').innerText), { timeout: 20000 });
    s = await state();
    assert.equal(s.value, beforeFailure, 'the picture is kept after a failed upload');
    assert.match(s.progressText, /Nothing was saved/, 'failure message shown');
    storage.mode = 'ok';

    // 4. Remove Image clears the field and hides the preview
    await page.evaluate(() => removeProductImage());
    s = await state();
    assert.equal(s.value, '');
    assert.equal(s.previewShown, false);
    assert.equal(s.removeShown, false);
    assert.equal(s.label, 'Upload Image');
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Category -> existing bucket folder (no new, renamed or duplicate folders) ----
const { uploadFolderForCategory, categoryKeyFor } = require('../storage_images.js');
// The folders that exist in ro-product-images (read-only listing, 30 Nov 2026).
const EXISTING_FOLDERS = ['booster-pumps', 'cabinets', 'filters', 'membrane', 'pdf-catalog', 'pipes', 'ro', 'spareparts'];
const CATEGORY_FOLDER = {
  cabinets: 'cabinets',
  pumps: 'booster-pumps',
  filters: 'filters',
  membranes: 'membrane',
  pipes: 'pipes',
  spares: 'spareparts',
  systems: 'ro',
};

test('16. every Production category maps to its existing bucket folder', () => {
  for (const [category, folder] of Object.entries(CATEGORY_FOLDER)) {
    assert.equal(uploadFolderForCategory(category), folder, category);
    assert.ok(EXISTING_FOLDERS.includes(folder), `${folder} already exists: nothing new is created`);
  }
});

test('17. other names for the same categories map to the same folders', () => {
  const names = {
    'Cabinet': 'cabinets',
    'Booster Pumps': 'booster-pumps', 'booster_pumps': 'booster-pumps', 'Pump': 'booster-pumps',
    'Filters & Cartridges': 'filters', 'Filter': 'filters',
    'Membrane': 'membrane', 'MEMBRANES': 'membrane',
    'Pipes & Tubing': 'pipes',
    'Spare Parts': 'spareparts', 'spare-parts': 'spareparts', 'Spareparts': 'spareparts', 'Spare Parts & Valves': 'spareparts',
    'RO Systems': 'ro', 'ro': 'ro', 'Water Purifiers': 'ro', 'Water Purifier': 'ro',
  };
  for (const [name, folder] of Object.entries(names)) assert.equal(uploadFolderForCategory(name), folder, name);
  assert.equal(categoryKeyFor('Spare Parts'), 'spares');
  assert.equal(categoryKeyFor('nothing like it'), '');
});

test('18. unknown, empty or unsafe category names have no folder at all (no fallback)', () => {
  for (const name of ['', '   ', 'accessories', 'product-images', 'pdf-catalog', '../../ro', 'cabinets/../x', null, undefined, 42]) {
    assert.equal(uploadFolderForCategory(name), '', String(name));
  }
});

test('20. unknown, empty or missing category: refused with a clear message and ZERO Storage requests', async () => {
  const cases = [
    { category: 'accessories' },
    { category: 'product-images' },
    { category: 'pdf-catalog' },
    { category: '' },
    { category: '   ' },
    { category: null },
    {}, // missing
  ];
  for (const extra of cases) {
    const res = await upload({ dataUrl: dataUrl('png', PNG), ...extra });
    assert.equal(res.status, 400, JSON.stringify(extra));
    assert.equal((await res.json()).error, UNSUPPORTED, JSON.stringify(extra));
  }
  assert.equal(storage.calls.length, 0, 'no Storage request of any kind');
});

test('21. the category is checked before the file: a bad category with a bad or huge file still gets the category message', async () => {
  const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5 * 1024 * 1024 + 1, 9)]);
  for (const body of [{ dataUrl: 'junk', category: 'nope' }, { dataUrl: dataUrl('png', big), category: '' }]) {
    const res = await upload(body);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, UNSUPPORTED);
  }
  assert.equal(storage.calls.length, 0);
});

test('22. valid categories still keep the 5 MB limit and the JPG/PNG/WEBP check', async () => {
  const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5 * 1024 * 1024 + 1, 9)]);
  assert.equal((await upload({ dataUrl: dataUrl('png', big), category: 'filters' })).status, 413);
  assert.equal((await upload({ dataUrl: dataUrl('png', Buffer.from('not a picture, just text')), category: 'filters' })).status, 400);
  assert.equal(uploads().length, 0);
});

test('19. the upload route stores each category in its own existing folder, never overwriting', async () => {
  const before = storage.objects.size;
  const paths = [];
  for (const [category, folder] of Object.entries(CATEGORY_FOLDER)) {
    const res = await upload({ dataUrl: dataUrl('png', PNG), category });
    const body = await res.json();
    assert.equal(res.status, 200, `${category}: ${JSON.stringify(body)}`);
    assert.match(body.path, new RegExp(`^${folder}/\\d+-[0-9a-f]{16}\\.png$`), category);
    paths.push(body.path);
  }
  assert.equal(new Set(paths).size, paths.length, 'every upload has its own name');
  assert.equal(storage.objects.size, before + paths.length, 'nothing replaced');
  assert.ok(uploads().every(c => c.headers['x-upsert'] === 'false'), 'never overwrites');
  assert.equal(storage.calls.filter(c => c.method === 'DELETE').length, 0, 'nothing deleted');
});

test('23. Admin page: no category or an unsupported one -> clear message; nothing is listed or uploaded', { skip: CHROME ? false : 'Chrome not installed' }, async () => {
  const puppeteer = require('puppeteer-core');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-cat-'));
  const pic = path.join(dir, 'picture.png');
  fs.writeFileSync(pic, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'));
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: process.env.CI ? ['--no-sandbox'] : [] });
  try {
    const page = await browser.newPage();
    const seen = [];
    page.on('request', r => { if (r.url().includes('/api/admin/storage-images') || r.url().includes('/api/admin/product-images')) seen.push(r.url()); });
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(`${base}/admin`, { waitUntil: 'networkidle0' });
    await page.type('#adminEmailInput', sandbox.credentials.admin.email);
    await page.type('#adminPasswordInput', sandbox.credentials.admin.password);
    await Promise.all([page.waitForResponse(r => r.url().includes('/api/admin/products')), page.keyboard.press('Enter')]);

    for (const category of ['', 'accessories']) {
      await page.evaluate(value => {
        const select = document.getElementById('prodCategory');
        if (value && !select.querySelector(`option[value="${value}"]`)) select.insertAdjacentHTML('beforeend', `<option value="${value}">${value}</option>`);
        select.value = value;
      }, category);

      // Choose from Supabase: message, nothing listed.
      await page.evaluate(() => openStoragePicker());
      await page.waitForFunction(text => document.getElementById('storagePickerStatus').innerText === text, { timeout: 15000 }, UNSUPPORTED);
      assert.equal(await page.evaluate(() => document.getElementById('storageImageGrid').children.length), 0, `${category || '(empty)'}: no pictures listed`);
      await page.evaluate(() => closeStoragePicker());

      // Upload Image: message; the field stays empty.
      await page.evaluate(() => { document.getElementById('prodImg').value = ''; });
      await (await page.$('#singleProdFileInput')).uploadFile(pic);
      await page.waitForFunction(text => document.getElementById('prodImgProgressText').innerText === text, { timeout: 15000 }, UNSUPPORTED);
      assert.equal(await page.evaluate(() => document.getElementById('prodImg').value), '', `${category || '(empty)'}: no picture set`);
    }
    assert.equal(seen.filter(u => u.includes('/api/admin/storage-images')).length, 0, 'the picker never listed a folder');
    assert.equal(uploads().length, 0, 'nothing reached Storage');
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
