/**
 * WordJS - SEO Routes
 * Endpoints for sitemap.xml, robots.txt, and SEO-related endpoints
 */

import type { NextFunction, Request, Response } from 'express';

const express = require('express');
const log = require('../core/module-logger').moduleLogger('routes/seo');
const router = express.Router();
const Post = require('../models/Post');
const { getOption } = require('../core/options');
// THE ONE LINK BASE (core/site-address): the `siteurl` mirror, else the configured main address. These
// documents are cached publicly and read by crawlers, so they must never print the Host a request
// happened to carry — that fallback let anyone who reached the site under another name (an IP, an
// alias, a forged Host) write that name into the sitemap, robots.txt and every feed.
const { linkBase } = require('../core/site-address');
const { generateSitemap, generateRobotsTxt, generateRssFeed } = require('../core/seo-helper');
const { anonymousTeaserView, gatedPostSql } = require('../core/content-access');
const {
    SITEMAP_MAX_URLS,
    SITEMAP_FETCH_CAP,
    feedItems,
    generateAtomFeed,
    generateJsonFeed,
    generateCommentsRssFeed,
    sitemapChunks,
    sitemapChunkName,
    generateSitemapIndex,
    generateSitemapUrlset,
    resolveFeedLimit,
    publicSeoUrl,
    isoDay,
} = require('../core/feeds');
const { toLanguageTag } = require('../core/language-tag');
const { authenticate } = require('../middleware/auth');
const { can, isAdmin } = require('../middleware/permissions');
const { asyncHandler } = require('../middleware/errorHandler');
const { recordAudit } = require('../core/audit');
const linkCheck = require('../core/link-check');
const { requireRouteId, routeIdOrNull, requireScalarQuery } = require('../core/query-params');
// GET /seo/meta/:postId reads an entry by id: it takes the content API's read rule, not a copy of it.
const { canReadRecordThroughRest } = require('../core/attachment-visibility');
const { canReadPostContent } = require('../core/post-capabilities');

// THE ROUTE-ID CONTRACT — see core/query-params. `GET /seo/meta/:postId` guarded its id with
// `if (!postId)`, which catches NaN and 0 and nothing else: `/seo/meta/9999999999` sailed past it into
// `Post.findById` and became `22003 value out of range for type integer` — a 500 — on Postgres, and
// `/seo/meta/12abc` returned post 12's SEO metadata under a URL that is not post 12's.
//
// The refusal body is passed WHOLE (`{ body }`) instead of as a code/message pair because this route's
// own not-found answer is `{ error: 'Post not found' }`, with no `code` field at all. Sending the REST
// triple here would make a malformed id distinguishable from an absent one, which is the exact
// disclosure the contract exists to close.
router.param('postId', requireRouteId({ body: { error: 'Post not found' } }));

/**
 * @swagger
 * tags:
 *   name: SEO
 *   description: Search Engine Optimization endpoints
 */

/*
 * WHY EVERY PUBLIC OPERATION BELOW CARRIES `security: []`, AND WHY OMITTING IT IS NOT NEUTRAL.
 *
 * config/swagger.ts declares a DOCUMENT-level `security: [{ bearerAuth: [] }]`, which OpenAPI applies
 * to every operation that does not override it. An operation with no `security` key therefore does not
 * mean "unspecified" — it means "a JWT is REQUIRED". Every route in this file except `/seo/meta/{postId}`
 * is registered with no `authenticate` and no `optionalAuth`: they are fetched by crawlers and feed
 * readers with no credential at all. Leaving the key off published a spec that told swagger-ui to draw a
 * padlock on robots.txt and told a generated client to refuse the call unauthenticated.
 *
 * `security: []` (the EMPTY list) is the override that says "no credential"; the two-alternative form
 * (`- bearerAuth: []` then `- {}`) is for the optionalAuth routes elsewhere in the tree, which behave
 * differently when a credential is present. Nothing here behaves differently, so the empty list is the
 * truthful one. The admin preview at the bottom keeps its `bearerAuth`.
 */

/**
 * Is this RAW `post_meta.meta_value` the author's "hide from search engines" flag?
 *
 * The value arrives straight from SQL (no model layer, so no JSON.parse): the editor stores a
 * boolean, which Post.updateMeta String()s to `'true'` / `'false'`, while imported and legacy
 * content uses `1` / `'yes'` / `'on'`. Everything else — an absent row, `'false'`, `'0'`, junk —
 * means indexable. Deliberately fail-OPEN: reading "hidden" out of a value nobody recognises would
 * silently pull a live page out of the sitemap.
 */
function isNoindexMeta(value: any): boolean {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value === 1;
    if (typeof value !== 'string') return false;
    // A value written through JSON.stringify arrives quoted (`"true"`) — unwrap before comparing.
    const normalized = value.trim().replace(/^"(.*)"$/, '$1').trim().toLowerCase();
    return ['true', '1', 'yes', 'on'].includes(normalized);
}

