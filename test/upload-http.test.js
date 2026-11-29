"use strict";

// This harness loads only Express/Multer and the upload module. It intentionally
// never imports server.js, production environment, Telegram, cron or MongoDB.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const multer = require("multer");
const { createUploadStorage, createUploadMiddleware } = require("../upload-storage");

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tipsmega-upload-http-test-"));
  const root = path.join(directory, "public");
  const outside = path.join(directory, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  const storage = createUploadStorage(root);
  const app = express();
  app.post("/upload", createUploadMiddleware(multer({ storage, limits: { fileSize: 32 } }).single("file"), storage), (req, res) => {
    res.json({ ok: true, folder: req.file.uploadFolder, filename: req.file.filename, size: req.file.size });
  });
  const server = await new Promise(resolve => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}/upload`;
  return { root, outside, url };
}

function body(folder, late = false, contents = "test-image") {
  const form = new FormData();
  if (!late) form.append("folder", folder);
  form.append("file", new Blob([contents], { type: "image/png" }), "logo.png");
  if (late) form.append("folder", folder);
  return form;
}

test("real multipart: valid folder before file is preserved", async t => {
  const { root, url } = await fixture(t);
  const response = await fetch(url, { method: "POST", body: body("companies") });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.folder, "companies");
  assert.equal(fs.readFileSync(path.join(root, result.folder, result.filename), "utf8"), "test-image");
});

test("real multipart: valid folder after file returns its actual safe destination", async t => {
  const { root, url } = await fixture(t);
  const response = await fetch(url, { method: "POST", body: body("companies", true) });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.folder, "uploads");
  assert.equal(fs.existsSync(path.join(root, result.folder, result.filename)), true);
});

for (const late of [false, true]) {
  test(`real multipart: traversal ${late ? "after" : "before"} file is rejected`, async t => {
    const { root, outside, url } = await fixture(t);
    const response = await fetch(url, { method: "POST", body: body("../outside", late) });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, "Invalid upload folder");
    assert.deepEqual(fs.readdirSync(outside), []);
    if (late) assert.deepEqual(fs.readdirSync(path.join(root, "uploads")), []);
    else assert.deepEqual(fs.readdirSync(root), []);
  });
}

test("real multipart: symlink folder cannot escape the public root", async t => {
  const { root, outside, url } = await fixture(t);
  fs.symlinkSync(outside, path.join(root, "companies"));
  const response = await fetch(url, { method: "POST", body: body("companies") });
  assert.equal(response.status, 400);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("real multipart: Multer size limit cleans up the partial file", async t => {
  const { root, url } = await fixture(t);
  const response = await fetch(url, { method: "POST", body: body("uploads", false, "x".repeat(64)) });
  assert.equal(response.status, 413);
  assert.deepEqual(fs.readdirSync(path.join(root, "uploads")), []);
});
