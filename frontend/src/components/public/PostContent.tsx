/**
 * Unified renderer for a single post / page / category-post — SERVER COMPONENT (perf F3).
 *
 * The Puck body renders through ContentRenderer (server twin of the editor canvas: same shared
 * block components, same SharedBlockShell wrapper), so the page ships as HTML with no body
 * hydration. The interactive pieces are their own small islands: comments and whatever
 * interactive/plugin blocks the content itself contains (each code-split per page). Before F3 this file was a client component that
 * imported <Render> + the ENTIRE editor config — ~378KB of hydrated JS on every public page.
 */
import type React from "react";
import Link from "next/link";
import PageId from "./PageId";
import ContentRenderer from "@/components/content/ContentRenderer";
import { publicUiStrings, membersGateStrings, notFoundStrings, postTermsStrings, protectedEntryStrings, commentStrings } from "@/lib/public/uiStrings";
import PostTerms from "@/components/public/PostTerms";
import { featuredImageSrc } from "@/lib/mediaUsage";
import { buildSrcSet, type MediaSizes } from "@/lib/imageSrcset";
import { mediaBaseFromSettings } from "@/lib/mediaDelivery";
import MembersOnlyGate from "./MembersOnlyGate";
import ProtectedEntryUnlock from "./ProtectedEntryUnlock";
import { siteDateLanguage, siteTimeZone, siteDateFormats } from "@/lib/public/siteDate";
import LocalizedDate from "@/components/content/LocalizedDate";
import CommentsSection from "@/components/CommentsSection";
import { optionEnabled } from "@/lib/optionFlags";
import { entryLanguageAttributes, resolveDocumentLanguage } from "@/lib/documentLanguage";
import { sanitizeHTML } from "@/lib/sanitize";
import type { Post } from "@/lib/api";

interface PostContentProps {
    post: Post;
    settings?: Record<string, string> | null;
    /** Decoded category label to show above the title (category-post route). */
    category?: string;
    /** Render the comments section under the post (single-post route). */
    showComments?: boolean;
}