/**
 * The content rows the sitemap prints, in ONE query used by `/sitemap.xml` AND by every child
 * sitemap.
 *
 * Only the columns the sitemap prints — findAll dragged up to 10 000 FULL rows (post_content
 * included) through the model layer to emit slug + lastmod. The cap is now SITEMAP_FETCH_CAP, high
 * enough that a chunked site's index and children see the whole catalogue rather than its first page.
 *
 * Plus the ONE meta the sitemap has to obey: `noindex`. A post the author hid from search engines
 * must not be SUBMITTED to them either — generateSitemap has always skipped `post.noindex`, but
 * nothing ever selected it, so the flag was permanently undefined. A correlated scalar subquery, not
 * a JOIN: post_meta has no UNIQUE (post_id, meta_key) on legacy installs, and a duplicate row would
 * print the same <url> twice.
 *
 * PASSWORD-PROTECTED ENTRIES ARE NOT SUBMITTED (WordPress core sitemaps exclude them too): a search
 * engine would only ever crawl the "this content is password protected" placeholder, and the read
 * projection withholds the body anyway (routes/posts.ts serializeVisibleContent).
 *
 * SHARED ON PURPOSE. The index advertises which children exist and each child prints a slice; if the
 * two read the catalogue differently — a different filter, a different ORDER BY, a different cap —
 * a URL falls between them and is never submitted at all. One loader, one ordering, one filter.
 */
async function loadSitemapContent() {
    const { dbAsync } = require('../config/database');
    const rows = await dbAsync.all(
        "SELECT p.post_name, p.post_type, p.post_status, p.post_modified, p.post_date, " +
        "(SELECT pm.meta_value FROM post_meta pm WHERE pm.post_id = p.id AND pm.meta_key = 'noindex' LIMIT 1) AS noindex_meta " +
        "FROM posts p " +
        "WHERE p.post_type IN ('post', 'page') AND p.post_status = 'publish' " +
        "AND (p.post_password IS NULL OR p.post_password = '') " +
        `ORDER BY p.post_date DESC LIMIT ${Number(SITEMAP_FETCH_CAP)}`
    );
    return rows.map((r: any) => ({
        postName: r.post_name, postType: r.post_type, postStatus: r.post_status,
        postModified: r.post_modified, postDate: r.post_date,
        noindex: isNoindexMeta(r.noindex_meta),
    }));
}

/** One `<url>` block, with the changefreq/priority/lastmod the single-file sitemap has always used. */
function contentEntry(post: any, siteUrl: string) {
    return {
        loc: `${siteUrl}/${post.postName}`, // matches the page's rel=canonical — /<slug> for posts AND pages
        lastmod: isoDay(post.postModified || post.postDate),
        changefreq: 'weekly',
        priority: post.postType === 'page' ? '0.8' : '0.6',
    };
}

/**
 * The taxonomy archives, for the terms child sitemap. Only terms that actually have content
 * (`count > 0`) — an empty archive is a thin page, and submitting it is how a site earns a
 * "crawled, currently not indexed" pile.
 */
async function loadTermEntries(siteUrl: string) {
    const { dbAsync } = require('../config/database');
    const rows = await dbAsync.all(
        "SELECT t.slug, tt.taxonomy FROM terms t " +
        "JOIN term_taxonomy tt ON t.term_id = tt.term_id " +
        "WHERE tt.taxonomy IN ('category', 'post_tag') AND tt.count > 0 AND t.slug <> '' " +
        `ORDER BY tt.taxonomy ASC, t.slug ASC LIMIT ${Number(SITEMAP_FETCH_CAP)}`
    );
    return rows.map((r: any) => ({
        loc: `${siteUrl}/${r.taxonomy === 'category' ? 'category' : 'tag'}/${r.slug}`,
        lastmod: null, // a term carries no date; a fabricated one would just re-crawl the archive
        changefreq: 'weekly',
        priority: '0.4',
    }));
}

/**
 * The author archives (`/author/<slug>`) of everyone with a published, unprotected post. The slug is the
 * public one Post.toJSON hands out — user_nicename, else the numeric id — never the login.
 */
async function loadAuthorEntries(siteUrl: string) {
    const { dbAsync } = require('../config/database');
    const rows = await dbAsync.all(
        "SELECT u.id, u.user_nicename FROM users u WHERE EXISTS (SELECT 1 FROM posts p WHERE p.author_id = u.id " +
        "AND p.post_type = 'post' AND p.post_status = 'publish' AND (p.post_password IS NULL OR p.post_password = '')) " +
        `ORDER BY u.id ASC LIMIT ${Number(SITEMAP_FETCH_CAP)}`
    );
    return rows.map((r: any) => {
        const nicename = r.user_nicename == null ? '' : String(r.user_nicename).trim();
        return { loc: `${siteUrl}/author/${encodeURIComponent(nicename || String(r.id))}`, lastmod: null, changefreq: 'weekly', priority: '0.3' };
    });
}

/** Category, tag and author archives: what the post entries alone never submitted. */
async function loadArchiveEntries(siteUrl: string) {
    return [...await loadTermEntries(siteUrl), ...await loadAuthorEntries(siteUrl)];
}

/** The homepage entry, identical to the one the single-file sitemap prints first. */
function homeEntry(siteUrl: string) {
    return { loc: `${siteUrl}/`, lastmod: null, changefreq: 'daily', priority: '1.0' };
}

/**
 * Group the catalogue the way the index chunks it — posts, pages, terms (the order SITEMAP_KINDS
 * fixes). The homepage LEADS the `pages` group rather than getting a child of its own: that group
 * therefore always exists, and `/` is always the first URL of `sitemap-pages-1.xml`.
 */
