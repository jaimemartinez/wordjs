/**
 * WordJS — redirects and missing pages (/api/v1/redirects). The rules live in core/redirects.
 *
 * Two operations are public: GET /resolve, which the public site asks when it found nothing at an address,
 * and POST /missing, the 404 page's own report (index.ts mounts its per-address limiter). Everything else
 * needs `manage_options`, and every change is audited.
 */

import type { NextFunction, Request, Response } from 'express';
const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth');
const { can } = require('../middleware/permissions');
const { asyncHandler } = require('../middleware/errorHandler');
const { requireScalarQuery, requireRouteId } = require('../core/query-params');
const { recordAudit } = require('../core/audit');
const redirects = require('../core/redirects');

const manage = [authenticate, can('manage_options')];
const NOT_FOUND = { code: 'rest_redirect_not_found', message: 'Redirect not found.' };
router.param('id', requireRouteId(NOT_FOUND));

// Per administrator, or changing at any moment: no shared cache keeps any of it.
router.use((_req: Request, res: Response, next: NextFunction) => { res.set('Cache-Control', 'no-store'); next(); });

/** Runs a write and answers a refused rule with its own code. */
const ruleHandler = (fn: (req: Request, res: Response) => Promise<any>) => asyncHandler(async (req: Request, res: Response) => {
    try { return await fn(req, res); }
    catch (e: any) {
        if (!(e instanceof redirects.RedirectError)) throw e;
        return res.status(e.status).json({ code: e.code, message: e.message, data: { status: e.status } });
    }
});

