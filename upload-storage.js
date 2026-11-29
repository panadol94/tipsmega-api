"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { pipeline } = require("node:stream");

function invalidFolder() {
  const error = new Error("Invalid upload folder");
  error.code = "INVALID_UPLOAD_FOLDER";
  return error;
}

function validateFolder(value) {
  if (value === undefined || value === "") return "uploads";
  if (typeof value !== "string" || value.length > 512) throw invalidFolder();
  const segments = value.split("/");
  if (segments.length > 8 || segments.some(segment =>
    !/^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,99}$/.test(segment) ||
    segment === "." || segment === ".."
  )) throw invalidFolder();
  return segments.join("/");
}

// Linux (the deployed Docker runtime) provides an openat-style anchor through
// /proc/self/fd. Walk each component using O_NOFOLLOW, not a realpath check
// followed by an unanchored write. A symlink swap cannot redirect the write.
function openDirectory(root, folder, create) {
  if (!fs.constants.O_NOFOLLOW || !fs.constants.O_DIRECTORY || process.platform !== "linux") {
    throw new Error("Safe upload storage requires Linux directory descriptors");
  }
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  let fd;
  try {
    if (create) {
      try { fs.mkdirSync(root); } catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    fd = fs.openSync(root, flags);
    for (const segment of validateFolder(folder).split("/")) {
      const anchored = `/proc/self/fd/${fd}/${segment}`;
      if (create) {
        try { fs.mkdirSync(anchored); } catch (error) { if (error.code !== "EEXIST") throw error; }
      }
      const next = fs.openSync(anchored, flags);
      fs.closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    if (["ELOOP", "ENOTDIR"].includes(error.code)) throw invalidFolder();
    throw error;
  }
}

function createUploadStorage(publicRoot) {
  const root = path.resolve(publicRoot);
  return {
    _handleFile(req, file, callback) {
      let dirFd;
      let fileFd;
      let anchored;
      try {
        const folder = validateFolder(req.body?.folder);
        dirFd = openDirectory(root, folder, true);
        // Never use a caller-controlled filename as a filesystem component.
        const originalExtension = path.extname(file.originalname || "").toLowerCase();
        const extension = /^\.(?:jpe?g|png|gif|webp|mp4|webm|mov)$/.test(originalExtension) ? originalExtension : "";
        const filename = `${Date.now()}-${crypto.randomUUID()}${extension}`;
        anchored = `/proc/self/fd/${dirFd}/${filename}`;
        fileFd = fs.openSync(anchored,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
          0o644);
        const output = fs.createWriteStream(anchored, { fd: fileFd, autoClose: true });
        fileFd = undefined; // stream owns it from here
        pipeline(file.stream, output, error => {
          if (error) {
            try { fs.unlinkSync(anchored); } catch (_) { /* original stream error takes precedence */ }
          }
          fs.closeSync(dirFd);
          if (error) return callback(error);
          callback(null, {
            destination: path.join(root, folder), filename,
            path: path.join(root, folder, filename),
            uploadFolder: folder, size: output.bytesWritten,
          });
        });
      } catch (error) {
        if (fileFd !== undefined) fs.closeSync(fileFd);
        if (dirFd !== undefined) fs.closeSync(dirFd);
        callback(error);
      }
    },

    _removeFile(req, file, callback) {
      let dirFd;
      try {
        if (!/^[0-9]+-[0-9a-f-]+(?:\.[a-z0-9]+)?$/.test(file.filename || "")) throw invalidFolder();
        dirFd = openDirectory(root, validateFolder(file.uploadFolder), false);
        fs.unlinkSync(`/proc/self/fd/${dirFd}/${file.filename}`);
        callback(null);
      } catch (error) {
        callback(error);
      } finally {
        if (dirFd !== undefined) fs.closeSync(dirFd);
      }
    },
  };
}

// Multipart fields may follow the file. Validate again after parsing, and never
// build a response URL from an unvalidated/late field that wasn't used to store it.
function createUploadMiddleware(upload, storage) {
  return (req, res, next) => upload(req, res, error => {
    if (!error) {
      try { validateFolder(req.body?.folder); } catch (validationError) { error = validationError; }
    }
    if (!error) return next();
    const respond = () => res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400)
      .json({ ok: false, error: error.code === "INVALID_UPLOAD_FOLDER" ? "Invalid upload folder" : "Upload rejected" });
    if (req.file) return storage._removeFile(req, req.file, removalError => {
      if (removalError) console.error("Failed to remove rejected upload:", removalError.code || "unknown");
      respond();
    });
    return respond();
  });
}

module.exports = { validateFolder, createUploadStorage, createUploadMiddleware };