async function sitemapGroups(content: any[], siteUrl: string) {
    const visible = content.filter((post: any) => post.postStatus === 'publish' && !post.noindex && post.postName);
    return {
        posts: visible.filter((p: any) => p.postType !== 'page').map((p: any) => contentEntry(p, siteUrl)),
        pages: [homeEntry(siteUrl), ...visible.filter((p: any) => p.postType === 'page').map((p: any) => contentEntry(p, siteUrl))],
        terms: await loadArchiveEntries(siteUrl),
    };
}

// WHERE THESE DOCUMENTS ARE PUBLISHED IS NOT WHERE THEY ARE GENERATED.
//
// Every URL this router PRINTS — the `<loc>` of each sitemap child, each feed's `self` link, the
// `Sitemap:` line of robots.txt — goes through `publicSeoUrl()` (core/feeds.ts), which addresses the
// document at the site root. It used to be `siteUrl + req.baseUrl`, i.e. `<siteUrl>/api/v1/seo/…`:
// the router's own mount, and the very prefix the robots.txt below tells crawlers to skip
// (`Disallow: /api/`). Every child sitemap was therefore submitted at a URL the same file forbids,
// and every feed self-identified at a URL no reader would guess. The frontend publishes each of
// these documents at the public URL and proxies the request back here, so the generator stays in one
// place while the advertisement is an address the outside world can actually use.

/**
 * THE SWITCH, resolved ONCE for both the index and the children.
 *
 * Counted over what the single file would print — the homepage plus every visible post and page —
 * because that is the file whose size is the problem. At or below SITEMAP_MAX_URLS nothing changes:
 * the same generator produces the same bytes it always has, so an ordinary site's sitemap does not
 * move the day this route learns to chunk. Above it, the response becomes an index and the URLs move
 * into children of at most SITEMAP_MAX_URLS each.
 *
 * The children come from the same call, so exactly one representation of the sitemap is live at any
 * moment: while the site is small the children do not exist (a chunk URL is a 404, not a second copy
 * of the same URLs), and while it is chunked the index advertises every child that answers.
 */
async function sitemapPlan() {
    const siteUrl = await linkBase();
    const content = await loadSitemapContent();
    const visible = content.filter((post: any) => post.postStatus === 'publish' && !post.noindex && post.postName);
    const chunked = visible.length + 1 > SITEMAP_MAX_URLS; // + the homepage

    return {
        siteUrl,
        content,
        chunked,
        // Only a chunked site pays for the taxonomy query.
        chunks: chunked ? sitemapChunks(await sitemapGroups(content, siteUrl)) : [],
    };
}

/**
 * @swagger
 * /seo/sitemap.xml:
 *   get:
 *     summary: Get dynamic XML sitemap (a urlset, or a sitemapindex once the site outgrows one file)
 *     tags: [SEO]
 *     security: []
 *     responses:
 *       200:
 *         description: XML sitemap
 *         content:
 *           application/xml:
 *             schema:
 *               type: string
 */
router.get('/sitemap.xml', async (req: Request, res: Response) => {
    try {
        const plan = await sitemapPlan();

        const xml = plan.chunked
            ? generateSitemapIndex(plan.chunks, { siteUrl: plan.siteUrl })
            : await generateSitemap(plan.content, { siteUrl: plan.siteUrl, extraEntries: await loadArchiveEntries(plan.siteUrl) });

        res.set('Content-Type', 'application/xml');
        res.set('Cache-Control', 'public, max-age=3600'); // Cache for 1 hour
        res.send(xml);
    } catch (error) {
        log.error({ err: error }, 'Sitemap error');
        res.status(500).send('Error generating sitemap');
    }
});

/**
 * @swagger
 * /seo/sitemap-{kind}-{page}.xml:
 *   get:
 *     summary: One chunk of the sitemap index (posts, pages or terms), at most 1000 URLs
 *     tags: [SEO]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: kind
 *         required: true
 *         schema:
 *           type: string
 *           enum: [posts, pages, terms]
 *       - in: path
 *         name: page
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: XML urlset
 *       404:
 *         description: No such chunk
 */
router.get('/sitemap-:kind-:page.xml', async (req: Request, res: Response) => {
    try {
        const plan = await sitemapPlan();

        // The chunk is looked up in the SAME list the index advertises, so a name the index never
        // printed is a 404 rather than an empty urlset — including every chunk of a site that has
        // since shrunk back below the threshold, and every chunk of a site that never crossed it.
        const name = sitemapChunkName(String(req.params.kind), Number(req.params.page));
        const chunk = plan.chunks.find((c: any) => sitemapChunkName(c.kind, c.page) === name);
        if (!chunk) {
            res.status(404).set('Content-Type', 'text/plain').send('Sitemap not found');
            return;
        }

        res.set('Content-Type', 'application/xml');
        res.set('Cache-Control', 'public, max-age=3600');
        res.send(generateSitemapUrlset(chunk.entries));
    } catch (error) {
        log.error({ err: error }, 'Sitemap chunk error');
        res.status(500).send('Error generating sitemap');
    }
});

/**
 * @swagger
 * /seo/robots.txt:
 *   get:
 *     summary: Get dynamic robots.txt
 *     tags: [SEO]
 *     security: []
 *     responses:
 *       200:
 *         description: robots.txt content
 *         content:
 *           text/plain:
 *             schema:
 *               type: string
 */
