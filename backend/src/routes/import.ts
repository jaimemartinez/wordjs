/**
 * WordJS - Import Routes
 * /api/v1/import/*
 *
 * WordPress (WXR) importer endpoints. Admin-only. Uploads the .xml export, then either previews the
 * entity counts (analyze) or runs the idempotent import.
 */

import type { Request, Response } from 'express';
// multer is loaded with require() below, so nothing in this file pulls its types into the program.
// This type-only import does, which is also what gives `req.file` its Express.Multer.File type.
import type { FileFilterCallback } from 'multer';
const express = require('express');
const router = express.Router();
const multer = require('multer');
const fs = require('fs');
// accountAuthorityOnly: a WXR import creates an account for every author it cannot match, so it is not for
// an API token nor for a session started at an address other than the main one (middleware/auth.ts
// refuseAccountAuthority).
const { authenticate, accountAuthorityOnly } = require('../middleware/auth');
const { isAdmin } = require('../middleware/permissions');
const { asyncHandler, UploadRejectedError } = require('../middleware/errorHandler');
const { analyzeWxr, importWxr } = require('../core/wxr-import');
const { privateSourceAllowed } = require('../core/wxr-media');
const importJobs = require('../core/wxr-import-jobs');

/**
 * @swagger
 * tags:
 *   name: Import
 *   description: Import content from other platforms (WordPress WXR)
 */

// Configure multer for WXR (.xml) uploads.
const upload = multer({
    dest: 'os-tmp/',
    limits: {
        fileSize: 100 * 1024 * 1024, // 100MB — WXR exports of large sites can be sizeable
        files: 1,
        fields: 10,
        fieldSize: 16 * 1024,
        fieldNameSize: 100,
        parts: 15,
        headerPairs: 200,
    },
    fileFilter: (req: Request, file: Express.Multer.File, cb: FileFilterCallback) => {
        const name = (file.originalname || '').toLowerCase();
        const okType = ['text/xml', 'application/xml', 'application/rss+xml', 'application/octet-stream'].includes(file.mimetype);
        if (okType || name.endsWith('.xml') || name.endsWith('.wxr')) {
            cb(null, true);
        } else {
            cb(new UploadRejectedError(415, 'rest_upload_invalid_type', 'Only WordPress WXR .xml files are allowed'));
        }
    },
});

function readAndCleanup(filePath: string): string {
    try {
        return fs.readFileSync(filePath, 'utf-8');
    } finally {
        fs.unlink(filePath, () => { /* best-effort temp cleanup */ });
    }
}

/**
 * POST /api/v1/import/wordpress/analyze
 * Dry-run: parse the WXR and return entity counts without writing anything.
 */
/**
 * @swagger
 * /import/wordpress/analyze:
 *   post:
 *     summary: Dry-run a WordPress WXR file and report what it contains
 *     description: Parses the upload and returns entity counts without writing anything. The accepted upload is a single file of at most 100 MB whose MIME is an XML family or whose name ends in .xml or .wxr; the temporary file is removed as soon as it has been read.
 *     tags: [Import]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file]
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *     responses:
 *       200:
 *         description: The entity counts the file would import
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 analysis:
 *                   type: object
 *       400:
 *         description: No file (no_file), the upload could not be read (read_failed), or it is not a valid WXR document (invalid_wxr)
 *       401:
 *         description: Not logged in (rest_not_logged_in)
 *       403:
 *         description: Not an administrator
 */
router.post('/wordpress/analyze', authenticate, isAdmin, upload.single('file'), asyncHandler(async (req: Request, res: Response) => {
    if (!req.file) {
        return res.status(400).json({ code: 'no_file', message: 'No WXR file uploaded (field "file").' });
    }
    let xml: string;
    try {
        xml = readAndCleanup(req.file.path);
    } catch (e: any) {
        return res.status(400).json({ code: 'read_failed', message: e.message });
    }
    try {
        const analysis = analyzeWxr(xml);
        // Tells the screen whether to offer the private-source option on this site at all.
        return res.json({ success: true, analysis, privateSourceAllowed: privateSourceAllowed() });
    } catch (e: any) {
        return res.status(400).json({ code: 'invalid_wxr', message: e.message });
    }
}));

/**
 * The media modes core/wxr-media accepts, as an HTTP-facing allowlist.
 *
 * The route used to expose only the coarse `importAttachments` boolean, which meant the admin UI could
 * ask for a DOWNLOAD (up to `maxTotalBytes` of third-party fetches) but never for `link` or `skip`, and
 * could never opt a migration out of https. Both knobs are admin-only and both are guarded downstream:
 * `allowHttp` still cannot reach a private address (core/egress-guard resolves and pins every hop) and
 * its loopback exception additionally requires a non-production nodeEnv.
 */