export default function PostContent({ post, settings, category, showComments }: PostContentProps) {
    const versoData = post.meta?._puck_data || null;
    // WHICH TYPES GET THE POST FRAME (title + date + byline), by an explicit allowlist rather than
    // "anything that is not a page".
    //
    // The negative form was accidental in its reach: every CUSTOM post type a plugin registers fell
    // into it and had a title, a date and an author prepended to content whose presentation the
    // plugin owns — silently duplicating a heading its own blocks may already render. We do not own
    // a plugin's content type, so we do not decide it needs our furniture.
    //
    // The rule is not invented here: `commentsAllowed` below already gates on `type === 'post'`.
    // This file was deciding one piece of post furniture by an allowlist and another by a denylist,
    // for the same question. Now they agree, and `singlePost` in the token manifest means what its
    // name says.
    //
    // Consequence worth naming: a CPT whose own content carries no heading renders without a title.
    // That is the plugin's call to make, and it is what the Puck path already did before the frame
    // was lifted out of the classic branch.
    const isFramedPost = post.type === 'post';

    // A TRANSLATION SAYS WHICH LANGUAGE IT IS IN. `<html lang>` is the site's for every page, so an entry in
    // another language carries its own `lang`/`dir` here. Only the entry: the comments and the back link
    // below are the site's texts, and so is the meta row inside the frame, which goes back to the site's.
    // Empty (no attribute at all) for an entry with no language or in the site's own.
    const entryLang = entryLanguageAttributes(post.language, settings);
    const siteLang = entryLang.lang ? resolveDocumentLanguage(settings) : {};
    // Around the members-only gate, not inside it: the gate replaces its children with the full body.
    const inEntryLanguage = (body: React.ReactNode) => (entryLang.lang ? <div {...entryLang}>{body}</div> : body);

    // PASSWORD-PROTECTED ENTRIES (WordPress "password protected" visibility, carried over by the WXR
    // importer). The API withholds the body, excerpt and `_puck_data` of such an entry from anyone
    // who cannot edit it and flags it `protected: true`; render WordPress's notice in place of the
    // empty body instead of a blank page, with the password form: the reader's password unlocks the
    // body in the browser (ProtectedEntryUnlock), so the cached page never holds it.
    const isLocked = post.protected === true && !post.content && !versoData;
    const protectedNotice = (
        <ProtectedEntryUnlock
            postId={post.id}
            strings={protectedEntryStrings(settings)}
            htmlClassName={isFramedPost
                ? "wjs-post-body wjs-content prose prose-lg mx-auto p-[var(--wjs-card-pad,2rem)]"
                : "wjs-content prose prose-lg max-w-none mx-auto"}
            ixPresets={settings?.wjs_ix_presets}
            motion={settings?.wjs_motion}
            ui={publicUiStrings(settings)}
        />
    );

    const commentsOpen =
        !isLocked &&
        !!showComments &&
        post.type === 'post' &&
        optionEnabled(settings?.comments_enabled, true) &&
        post.commentStatus === 'open';

    // MEMBERS-ONLY ENTRIES (backend core/content-access). This render is anonymous and cached, so a
    // gated entry arrives as its TEASER (`access.granted === false`); MembersOnlyGate swaps in the full
    // body in the browser of a member, and the comments with it — they are gated with the entry.
    const access = post.access;
    const membersLocked = !!(access && access.gated && !access.granted);
    const teaserEmpty = membersLocked && !String(post.content || '').trim()
        && !(Array.isArray((versoData as any)?.content) && (versoData as any).content.length > 0);
    const commentsAllowed = commentsOpen && !membersLocked;
    const commentsRequireLogin = optionEnabled(settings?.comment_registration, false);
    // The site's language, time zone, date formats and comment texts — the same for the open thread and
    // for the one a members-only entry reveals once access is confirmed.
    const commentProps = {
        lang: siteDateLanguage(settings),
        timeZone: siteTimeZone(settings),
        dateFormat: siteDateFormats(settings).format,
        timeFormat: siteDateFormats(settings).timeFormat,
        strings: commentStrings(settings),
    };
    const ixPresets = settings?.wjs_ix_presets;
    const motion = settings?.wjs_motion;
    const gated = (mode: 'verso' | 'html', htmlClassName: string | undefined, body: React.ReactNode) => (
        membersLocked ? (
            <MembersOnlyGate
                postId={post.id}
                mode={mode}
                htmlClassName={htmlClassName}
                ixPresets={ixPresets}
                motion={motion}
                ui={publicUiStrings(settings)}
                strings={membersGateStrings(settings)}
                showNotice={teaserEmpty}
                commentsWhenGranted={commentsOpen}
                commentsRequireLogin={commentsRequireLogin}
                commentProps={commentProps}
            >
                {body}
            </MembersOnlyGate>
        ) : body
    );
    const pageHtmlClass = "wjs-content prose prose-lg max-w-none mx-auto overflow-x-auto [&_table]:block [&_table]:overflow-x-auto [&_pre]:overflow-x-auto";
    const postHtmlClass = "wjs-post-body wjs-content prose prose-lg mx-auto p-[min(var(--wjs-card-pad,2rem),1rem)] sm:p-[var(--wjs-card-pad,2rem)] rounded-[var(--wjs-card-radius,1rem)] shadow-[var(--wjs-card-shadow,0_1px_3px_0_rgba(0,0,0,0.1),0_1px_2px_-1px_rgba(0,0,0,0.1))] bg-[var(--wjs-bg-surface,#ffffff)] border border-[var(--wjs-border-subtle,#e5e7eb)] overflow-x-auto [&_table]:block [&_table]:overflow-x-auto [&_pre]:overflow-x-auto";

    const featuredSrc = featuredImageSrc(post, mediaBaseFromSettings(settings));
    // The sizes the upload wrote, offered to the browser instead of always the original (QA S1-R2-09).
    const featuredSet = featuredSrc
        ? buildSrcSet(featuredSrc, (post as { featuredMedia?: { mediaDetails?: MediaSizes } }).featuredMedia?.mediaDetails)
        : {};

    return (
        <div className="w-full">
            {/* Page identity for client-side blocks (the Form block stamps its submissions with it).
                A client effect, NOT an inline <script>: a script executes only while the browser
                parses the server document, so after a soft navigation the global kept the PREVIOUS
                page's id and a form submission was stamped against the wrong page. See PageId.tsx. */}
            <PageId id={post.id} />
            {!isFramedPost ? (
                isLocked ? (
                    <div className="w-full" {...entryLang}>
                        <h1 className="text-4xl font-bold mt-8 mb-4 text-center">{post.title}</h1>
                        {protectedNotice}
                    </div>
                ) : versoData ? inEntryLanguage(gated('verso', undefined, (
                    <div className="wjs-post-body puck-content">
                        <ContentRenderer data={versoData} ixPresets={settings?.wjs_ix_presets} motion={settings?.wjs_motion} ui={publicUiStrings(settings)} />
                    </div>
                ))) : (
                    // Page fallback (no card). `wjs-post-body` rides here too: the FRAME is post-only,
                    // but the body hook must match wherever a body renders, or `singlePost.body` would
                    // stop applying depending on whether the content happens to be Puck data or HTML —
                    // a selector that matches sometimes is the defect this file exists to catch.
                    <div className="wjs-post-body w-full px-4 py-8" {...entryLang}>
                        <h1 className="text-4xl font-bold mb-8 text-center">{post.title}</h1>
                        {gated('html', pageHtmlClass, (
                            <div
                                className={pageHtmlClass}
                                suppressHydrationWarning
                                dangerouslySetInnerHTML={{ __html: sanitizeHTML(post.content) }}
                            />
                        ))}
                    </div>
                )
            ) : (
                // THE POST FRAME — emitted on BOTH body paths, deliberately.
                //
                // `wjs-post*` hooks are the theme contract: STABLE names alongside the Tailwind
                // utilities. They carry no styling themselves; the manifest promises them and the
                // contract tests prove this markup emits them.
                //
                // The frame used to live INSIDE the classic branch, so the moment an author opened the
                // post in the visual editor (`_puck_data` appears) the whole frame vanished from the
                // public page and every rule a theme had compiled for `.wjs-post`, `-header`, `-title`
                // and `.wjs-post-meta*` silently stopped matching. A manifest selector that sometimes
                // matches nothing is the same defect as one that never matches, so the frame is now
                // outside the branch and only the BODY differs.
                //
                // It also restores what the editor already promises: postConfig's root render draws the
                // title above the blocks in the canvas, and the public page drew nothing — a Puck-edited
                // post shipped with no <h1>, no date and no byline. Only the body is author-composed.
                <article className={`wjs-post ${versoData ? 'w-full' : 'max-w-3xl mx-auto py-8'}`} {...entryLang}>
                    {/* Puck bodies are full-bleed (heroes, full-width sections), so the frame must not
                        constrain them — the header carries its own measure instead of the article's. */}
                    <div className={`wjs-post-header mb-8 text-center${versoData ? ' max-w-3xl mx-auto px-4 pt-8' : ''}`}>
                        <div className="wjs-post-meta flex flex-wrap items-center justify-center gap-3 text-sm text-[var(--wjs-color-text-muted,#6b7280)] mb-4" {...siteLang}>
                            {category && (
                                <>
                                    <span className="wjs-post-meta-category font-semibold text-[var(--wjs-color-primary,#2563eb)] uppercase tracking-wide">
                                        {decodeURIComponent(category).replace(/-/g, ' ')}
                                    </span>
                                    <span>•</span>
                                </>
                            )}
                            <span className="wjs-post-meta-date"><LocalizedDate date={post.date} gmt={post.dateGmt} timeZone={siteTimeZone(settings)} lang={siteDateLanguage(settings)} format={siteDateFormats(settings).format} /></span>
                            <span>•</span>
                            <span className="wjs-post-meta-author">{post.author?.displayName || "Admin"}</span>
                        </div>
                        {/* Title size intentionally NOT tokenized: every h-scale token (--wjs-h1…) is
                            pre-declared in ui.css :root (2.5rem), so a var() here would override the
                            Tailwind-parity fallback and change today's text-4xl/md:text-5xl render. */}
                        <h1 className="wjs-post-title text-4xl md:text-5xl font-bold text-[var(--wjs-color-heading,#111827)] leading-tight mb-6 text-center">
                            {post.title}
                        </h1>
                        {/* The featured image the author chose: it reached og:image but never the page itself. */}
                        {featuredSrc && !isLocked && (
                            <figure className="wjs-post-featured mb-2">
                                {/* eslint-disable-next-line @next/next/no-img-element -- media library file, served as is (or from the media bucket) */}
                                <img src={featuredSrc} srcSet={featuredSet.srcSet} sizes={featuredSet.srcSet ? featuredSet.sizes : undefined} alt="" decoding="async" className="w-full h-auto rounded-[var(--wjs-card-radius,1rem)]" />
                            </figure>
                        )}
                    </div>
                    {/* `wjs-post-body` names the body REGION on both paths — the manifest's
                        singlePost.body. It cannot be `.wjs-post .wjs-content`: `.wjs-content` is
                        framework-STYLED in ui.css (heading margins, image radii, table and field
                        rules), so putting it on Puck output would restyle every block. The Puck body
                        keeps `.puck-content`, which is what ui.css already treats as its twin. */}
                    {isLocked ? protectedNotice : versoData ? gated('verso', undefined, (
                        <div className="wjs-post-body puck-content">
                            <ContentRenderer data={versoData} ixPresets={settings?.wjs_ix_presets} motion={settings?.wjs_motion} ui={publicUiStrings(settings)} />
                        </div>
                    )) : (
                        <>
                            {/* Card hooks use UNDECLARED contract tokens (card-*): ui.css :root pre-declares
                                --wjs-radius-lg at 0.75rem, which would beat a 1rem parity fallback. */}
                            {gated('html', postHtmlClass, (
                                <div
                                    className={postHtmlClass}
                                    suppressHydrationWarning
                                    dangerouslySetInnerHTML={{ __html: sanitizeHTML(post.content) }}
                                />
                            ))}
                        </>
                    )}
                    {!isLocked && <PostTerms categories={post.categories} tags={post.tags} strings={postTermsStrings(settings)} />}
                </article>
            )}

            {commentsAllowed && <CommentsSection postId={post.id} requireLogin={commentsRequireLogin} {...commentProps} />}

            <div className="max-w-4xl mx-auto mt-12 pt-8 border-t border-[var(--wjs-border-subtle,#e5e7eb)] flex justify-between items-center px-4">
                <Link href="/" className="text-[var(--wjs-color-text-muted,#6b7280)] hover:text-[var(--wjs-color-primary,#2563eb)] font-medium flex items-center gap-2">
                    <i className="fa-solid fa-arrow-left" aria-hidden="true"></i> {notFoundStrings(settings).back}
                </Link>
            </div>
        </div>
    );
}