router.get('/robots.txt', async (req: Request, res: Response) => {
    try {
        const siteUrl = await linkBase();
        const options = require('../core/options');
        const discourage = !(await options.getBooleanOption('blog_public', true));
        const extra = await options.getOption('robots_txt_extra', '');
        const robotsTxt = generateRobotsTxt(siteUrl, publicSeoUrl(siteUrl, 'sitemap.xml'), discourage, extra);

        res.set('Content-Type', 'text/plain');
        res.set('Cache-Control', 'public, max-age=86400'); // Cache for 1 day
        res.send(robotsTxt);
    } catch (error) {
        log.error({ err: error }, 'Robots.txt error');
        res.status(500).send('Error generating robots.txt');
    }
});

/**
 * @swagger
 * /seo/feed.xml:
 *   get:
 *     summary: RSS 2.0 feed of the latest published posts
 *     tags: [SEO]
 *     security: []
 *     responses:
 *       200:
 *         description: RSS feed
 *         content:
 *           application/rss+xml:
 *             schema:
 *               type: string
 */
/**
 * Everything every feed needs, read once and in one place: the four channel options and the item
 * count. The `self` URL is NOT one of them — each route builds its own through `publicSeoUrl`,
 * because it is the one thing that differs between the channels this helper is shared by.
 *
 * WPLANG holds a LOCALE (`en_US` — locale files are named by that exact spelling); RSS <language>
 * wants a BCP 47 TAG, whose subtag separator is a hyphen. Convert here, at the boundary, instead of
 * storing a second spelling that could drift from the first.
 *
 * The item count comes from `posts_per_rss` when an admin has set it and otherwise stays at the 20
 * this route has always sent — see resolveFeedLimit for why `posts_per_page` is NOT the fallback.
 */
async function feedChannel() {
    const siteUrl = await linkBase();
    return {
        siteUrl,
        title: await getOption('blogname', 'WordJS Site'),
        description: await getOption('blogdescription', ''),
        language: toLanguageTag(await getOption('WPLANG', 'en')),
        limit: resolveFeedLimit(await getOption('posts_per_rss', null)),
    };
}

/** Feeds are public, cacheable and short-lived — the same 15 minutes RSS has always advertised. */
function sendFeed(res: Response, contentType: string, body: string) {
    res.set('Content-Type', contentType);
    res.set('Cache-Control', 'public, max-age=900'); // 15 min
    res.send(body);
}

router.get('/feed.xml', async (req: Request, res: Response) => {
    try {
        const channel = await feedChannel();
        const posts = await anonymousTeaserView(await Post.findAll({ type: 'post', status: 'publish', limit: channel.limit }));
        // The self link is stated rather than left to the generator's default: that default is
        // `<siteUrl>/feed`, an address nothing has ever served, so this channel was the only one
        // pointing at a URL that 404s.
        const xml = generateRssFeed(posts, { ...channel, selfUrl: publicSeoUrl(channel.siteUrl, 'feed.xml') });

        sendFeed(res, 'application/rss+xml; charset=utf-8', xml);
    } catch (error) {
        log.error({ err: error }, 'RSS feed error');
        res.status(500).send('Error generating feed');
    }
});

/**
 * @swagger
 * /seo/feed.atom:
 *   get:
 *     summary: Atom 1.0 feed of the latest published posts
 *     tags: [SEO]
 *     security: []
 *     responses:
 *       200:
 *         description: Atom feed
 *         content:
 *           application/atom+xml:
 *             schema:
 *               type: string
 */
router.get('/feed.atom', async (req: Request, res: Response) => {
    try {
        const channel = await feedChannel();
        const posts = await anonymousTeaserView(await Post.findAll({ type: 'post', status: 'publish', limit: channel.limit }));
        const xml = generateAtomFeed(feedItems(posts, channel), {
            ...channel,
            selfUrl: publicSeoUrl(channel.siteUrl, 'feed.atom'),
        });

        sendFeed(res, 'application/atom+xml; charset=utf-8', xml);
    } catch (error) {
        log.error({ err: error }, 'Atom feed error');
        res.status(500).send('Error generating feed');
    }
});

/**
 * @swagger
 * /seo/feed.json:
 *   get:
 *     summary: JSON Feed 1.1 of the latest published posts
 *     tags: [SEO]
 *     security: []
 *     responses:
 *       200:
 *         description: JSON feed
 *         content:
 *           application/feed+json:
 *             schema:
 *               type: string
 */
router.get('/feed.json', async (req: Request, res: Response) => {
    try {
        const channel = await feedChannel();
        const posts = await anonymousTeaserView(await Post.findAll({ type: 'post', status: 'publish', limit: channel.limit }));
        const json = generateJsonFeed(feedItems(posts, channel), {
            ...channel,
            selfUrl: publicSeoUrl(channel.siteUrl, 'feed.json'),
        });

        // res.send() of a STRING, not res.json() of an object: the body is already serialised and the
        // content type is the JSON Feed one, not application/json.
        sendFeed(res, 'application/feed+json; charset=utf-8', json);
    } catch (error) {
        log.error({ err: error }, 'JSON feed error');
        res.status(500).send('Error generating feed');
    }
});