const MEDIA_MODES: ReadonlySet<string> = new Set(['download', 'link', 'skip']);

/** The form options POST /wordpress reads; each must arrive as exactly one text value. */
const IMPORT_FIELDS = ['defaultAuthorId', 'media', 'importAttachments', 'importComments', 'allowHttp', 'allowPrivateSource'] as const;

/**
 * POST /api/v1/import/wordpress
 * Run the import. Body fields (multipart): defaultAuthorId, importComments ("1"/"0"),
 * media ("download"/"link"/"skip"), allowHttp ("1"/"0"), importAttachments ("1"/"0", legacy).
 */
/**
 * @swagger
 * /import/wordpress:
 *   post:
 *     summary: Import a WordPress WXR file
 *     description: Idempotent - re-importing the same file does not duplicate content. The import runs as a background job, one per site. A quick one is answered with its summary (200), a long one with 202 and the job to follow, and the same request again while it runs joins that job. Run the analyze endpoint first to see what will be written. The default author is the importing administrator unless a usable defaultAuthorId is supplied. In the default `download` media mode the server FETCHES every attachment named in the export from its original host, so the run performs outbound requests to third-party URLs under the SSRF guard and the size caps described per field.
 *     tags: [Import]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file]
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *               defaultAuthorId:
 *                 type: integer
 *                 description: Author for content whose original author cannot be resolved. Defaults to the calling administrator.
 *               importComments:
 *                 type: string
 *                 enum: ["0", "1"]
 *                 default: "1"
 *                 description: Comments are imported unless this is exactly 0.
 *               media:
 *                 type: string
 *                 enum: [download, link, skip]
 *                 default: download
 *                 description: >
 *                   What to do with attachment items. `download` fetches every file named in the export and stores it
 *                   in the media library (bounded by a 50 MB per-file and a 1 GB per-run cap, https only unless
 *                   allowHttp is set); `link` creates the record and keeps the remote URL, downloading nothing;
 *                   `skip` ignores attachments entirely. Omitted (or not one of these), the legacy importAttachments
 *                   switch decides; with neither field the import uses `download`, the same default as the core
 *                   importer and the admin screen.
 *               allowHttp:
 *                 type: string
 *                 enum: ["0", "1"]
 *                 default: "0"
 *                 description: >
 *                   Allow `http://` attachment sources. Off by default because a migration source that is not https
 *                   is a downgrade. It does not weaken the SSRF guard - a private or loopback address is still
 *                   refused, whatever the scheme.
 *               allowPrivateSource:
 *                 type: string
 *                 enum: ["0", "1"]
 *                 default: "0"
 *                 description: >
 *                   Allow downloads from the export's own site when it is on a private network (a WordPress on
 *                   the LAN, an intranet, a staging host). Only that host; loopback, link-local and cloud
 *                   metadata addresses stay refused, and only files whose content signature confirms their type
 *                   are stored. Accepted on the primary site, or anywhere with WORDJS_IMPORT_ALLOW_PRIVATE_SOURCE=1;
 *                   elsewhere the request is refused with 403 private_source_not_allowed.
 *               importAttachments:
 *                 type: string
 *                 enum: ["0", "1"]
 *                 description: Legacy coarse switch, used only when `media` is absent. 0 means `media=skip`; 1, or the field omitted, means `media=download`.
 *     responses:
 *       200:
 *         description: The import finished within the request; its summary (and `job`)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 summary:
 *                   type: object
 *       202:
 *         description: >-
 *           The import is still running in the background (`job`, follow it with GET
 *           /import/wordpress/jobs/{id}). `reused` is true when the same file with the same options
 *           was already being imported (a retried request): no second import is started.
 *       400:
 *         description: No file (no_file), the upload could not be read (read_failed), an option sent more than once (rest_invalid_param), or it is not a valid WXR document (invalid_wxr)
 *       409:
 *         description: Another import is running on this site (import_running, with that `job`)
 *       401:
 *         description: Not logged in (rest_not_logged_in)
 *       403:
 *         description: >-
 *           Not an administrator, rest_token_management_forbidden (an API token), or
 *           rest_account_bound_session (a session started at an address other than the main one): the
 *           import creates accounts for the authors it cannot match. Also private_source_not_allowed when
 *           allowPrivateSource is set on a site that may not use it.
 */
