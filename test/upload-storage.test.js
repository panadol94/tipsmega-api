"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { validateFolder, createUploadStorage, createUploadMiddleware } = require("../upload-storage");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tipsmega-upload-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, "public");
  const outside = path.join(directory, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  return { root, outside, storage: createUploadStorage(root) };
}

function store(storage, folder, extra = {}) {
  return new Promise((resolve, reject) => storage._handleFile(
    { body: { folder } },
    { originalname: "logo.png", stream: Readable.from([Buffer.from("test-image")]), ...extra },
    (error, info) => error ? reject(error) : resolve(info),
  ));
}

for (const folder of [
  "../outside", "../../etc/cron.d", "/etc/cron.d", "uploads/../../outside",
  "./uploads", "uploads/..", "uploads//logos", "uploads/", "\\outside", "C:\\outside",
  "uploads\\..\\outside", "%2e%2e/outside", "uploads%2f..", "uploads\0oops", "uploads\nname",
  {}, ["uploads"], 1, null, "x".repeat(513), "a/".repeat(8) + "a",
]) {
  test(`rejects invalid folder ${JSON.stringify(folder)}`, () => {
    assert.throws(() => validateFolder(folder), { code: "INVALID_UPLOAD_FOLDER" });
  });
}

test("preserves default and valid relative folders", () => {
  for (const folder of [undefined, ""]) assert.equal(validateFolder(folder), "uploads");
  for (const folder of ["uploads", "companies", "uploads/company logos", "uploads/brand-v2.0"])
    assert.equal(validateFolder(folder), folder);
});

test("writes a valid upload in the chosen relative directory", async t => {
  const { root, outside, storage } = fixture(t);
  const info = await store(storage, "uploads/brands");
  assert.equal(info.uploadFolder, "uploads/brands");
  assert.equal(info.size, 10);
  assert.equal(path.dirname(info.path), path.join(root, "uploads/brands"));
  assert.equal(fs.readFileSync(info.path, "utf8"), "test-image");
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("traversal fails before creating a file", async t => {
  const { root, outside, storage } = fixture(t);
  await assert.rejects(store(storage, "../outside"), { code: "INVALID_UPLOAD_FOLDER" });
  assert.deepEqual(fs.readdirSync(root), []);
  assert.deepEqual(fs.readdirSync(outside), []);
});

for (const position of ["root", "first", "nested"]) {
  test(`rejects a symlink at ${position}`, async t => {
    const { root, outside, storage } = fixture(t);
    if (position === "root") { fs.rmdirSync(root); fs.symlinkSync(outside, root); }
    if (position === "first") fs.symlinkSync(outside, path.join(root, "uploads"));
    if (position === "nested") {
      fs.mkdirSync(path.join(root, "uploads"));
      fs.symlinkSync(outside, path.join(root, "uploads/brands"));
    }
    await assert.rejects(store(storage, "uploads/brands"), { code: "INVALID_UPLOAD_FOLDER" });
    assert.deepEqual(fs.readdirSync(outside), []);
  });
}

test("directory symlink replacement cannot redirect an already anchored write", async t => {
  const { root, outside, storage } = fixture(t);
  const originalOpen = fs.openSync;
  let replaced = false;
  fs.openSync = function (target, flags, mode) {
    if (!replaced && (flags & fs.constants.O_CREAT)) {
      replaced = true;
      fs.renameSync(path.join(root, "uploads"), path.join(root, "original-uploads"));
      fs.symlinkSync(outside, path.join(root, "uploads"));
    }
    return originalOpen(target, flags, mode);
  };
  let info;
  try { info = await store(storage, "uploads"); } finally { fs.openSync = originalOpen; }
  assert.equal(replaced, true);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.readFileSync(path.join(root, "original-uploads", info.filename), "utf8"), "test-image");
});

test("client filename cannot choose a path or executable suffix", async t => {
  const { root, outside, storage } = fixture(t);
  const info = await store(storage, "uploads", { originalname: "../../outside/payload.php" });
  assert.equal(path.dirname(info.path), path.join(root, "uploads"));
  assert.equal(path.extname(info.filename), "");
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("failed upload stream leaves no partial file", async t => {
  const { root, storage } = fixture(t);
  const stream = new Readable({ read() { this.destroy(new Error("test stream failure")); } });
  await assert.rejects(store(storage, "uploads", { stream }), /test stream failure/);
  assert.deepEqual(fs.readdirSync(path.join(root, "uploads")), []);
});

test("Multer cleanup removes only the anchored stored file", async t => {
  const { storage } = fixture(t);
  const info = await store(storage, "companies");
  await new Promise((resolve, reject) => storage._removeFile({}, info, error => error ? reject(error) : resolve()));
  assert.equal(fs.existsSync(info.path), false);
});

test("invalid folder arriving AFTER the file is rejected and its staged file removed", async t => {
  const { root, outside, storage } = fixture(t);
  const info = await store(storage, undefined);
  const request = { file: info, body: { folder: "../../etc/cron.d" } };
  let status;
  let response;
  const middleware = createUploadMiddleware((req, res, callback) => callback(), storage);
  middleware(request, { status(value) { status = value; return this; }, json(value) { response = value; } }, () => assert.fail("must not reach handler"));
  assert.equal(status, 400);
  assert.equal(response.error, "Invalid upload folder");
  assert.equal(fs.existsSync(info.path), false);
  assert.deepEqual(fs.readdirSync(path.join(root, "uploads")), []);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("valid late folder retains the actual safe destination for the response URL", async t => {
  const { storage } = fixture(t);
  const info = await store(storage, undefined);
  const request = { file: info, body: { folder: "companies" } };
  let next = false;
  createUploadMiddleware((req, res, callback) => callback(), storage)(request, {}, () => { next = true; });
  assert.equal(next, true);
  assert.equal(request.file.uploadFolder, "uploads");
  assert.equal(fs.existsSync(info.path), true);
});

test("multipart size rejection is 413 without leaking internal errors", () => {
  let status;
  let response;
  const middleware = createUploadMiddleware((req, res, cb) => cb({ code: "LIMIT_FILE_SIZE", message: "/secret/path" }), {});
  middleware({}, { status(value) { status = value; return this; }, json(value) { response = value; } }, () => assert.fail());
  assert.equal(status, 413);
  assert.deepEqual(response, { ok: false, error: "Upload rejected" });
});

test("production upload route uses safe storage, middleware and actual stored folder", () => {
  const source = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.match(source, /const adminStorage = createUploadStorage\(path.join\(__dirname, "public"\)\)/);
  assert.match(source, /app.post\("\/api\/upload", createUploadMiddleware\(adminUpload.single\("file"\), adminStorage\)/);
  assert.match(source, /const folder = req.file.uploadFolder.split\("\/"\).map\(encodeURIComponent\).join\("\/"\)/);
});