/**
 * A scoped RSS channel: the SAME generator and the same item shape as `/feed.xml`, over a filtered
 * post list, with the `link`/`selfUrl` that say which scope it is.
 *
 * `posts` is loaded by the caller because each scope selects differently; what is shared here is
 * everything a reader can tell apart, so a category feed cannot end up shaped unlike the site feed.
 */
async function sendScopedRss(req: Request, res: Response, scope: { posts: any[]; name: string; link: string; selfPath: string }) {
    const channel = await feedChannel();
    // Every scoped channel publishes a gated entry's teaser, never its body (core/content-access).
    const xml = generateRssFeed(await anonymousTeaserView(scope.posts), {
        ...channel,
        title: `${channel.title} — ${scope.name}`,
        link: scope.link,
        selfUrl: publicSeoUrl(channel.siteUrl, scope.selfPath),
    });
    sendFeed(res, 'application/rss+xml; charset=utf-8', xml);
}

/** A slug arriving in a URL: bounded before it becomes a query. Anything longer is not a slug. */
function usableSlug(value: any): string | null {
    const slug = String(value ?? '');
    return slug.length > 0 && slug.length <= 200 ? slug : null;
}

function feedNotFound(res: Response) {
    res.status(404).set('Content-Type', 'text/plain').send('Feed not found');
}

/** The published posts in one taxonomy term, newest first — the feed's window, not the archive's. */
async function postsInTerm(termTaxonomyId: number, limit: number) {
    const { dbAsync } = require('../config/database');
    const rows = await dbAsync.all(
        'SELECT p.* FROM posts p ' +
        'JOIN term_relationships tr ON p.id = tr.object_id ' +
        "WHERE tr.term_taxonomy_id = ? AND p.post_status = 'publish' AND p.post_type = 'post' " +
        'ORDER BY p.post_date DESC LIMIT ?',
        [termTaxonomyId, limit],
    );
    return rows.map((row: any) => new Post(row));
}

/** Resolve `slug` inside one taxonomy, or null. Returns the row the relationship table joins on. */
async function findTerm(slug: string, taxonomy: string) {
    const { dbAsync } = require('../config/database');
    return await dbAsync.get(
        'SELECT t.name, t.slug, tt.term_taxonomy_id FROM terms t ' +
        'JOIN term_taxonomy tt ON t.term_id = tt.term_id ' +
        'WHERE t.slug = ? AND tt.taxonomy = ? LIMIT 1',
        [slug, taxonomy],
    );
}

/**
 * A CHANNEL IDENTIFIES ITSELF BY THE ROW IT RESOLVED, NEVER BY THE SEGMENT IT WAS ASKED FOR.
 *
 * The two URLs below were built from the RAW request segment. That is the same string as `term.slug`
 * only while the database compares slugs case-sensitively: MySQL's default collation does not, so
 * `/category/NEWS/feed.xml` resolves the `news` row and then prints `<link>{siteUrl}/category/NEWS` and
 * a `rel=self` of `/category/NEWS/feed.xml` — a second spelling of a channel the frontend archive
 * deliberately canonicalises the other way (it builds its basePath from `term.slug` precisely so the
 * two spellings are ONE address). A feed that self-identifies at a second URL is how a reader ends up
 * subscribed twice to the same channel, with every item duplicated in their reader.
 *
 * So the resolved values are the ones that reach the markup, and the request segment is used for
 * nothing but the lookup.
 */
async function sendTermFeed(req: Request, res: Response, taxonomy: string, prefix: string) {
    const slug = usableSlug(req.params.slug);
    if (!slug) return feedNotFound(res);

    const term = await findTerm(slug, taxonomy);
    if (!term) return feedNotFound(res);

    const canonical = String(term.slug || slug);
    const channel = await feedChannel();
    const posts = await postsInTerm(term.term_taxonomy_id, channel.limit);

    await sendScopedRss(req, res, {
        posts,
        name: String(term.name || canonical),
        link: `${channel.siteUrl}/${prefix}/${canonical}`,
        selfPath: `/${prefix}/${canonical}/feed.xml`,
    });
}

/**
 * @swagger
 * /seo/category/{slug}/feed.xml:
 *   get:
 *     summary: RSS 2.0 feed of the published posts in one category
 *     tags: [SEO]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: slug
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: RSS feed
 *       404:
 *         description: No such category
 */
router.get('/category/:slug/feed.xml', async (req: Request, res: Response) => {
    try {
        await sendTermFeed(req, res, 'category', 'category');
    } catch (error) {
        log.error({ err: error }, 'Category feed error');
        res.status(500).send('Error generating feed');
    }
});

/**
 * @swagger
 * /seo/tag/{slug}/feed.xml:
 *   get:
 *     summary: RSS 2.0 feed of the published posts with one tag
 *     tags: [SEO]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: slug
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: RSS feed
 *       404:
 *         description: No such tag
 */
router.get('/tag/:slug/feed.xml', async (req: Request, res: Response) => {
    try {
        await sendTermFeed(req, res, 'post_tag', 'tag');
    } catch (error) {
        log.error({ err: error }, 'Tag feed error');
        res.status(500).send('Error generating feed');
    }
});

/**
 * @swagger
 * /seo/author/{slug}/feed.xml:
 *   get:
 *     summary: RSS 2.0 feed of one author's published posts
 *     tags: [SEO]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: slug
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: RSS feed
 *       404:
 *         description: No such author, or an account that has not published a post
 */