function pageOf(req: Request): { page: number; perPage: number } {
    return {
        page: Math.min(Math.max(parseInt(String(req.query.page), 10) || 1, 1), 100000),
        perPage: Math.min(Math.max(parseInt(String(req.query.per_page), 10) || 20, 1), 100),
    };
}
const body = (req: Request): Record<string, unknown> =>
    (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

/**
 * @swagger
 * tags:
 *   name: Redirects
 *   description: Old addresses that lead to new ones, and the addresses visitors asked for that do not exist. Each site has its own.
 * components:
 *   schemas:
 *     Redirect:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *         source:
 *           type: string
 *           description: The old address, a path of this site. Matched without regard to case.
 *         match:
 *           type: string
 *           enum: [exact, prefix]
 *           description: prefix also redirects everything below the address, to the same target.
 *         target:
 *           type: string
 *           nullable: true
 *           description: A path of this site or an http(s) address. For an automatic redirect, its entry's address now; null while that entry is not public.
 *         status:
 *           type: integer
 *           enum: [301, 302]
 *         origin:
 *           type: string
 *           enum: [manual, auto, import]
 *         postId:
 *           type: integer
 *           nullable: true
 *         enabled:
 *           type: boolean
 *         inactive:
 *           type: string
 *           nullable: true
 *           enum: [live, target]
 *           description: Why an enabled redirect does nothing now. live - a page answers at the old address; target - the entry it leads to is not public.
 *         createdAt:
 *           type: integer
 *         updatedAt:
 *           type: integer
 */

/**
 * @swagger
 * /redirects/resolve:
 *   get:
 *     summary: Where an address that has no page leads
 *     description: Asked by the public site before it answers 404. An address a page answers never resolves, so an existing page wins over a redirect. Chains are followed here; the answer is the final address.
 *     tags: [Redirects]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: path
 *         required: true
 *         description: The requested path, percent-encoded, without a query string.
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: The final address and type; both null when the address is not redirected
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 target:
 *                   type: string
 *                   nullable: true
 *                 status:
 *                   type: integer
 *                   nullable: true
 *       400:
 *         description: path was sent more than once (rest_invalid_param)
 */
router.get('/resolve', asyncHandler(async (req: Request, res: Response) => {
    requireScalarQuery(req.query, ['path']);
    res.json((await redirects.resolveRedirect(req.query.path)) || { target: null, status: null });
}));

/**
 * @swagger
 * /redirects/missing:
 *   post:
 *     summary: Report that an address answered 404 (the 404 page's beacon)
 *     description: Anonymous. Only the path is kept - a query string is dropped, and nothing about the visitor is stored. Addresses of the panel, the API and files, and paths that look like an email address, a long number or a token, are ignored. The list holds 1000 addresses at most, and the route has its own limit per address.
 *     tags: [Redirects]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [path]
 *             properties:
 *               path:
 *                 type: string
 *     responses:
 *       204:
 *         description: Received (counted or ignored)
 *       429:
 *         description: Too many reports from this address
 */
router.post('/missing', asyncHandler(async (req: Request, res: Response) => {
    await redirects.recordMissing(body(req).path);
    res.status(204).end();
}));

/**
 * @swagger
 * /redirects/missing:
 *   get:
 *     summary: List the addresses that answered 404, the most asked for first
 *     tags: [Redirects]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer }
 *       - in: query
 *         name: per_page
 *         schema: { type: integer, maximum: 100 }
 *     responses:
 *       200:
 *         description: One page of missing addresses (id, path, hits, firstSeen, lastSeen) and the total
 *       401:
 *         description: Not logged in (rest_not_logged_in)
 *       403:
 *         description: The manage_options capability is required
 *   delete:
 *     summary: Empty the list of missing addresses
 *     tags: [Redirects]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: How many addresses were removed
 *       401:
 *         description: Not logged in (rest_not_logged_in)
 *       403:
 *         description: The manage_options capability is required
 */
router.get('/missing', ...manage, asyncHandler(async (req: Request, res: Response) => {
    requireScalarQuery(req.query, ['page', 'per_page']);
    const paging = pageOf(req);
    res.json({ ...(await redirects.listMissing(paging)), ...paging });
}));
router.delete('/missing', ...manage, asyncHandler(async (req: Request, res: Response) => {
    const removed = await redirects.deleteMissing(null);
    await recordAudit(req.user.id, 'missing_pages.delete', 'missing_pages', '', { removed });
    res.json({ removed });
}));

/**
 * @swagger
 * /redirects/missing/{key}:
 *   delete:
 *     summary: Remove one missing address from the list
 *     tags: [Redirects]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: key
 *         required: true
 *         description: The id the list gives it.
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: How many addresses were removed (1)
 *       401:
 *         description: Not logged in (rest_not_logged_in)
 *       403:
 *         description: The manage_options capability is required
 *       404:
 *         description: No such address in the list (rest_missing_page_not_found)
 */
router.delete('/missing/:key', ...manage, asyncHandler(async (req: Request, res: Response) => {
    const removed = await redirects.deleteMissing(String(req.params.key));
    if (!removed) return res.status(404).json({ code: 'rest_missing_page_not_found', message: 'Address not found.', data: { status: 404 } });
    await recordAudit(req.user.id, 'missing_pages.delete', 'missing_pages', '', { removed });
    res.json({ removed });
}));

/**
 * @swagger
 * /redirects/export:
 *   get:
 *     summary: Download the redirects as CSV
 *     description: Columns source, target, status and match, the file POST /redirects/import reads. An automatic redirect is written with its entry's address now.
 *     tags: [Redirects]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: The file
 *         content:
 *           text/csv:
 *             schema:
 *               type: string
 *       401:
 *         description: Not logged in (rest_not_logged_in)
 *       403:
 *         description: The manage_options capability is required
 */
router.get('/export', ...manage, asyncHandler(async (_req: Request, res: Response) => {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="redirects.csv"');
    res.send(await redirects.exportCsv());
}));

/**
 * @swagger
 * /redirects/import:
 *   post:
 *     summary: Import redirects from CSV
 *     description: A header names the columns (source, target, and optionally status and match; source URL, destination and HTTP code are understood too); without a header the order is old address, new address, type. Existing redirects are never replaced. At most 5000 rows. With dryRun nothing is written and the answer is the same.
 *     tags: [Redirects]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [csv]
 *             properties:
 *               csv:
 *                 type: string
 *               dryRun:
 *                 type: boolean
 *                 default: false
 *     responses:
 *       200:
 *         description: total, accepted, refusedCount, the first refused rows (line, source, target, code) and a sample of accepted ones
 *       400:
 *         description: No rows (redirect_import_empty), no source or target column (redirect_import_columns) or too many rows (redirect_import_too_large)
 *       401:
 *         description: Not logged in (rest_not_logged_in)
 *       403:
 *         description: The manage_options capability is required
 */
router.post('/import', ...manage, ruleHandler(async (req: Request, res: Response) => {
    const { csv, dryRun } = body(req);
    const result = await redirects.importCsv(csv, dryRun === true);
    if (!result.dryRun) {
        await recordAudit(req.user.id, 'redirect.import', 'redirect', '', { created: result.accepted, refused: result.refusedCount });
    }
    res.json(result);
}));

/**
 * @swagger
 * /redirects:
 *   get:
 *     summary: List the redirects, the last changed first
 *     tags: [Redirects]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer }
 *       - in: query
 *         name: per_page
 *         schema: { type: integer, maximum: 100 }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: origin
 *         schema: { type: string, enum: [manual, auto, import] }
 *     responses:
 *       200:
 *         description: One page of redirects and the total
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 items:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Redirect'
 *                 total:
 *                   type: integer
 *                 page:
 *                   type: integer
 *                 perPage:
 *                   type: integer
 *       401:
 *         description: Not logged in (rest_not_logged_in)
 *       403:
 *         description: The manage_options capability is required
 *   post:
 *     summary: Add a redirect
 *     description: Refused when the old address belongs to the panel, the API, sign-in, a plugin, media or a file, when the new one is not a path of this site or an http(s) address, and when the redirect would lead back to itself.
 *     tags: [Redirects]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [source, target]
 *             properties:
 *               source:
 *                 type: string
 *               target:
 *                 type: string
 *               status:
 *                 type: integer
 *                 enum: [301, 302]
 *                 default: 301
 *               match:
 *                 type: string
 *                 enum: [exact, prefix]
 *                 default: exact
 *     responses:
 *       201:
 *         description: The redirect
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Redirect'
 *       400:
 *         description: The redirect is refused; the code says why (redirect_source_protected, redirect_target_invalid, redirect_loop, ...)
 *       401:
 *         description: Not logged in (rest_not_logged_in)
 *       403:
 *         description: The manage_options capability is required
 *       409:
 *         description: The address already has a redirect (redirect_duplicate)
 */
router.get('/', ...manage, asyncHandler(async (req: Request, res: Response) => {
    requireScalarQuery(req.query, ['page', 'per_page', 'search', 'origin']);
    const paging = pageOf(req);
    const origin = String(req.query.origin || '');
    if (origin && !['manual', 'auto', 'import'].includes(origin)) {
        return res.status(400).json({ code: 'rest_invalid_param', message: 'origin must be manual, auto or import.', data: { status: 400 } });
    }
    const search = String(req.query.search || '').trim().slice(0, 200);
    res.json({ ...(await redirects.listRules({ ...paging, search, origin })), ...paging });
}));
router.post('/', ...manage, ruleHandler(async (req: Request, res: Response) => {
    const { source, target, status, match } = body(req);
    const rule = await redirects.createRule({ source, target, status, match });
    await recordAudit(req.user.id, 'redirect.create', 'redirect', rule.id, { source: rule.source, target: rule.target, status: rule.status, match: rule.match });
    res.status(201).json(rule);
}));

/**
 * @swagger
 * /redirects/{id}:
 *   put:
 *     summary: Change a redirect, or turn it on or off
 *     description: Only the fields sent change, under the same rules as adding one. Giving an automatic redirect another target makes it a manual one.
 *     tags: [Redirects]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               source:
 *                 type: string
 *               target:
 *                 type: string
 *               status:
 *                 type: integer
 *                 enum: [301, 302]
 *               match:
 *                 type: string
 *                 enum: [exact, prefix]
 *               enabled:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: The redirect
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Redirect'
 *       400:
 *         description: The redirect is refused; the code says why
 *       401:
 *         description: Not logged in (rest_not_logged_in)
 *       403:
 *         description: The manage_options capability is required
 *       404:
 *         description: No such redirect (rest_redirect_not_found)
 *       409:
 *         description: The address already has a redirect (redirect_duplicate)
 *   delete:
 *     summary: Delete a redirect
 *     tags: [Redirects]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Deleted
 *       401:
 *         description: Not logged in (rest_not_logged_in)
 *       403:
 *         description: The manage_options capability is required
 *       404:
 *         description: No such redirect (rest_redirect_not_found)
 */
router.put('/:id', ...manage, ruleHandler(async (req: Request, res: Response) => {
    const { source, target, status, match, enabled } = body(req);
    if (enabled !== undefined && typeof enabled !== 'boolean') {
        return res.status(400).json({ code: 'rest_invalid_param', message: 'enabled must be true or false.', data: { status: 400 } });
    }
    const rule = await redirects.updateRule(Number(req.params.id), { source, target, status, match, enabled });
    if (!rule) return res.status(404).json({ ...NOT_FOUND, data: { status: 404 } });
    await recordAudit(req.user.id, 'redirect.update', 'redirect', rule.id, { source: rule.source, target: rule.target, status: rule.status, match: rule.match, enabled: rule.enabled });
    res.json(rule);
}));
router.delete('/:id', ...manage, asyncHandler(async (req: Request, res: Response) => {
    const rule = await redirects.deleteRule(Number(req.params.id));
    if (!rule) return res.status(404).json({ ...NOT_FOUND, data: { status: 404 } });
    await recordAudit(req.user.id, 'redirect.delete', 'redirect', req.params.id, { source: rule.source_path, target: rule.target });
    res.json({ deleted: true });
}));

module.exports = router;
