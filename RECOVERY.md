# API recovery safeguards

## Build and tests

- The existing deployment uses `npm install`. The historical committed lockfile
  is not synchronized with every dependency in `package.json`; do not switch to
  `npm ci` without a separately reviewed lockfile repair.
- `.npmrc` skips only ONNX Runtime's optional CUDA download. This CPU deployment
  does not request a CUDA execution provider. Do not replace this with
  `--ignore-scripts`, which also disables necessary native-package installation.
- Run `npm test` after dependencies are installed. These tests use temporary
  directories and isolated HTTP fixtures, not the production server or database.
- Run `node --check server.js` and `node --check upload-storage.js` as well.

## A server start is not a read-only smoke test

`server.js` immediately connects to MongoDB, constructs a Telegram webhook
listener and registers recurring jobs. Mongoose can create indexes; the hourly
job removes expired chat records/media, and another job sends Telegram reports.
Never run a parallel candidate with production credentials or upload mounts just
to test GET requests. Use isolated fixtures first, then the normal managed
deployment, with backups and an explicit activation plan.

## Preserve data and evidence before replacement

1. Verify the application's exact domain routing, source revision, image,
   persistent mounts and database target. Do not infer these from a similar name.
2. Save protected copies of container metadata, relevant logs/artifacts, a
   container filesystem export, upload files and a logical database backup.
   Container exports do not contain named-volume data. Keep credentials and
   incident evidence out of Git and restrict their filesystem permissions.
3. Confirm successful backup exit status and hashes; preserve original evidence.
   Do not delete uploads, seed/reset the database, or blindly restart a possibly
   altered container as a substitute for a clean recovery.
4. Deploy the tested source through the existing application. Observe the same
   deployment request to completion; retry only after reconciling its status and
   correcting a demonstrated failure.
5. Verify public `/health`, `/api/companies`, representative media and browser
   rendering. Check the actual running source hash, expected persistent mount,
   stable CPU and restart count. A queued deployment is not recovery proof.

## Scope of the upload fix

The admin media storage validates folder components, uses Linux directory file
descriptors and no-follow/exclusive file opens, validates late multipart fields,
and returns a URL for the directory actually used. Existing file-first admin
forms therefore correctly receive `/uploads/...` URLs.

This does not add upload authentication, change the separate chat-upload path,
or prove the cause of a previously stalled event loop. Early non-`uploads`
folders retain historical semantics and are not necessarily publicly served.
Treat those as separate compatibility/security work, not as solved by this patch.