router.get('/author/:slug/feed.xml', async (req: Request, res: Response) => {
    try {
        const slug = usableSlug(req.params.slug);
        if (!slug) return feedNotFound(res);

        // An author is addressed by user_nicename (the public author slug) or by the numeric user id,
        // because that is what the public author ARCHIVE is keyed by when an account has no slug. An
        // all-digits segment is therefore read as an id. The LOGIN is never accepted — not even for an
        // account without a slug: a feed that answered `/author/<login>/feed.xml` with 200 or 404 would
        // tell anyone whether that login exists. A slug an author was moved off by migration 0017 (it was
        // derived from the login) resolves only when the administrator opted in (core/author-aliases —
        // Post._authorCondition's same rule); otherwise it is answered exactly like an unknown slug.
        // Only the id and the display name are read — an author feed must not become an e-mail
        // enumeration.
        const { dbAsync } = require('../config/database');
        // A digit-only segment is a ROUTE ID and goes through the same bounded parser as every other
        // public id (1-10 digits, <= MAX_ROUTE_ID): `Number('99999999999999999999')` is a perfectly
        // valid JS number that Postgres refuses as an integer with a 500, the class this file's
        // header says it closed. Out of range is simply "no such author".
        const digitsOnly = /^\d+$/.test(slug);
        const routeId = digitsOnly ? routeIdOrNull(slug) : null;
        if (digitsOnly && routeId === null) return feedNotFound(res);
        const legacyAliases = routeId === null && await require('../core/author-aliases').legacyAuthorSlugsEnabled();
        const user = routeId !== null
            ? await dbAsync.get('SELECT id, user_nicename FROM users WHERE id = ? LIMIT 1', [routeId])
            : !legacyAliases
            ? await dbAsync.get("SELECT id, user_nicename FROM users WHERE user_nicename = ? AND user_nicename <> '' LIMIT 1", [slug])
            : await dbAsync.get(
                "SELECT id, user_nicename FROM users WHERE user_nicename = ? AND user_nicename <> '' " +
                "UNION SELECT u.id, u.user_nicename FROM users u JOIN user_meta m ON m.user_id = u.id " +
                "AND m.meta_key = 'previous_nicename' AND m.meta_value = ? LIMIT 1",
                [slug, slug],
            );
        if (!user) return feedNotFound(res);

        const channel = await feedChannel();
        const posts = await Post.findAll({ type: 'post', status: 'publish', author: user.id, limit: channel.limit });
        // AN ACCOUNT IS AN AUTHOR ONLY ONCE IT HAS PUBLISHED. Without this every user id answered 200
        // with an empty channel — subscribers, administrators and pending sign-ups alike — so the feed
        // enumerated accounts (and printed their names) one id at a time. The frontend archive draws the
        // same line: no published post, no author page.
        if (posts.length === 0) return feedNotFound(res);

        // SAME RULE AS sendTermFeed: two spellings resolve one author (nicename and numeric id), and the
        // channel has to name ONE of them or a reader that arrives by the id subscribes to a second copy
        // of the same feed. `user_nicename` is the public author slug and wins when it is populated.
        // When it is EMPTY the fallback is the numeric id — the SAME rule, and the SAME display name, as
        // `Post.getAuthorsForIds`, so the archive the frontend canonicalises on `author.slug` and this
        // channel name the same URL and the same person. The login is never an output.
        const author = (await Post.getAuthorsForIds([user.id]))[user.id];
        const canonical = String(user.user_nicename || user.id);

        await sendScopedRss(req, res, {
            posts,
            name: author ? author.displayName : canonical,
            link: `${channel.siteUrl}/author/${canonical}`,
            selfPath: `/author/${canonical}/feed.xml`,
        });
    } catch (error) {
        log.error({ err: error }, 'Author feed error');
        res.status(500).send('Error generating feed');
    }
});

/**
 * @swagger
 * /seo/comments/feed.xml:
 *   get:
 *     summary: RSS 2.0 feed of the latest approved comments
 *     tags: [SEO]
 *     security: []
 *     responses:
 *       200:
 *         description: RSS feed
 *         content:
 *           application/rss+xml:
 *             schema:
 *               type: string
 */
router.get('/comments/feed.xml', async (req: Request, res: Response) => {
    try {
        const channel = await feedChannel();

        // APPROVED comments on PUBLISHED, unprotected content only, and only the columns a reader may
        // see: the public comments API withholds the commenter's e-mail and IP from everyone but a
        // moderator, and an unauthenticated feed is the last place they may reappear — so they are
        // not selected at all. Pingbacks/trackbacks are excluded (WordJS sends none and imports none).
        const { dbAsync } = require('../config/database');
        const rows = await dbAsync.all(
            'SELECT c.comment_id, c.comment_author, c.comment_date, c.comment_content, ' +
            'p.post_name, p.post_title FROM comments c ' +
            'JOIN posts p ON p.id = c.comment_post_id ' +
            "WHERE c.comment_approved = '1' AND p.post_status = 'publish' " +
            "AND p.post_type IN ('post', 'page') AND p.post_password = '' " +
            // A members-only entry's discussion is part of what the membership unlocks.
            `AND NOT ${gatedPostSql('p.id')} ` +
            "AND c.comment_type IN ('comment', '') " +
            'ORDER BY c.comment_date DESC LIMIT ?',
            [channel.limit],
        );

        const xml = generateCommentsRssFeed(rows, {
            ...channel,
            title: `${channel.title} — Comments`,
            selfUrl: publicSeoUrl(channel.siteUrl, 'comments/feed.xml'),
        });

        sendFeed(res, 'application/rss+xml; charset=utf-8', xml);
    } catch (error) {
        log.error({ err: error }, 'Comments feed error');
        res.status(500).send('Error generating feed');
    }
});