// Refused BEFORE the upload is read, so a refused request leaves no temporary file behind.
router.post('/wordpress', authenticate, isAdmin, accountAuthorityOnly, upload.single('file'), asyncHandler(async (req: Request, res: Response) => {
    if (!req.file) {
        return res.status(400).json({ code: 'no_file', message: 'No WXR file uploaded (field "file").' });
    }
    let xml: string;
    try {
        xml = readAndCleanup(req.file.path);
    } catch (e: any) {
        return res.status(400).json({ code: 'read_failed', message: e.message });
    }
    // Every option is ONE text field. A field sent twice arrives as an array, and an array never equals
    // '0' — so an opt-out such as importAttachments=0 or importComments=0 would silently not apply. A
    // repeated (or non-text) option is refused instead of being resolved one way or the other.
    for (const field of IMPORT_FIELDS) {
        const value = req.body?.[field];
        if (value !== undefined && typeof value !== 'string') {
            return res.status(400).json({ code: 'rest_invalid_param', message: `The "${field}" option must be sent once, as a single value.` });
        }
    }
    // A secondary site's administrator cannot point the server at the network's private hosts (core
    // enforces the same rule; refusing here gives a clear answer instead of a per-file failure).
    if (req.body?.allowPrivateSource === '1' && !privateSourceAllowed()) {
        return res.status(403).json({
            code: 'private_source_not_allowed',
            message: 'Downloads from a private network address are only allowed on the primary site (or with WORDJS_IMPORT_ALLOW_PRIVATE_SOURCE=1).',
        });
    }

    // Default author = the importing admin unless a valid id is supplied.
    const requested = parseInt(req.body?.defaultAuthorId, 10);
    const defaultAuthorId = Number.isInteger(requested) && requested > 0 ? requested : req.user.id;

    // `media` wins when it is a mode we know; otherwise the legacy boolean decides, and with neither the
    // route falls back to core's own default (`download`), the same one the admin UI preselects. Only an
    // explicit `importAttachments=0` opts out through the legacy switch.
    const requestedMode = String(req.body?.media ?? '');
    const media = MEDIA_MODES.has(requestedMode)
        ? (requestedMode as 'download' | 'link' | 'skip')
        : (req.body?.importAttachments === '0' ? 'skip' : 'download');

    const options = {
        defaultAuthorId,
        importComments: req.body?.importComments !== '0',
        media,
        allowHttp: req.body?.allowHttp === '1',
        allowPrivateSource: req.body?.allowPrivateSource === '1',
    };
    // The import runs as a background job (core/wxr-import-jobs): one per site, a retried POST of the
    // same file joins the running job instead of importing twice. A quick import is still answered with
    // its summary; a long one with 202 and the job to follow (GET /import/wordpress/jobs/:id).
    let started;
    try {
        started = importJobs.startImport(xml, options, req.user.id, (onProgress: any) => importWxr(xml, { ...options, onProgress }));
    } catch (e: any) {
        if (e instanceof importJobs.ImportJobError) {
            return res.status(e.status).json({ code: e.code, message: e.message, job: e.job });
        }
        throw e;
    }
    await importJobs.settleWithin(started.settled, importJobs.answerWithinMs());
    const job = importJobs.getJob(started.job.id) || started.job;
    if (job.status === 'done') return res.json({ success: true, summary: job.summary, job });
    if (job.status === 'failed') {
        // A bad file fails at once (parsing is the import's first step) and is the client's fault.
        const status = job.error && job.error.code === 'invalid_wxr' ? 400 : 500;
        return res.status(status).json({ code: job.error ? job.error.code : 'import_failed', message: job.error ? job.error.message : 'The import failed.', job });
    }
    return res.status(202).json({ success: true, job, reused: started.reused });
}));

/**
 * @swagger
 * /import/wordpress/jobs/{id}:
 *   get:
 *     tags: [Import]
 *     summary: Follow a WordPress import running in the background
 *     description: >-
 *       The state of an import started with POST /import/wordpress: `running` with how many items of the
 *       export are handled so far, `done` with its summary, or `failed` with the reason. Jobs are kept
 *       for an hour after they finish, in memory (a restart forgets them).
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: The job
 *       401:
 *         description: Not logged in (rest_not_logged_in)
 *       403:
 *         description: Not an administrator
 *       404:
 *         description: No such job on this site (import_job_not_found)
 */
router.get('/wordpress/jobs/:id', authenticate, isAdmin, asyncHandler(async (req: Request, res: Response) => {
    const job = importJobs.getJob(String(req.params.id));
    if (!job) return res.status(404).json({ code: 'import_job_not_found', message: 'No such import on this site (it may have finished more than an hour ago, or the server restarted).' });
    res.json({ job });
}));

module.exports = router;