/**
 * @swagger
 * /seo/meta/{postId}:
 *   get:
 *     summary: Get SEO metadata for a post (Admin Preview)
 *     description: Requires edit_posts and the right to READ the entry exactly as GET /posts/{id} decides it - its type's read policy, and for an attachment the entry it is attached to. The description falls back to the excerpt only for a caller who may read a password-protected entry's content.
 *     tags: [SEO]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: postId
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: SEO metadata
 *       404:
 *         description: No such post, an internal post type, or one this caller may not read - the same body for every case
 */
router.get('/meta/:postId', authenticate, can('edit_posts'), async (req: Request, res: Response) => {
    try {
        // `:postId` is typed `string | string[]`; parseInt ToString()s it either way - same value.
        const postId = parseInt(String(req.params.postId), 10);
        if (!postId) {
            return res.status(404).json({ error: 'Post not found' });
        }

        const post = await Post.findById(postId);

        // SECURITY: this is an admin-preview contract (security: bearerAuth in the swagger). It was
        // registered with NO middleware, leaking unpublished title/excerpt/keywords to anyone; auth +
        // edit_posts above fixed that, and the rest of the gate is THE READ RULE GET /posts/:id applies
        // (core/attachment-visibility canReadRecordThroughRest), so this route cannot hand back a field
        // the content API withholds. It used to keep its own copy — "unpublished needs the author or
        // edit_others_posts" — which knew nothing of the TYPE or of the entry an attachment hangs off:
        // an editor read the title and slug of a hidden attachment (GET /media/:id → 404) and the
        // unpublished entries of a type with its own capability family, and a contributor the title and
        // excerpt of every PUBLISHED entry of a `public: false` type — or of a type the registry does not
        // know, which the read rule treats as not public (core/post-capabilities readPolicyForType).
        // Every refusal is the 404 of a missing post, so walking ids confirms nothing.
        if (!post || !(await canReadRecordThroughRest(req.user, post))) {
            return res.status(404).json({ error: 'Post not found' });
        }

        // The excerpt is part of what a post password protects: a caller who may read the entry but does
        // not manage it gets no excerpt-derived description (canReadPostContent), as on the content API.
        const excerptReadable = canReadPostContent(req.user, post);
        res.json({
            title: post.seo_title || post.postTitle || post.title,
            description: post.seo_description || (excerptReadable ? (post.postExcerpt || post.excerpt) : '') || '',
            keywords: post.seo_keywords || '',
            og_image: post.og_image || post.featured_image || '',
            noindex: post.noindex || false,
            canonical: `/${post.postName || post.slug}` // live canonical is /<slug> for posts AND pages
        });
    } catch (error) {
        log.error({ err: error }, 'SEO meta error');
        res.status(500).json({ error: 'Error fetching SEO data' });
    }
});

// ── Broken links (core/link-check) ──────────────────────────────────────────────────────────────────

const LINK_FILTERS = ['broken', 'unverified', 'ignored'];
const LINKS_PER_PAGE = 20;
const LINKS_MAX_PER_PAGE = 50;

/** /seo is a publicly cached prefix (index.ts PUBLIC_CACHEABLE_RE): these answers, refusals included, never are. */
function noStore(_req: Request, res: Response, next: NextFunction) {
    res.setHeader('Cache-Control', 'no-store');
    next();
}

function invalidParam(res: Response, message: string, param: string) {
    return res.status(400).json({ code: 'rest_invalid_param', message, data: { status: 400, params: [param] } });
}

const pageNumber = (raw: unknown, fallback: number, max: number): number => {
    const n = /^\d{1,6}$/.test(String(raw ?? '')) ? Number(raw) : fallback;
    return Math.min(Math.max(n, 1), max);
};

/**
 * @swagger
 * components:
 *   schemas:
 *     LinkCheckOverview:
 *       type: object
 *       properties:
 *         settings:
 *           type: object
 *           properties:
 *             external:
 *               type: boolean
 *               description: Whether a check may send requests to other sites.
 *             weekly:
 *               type: boolean
 *             nextRun:
 *               type: integer
 *               nullable: true
 *               description: Epoch milliseconds of the next weekly check.
 *         scan:
 *           type: object
 *           nullable: true
 *           description: The check that is waiting or running, with how many entries it has read (done) of how many (total).
 *         report:
 *           type: object
 *           nullable: true
 *           description: The last finished check - when, its counts, and whether a limit left something out (limited).
 *         totals:
 *           type: object
 *           description: How many addresses each filter holds.
 *         items:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               address:
 *                 type: string
 *                 description: The full address, or the path when it is on this site.
 *               kind:
 *                 type: string
 *                 nullable: true
 *                 enum: [link, image, media]
 *               state:
 *                 type: string
 *                 nullable: true
 *                 enum: [broken, unverified]
 *               reason:
 *                 type: string
 *                 nullable: true
 *               status:
 *                 type: integer
 *                 nullable: true
 *               entryCount:
 *                 type: integer
 *               entries:
 *                 type: array
 *                 description: The first published entries that hold the address.
 *                 items:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: integer
 *                     title:
 *                       type: string
 *                     type:
 *                       type: string
 *               ignored:
 *                 type: boolean
 *
 * /seo/links:
 *   get:
 *     summary: The last check of links and images, and its settings
 *     description: Administrators only. Lists addresses found in published, public entries. Never cached.
 *     tags: [SEO]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: filter
 *         schema:
 *           type: string
 *           enum: [broken, unverified, ignored]
 *           default: broken
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: per_page
 *         schema:
 *           type: integer
 *           default: 20
 *           maximum: 50
 *     responses:
 *       200:
 *         description: The settings, the check in progress, the last report and one page of its addresses
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/LinkCheckOverview'
 *       400:
 *         description: Unknown filter (rest_invalid_param)
 *       401:
 *         description: Not signed in
 *       403:
 *         description: Not an administrator
 */
router.get('/links', noStore, authenticate, isAdmin, asyncHandler(async (req: Request, res: Response) => {
    requireScalarQuery(req.query, ['filter', 'page', 'per_page']);
    const filter = String(req.query.filter || 'broken');
    if (!LINK_FILTERS.includes(filter)) return invalidParam(res, `filter must be one of ${LINK_FILTERS.join(', ')}.`, 'filter');
    res.json(await linkCheck.overview(filter, pageNumber(req.query.page, 1, 100000), pageNumber(req.query.per_page, LINKS_PER_PAGE, LINKS_MAX_PER_PAGE)));
}));

/**
 * @swagger
 * /seo/links/scan:
 *   post:
 *     summary: Ask for a check of links and images
 *     description: Administrators only. Stores the request; the scheduler starts it within a minute. With a check already waiting or running, nothing new is started.
 *     tags: [SEO]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       202:
 *         description: The check is waiting or running
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 started:
 *                   type: boolean
 *                   description: False when a check was already waiting or running.
 *       401:
 *         description: Not signed in
 *       403:
 *         description: Not an administrator
 */
router.post('/links/scan', noStore, authenticate, isAdmin, asyncHandler(async (req: Request, res: Response) => {
    const result = await linkCheck.requestScan();
    if (result.started) await recordAudit(req.user!.id, 'links.scan', 'links', '');
    res.status(202).json(result);
}));

/**
 * @swagger
 * /seo/links/ignore:
 *   post:
 *     summary: Hide an address from the report, or show it again
 *     description: Administrators only. The address keeps being checked. At most 500 addresses can be ignored.
 *     tags: [SEO]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [address, ignored]
 *             properties:
 *               address:
 *                 type: string
 *                 description: Exactly as the report gives it.
 *               ignored:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Saved
 *       400:
 *         description: Missing or malformed field (rest_invalid_param)
 *       401:
 *         description: Not signed in
 *       403:
 *         description: Not an administrator
 *       404:
 *         description: The report has no such address (rest_link_not_found)
 *       409:
 *         description: The list of ignored addresses is full (rest_links_ignored_full)
 */
router.post('/links/ignore', noStore, authenticate, isAdmin, asyncHandler(async (req: Request, res: Response) => {
    const { address, ignored } = req.body || {};
    if (typeof address !== 'string' || !address || address.length > 8192) return invalidParam(res, 'address must be an address of the report.', 'address');
    if (typeof ignored !== 'boolean') return invalidParam(res, 'ignored must be true or false.', 'ignored');
    const outcome = await linkCheck.setIgnored(address, ignored);
    if (outcome === 'unknown') return res.status(404).json({ code: 'rest_link_not_found', message: 'The last check has no such address.', data: { status: 404 } });
    if (outcome === 'full') return res.status(409).json({ code: 'rest_links_ignored_full', message: `At most ${linkCheck.MAX_IGNORED} addresses can be ignored.`, data: { status: 409 } });
    res.json({ address, ignored });
}));

/**
 * @swagger
 * /seo/links/schedule:
 *   put:
 *     summary: Turn the weekly check, or the requests to other sites, on or off
 *     description: Administrators only. A field left out keeps its value. Turning external off also stops the requests of a check that is running.
 *     tags: [SEO]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               weekly:
 *                 type: boolean
 *               external:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: The saved settings
 *       400:
 *         description: No field, or one that is not a boolean (rest_invalid_param)
 *       401:
 *         description: Not signed in
 *       403:
 *         description: Not an administrator
 */
router.put('/links/schedule', noStore, authenticate, isAdmin, asyncHandler(async (req: Request, res: Response) => {
    const body = req.body || {};
    const change: Record<string, boolean> = {};
    for (const field of ['weekly', 'external']) {
        if (body[field] === undefined) continue;
        if (typeof body[field] !== 'boolean') return invalidParam(res, `${field} must be true or false.`, field);
        change[field] = body[field];
    }
    if (!Object.keys(change).length) return invalidParam(res, 'Send weekly, external or both.', 'weekly');
    const saved = await linkCheck.saveSettings(change);
    await recordAudit(req.user!.id, 'links.schedule', 'links', '', saved);
    res.json(saved);
}));

module.exports = router;
