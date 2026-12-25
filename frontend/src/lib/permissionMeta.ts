/**
 * Platform-authored metadata for plugin permission tokens.
 *
 * A permission token is either "scope:access" (e.g. "database:write") or the scope-only
 * "network". This map mirrors the canonical KNOWN_PERMISSIONS list in
 * backend/src/core/plugins.ts. The `description` here is PLATFORM-authored plain language —
 * it explains what the capability grants the plugin, NOT the plugin's own self-declared reason
 * (which comes from its manifest and is shown separately). Risk drives the badge colour on the
 * grant screens so an admin can weigh a request at a glance.
 */

export type PermissionRisk = 'low' | 'med' | 'high';

export interface PermissionMeta {
    /** Neutral, human-readable name (never the plugin's own copy). */
    label: string;
    /** Platform-authored explanation of what granting this lets the plugin do. */
    description?: string;
    risk: PermissionRisk;
    /** Font Awesome class (e.g. "fa-database"). */
    icon?: string;
    /**
     * Granting this is as good as making the plugin an administrator (it can take over accounts). Every
     * grant screen shows an explicit "administrator-level" badge next to the risk.
     */
    adminEquivalent?: boolean;
}

/**
 * Every KNOWN_PERMISSIONS token. Risk guidance: any write / network / filesystem write /
 * email:provider / database:write is HIGH; reads, route registration and menu registration are
 * LOW–MED. email:admin and settings:write also touch sensitive config → high.
 */
export const PERMISSION_META: Record<string, PermissionMeta> = {
    'database:read': {
        label: 'Read its own data',
        description: 'Read the database tables this plugin created. With this permission it cannot read your content, users or settings, and it cannot change data.',
        risk: 'low',
        icon: 'fa-database',
    },
    'database:write': {
        label: 'Write its own data',
        description: 'Create its own database tables, and add, change or delete rows in them. It cannot touch the tables of your site or of other plugins.',
        risk: 'high',
        icon: 'fa-database',
    },
    'filesystem:read': {
        label: 'Read files',
        description: 'Read files inside its sandboxed plugin directory.',
        risk: 'med',
        icon: 'fa-folder-open',
    },
    'filesystem:write': {
        label: 'Write files',
        description: 'Create or overwrite files inside its sandboxed plugin directory.',
        risk: 'high',
        icon: 'fa-folder-open',
    },
    'settings:read': {
        label: 'Read settings',
        description: 'Read site options and configuration values.',
        risk: 'low',
        icon: 'fa-sliders-h',
    },
    'settings:write': {
        label: 'Change settings',
        description: 'Modify site options and configuration. Can alter how your site behaves.',
        risk: 'high',
        icon: 'fa-sliders-h',
    },
    'users:read': {
        label: 'Read users',
        description: 'See a limited projection of user accounts (no passwords or secrets).',
        risk: 'med',
        icon: 'fa-users',
    },
    'posts:read': {
        label: 'Read all posts',
        description: 'Receive every post and page as it is created, updated or deleted — including drafts, private and scheduled content (never post passwords).',
        risk: 'med',
        icon: 'fa-file-alt',
    },
    'comments:read': {
        label: 'Read comments',
        description: 'Receive every comment as it is submitted or deleted, including unapproved ones, and veto comments before they are saved (anti-spam). The commenter\'s email, IP address and browser are withheld.',
        risk: 'med',
        icon: 'fa-comments',
    },
    'comments:pii': {
        label: 'See commenters\' personal data',
        description: 'Also receive each commenter\'s email address, IP address and browser user agent with comment events. Needed by anti-spam services; this is personal data of your visitors.',
        risk: 'high',
        icon: 'fa-user-secret',
    },
    'email:admin': {
        label: 'Send email',
        description: 'Send email from your site through its email provider, to any address and with any content. It cannot change the email settings or read mail.',
        risk: 'high',
        icon: 'fa-envelope',
    },
    'email:provider': {
        label: 'Send email as provider (administrator-level)',
        description: 'Act as the site\'s outbound email provider: it sends, and can read, every message the site sends through it. If you also let it carry password-reset and verification email (Settings → Account email), it receives those links and can take over any account, administrators included — treat this grant like making the plugin an administrator.',
        risk: 'high',
        icon: 'fa-paper-plane',
        adminEquivalent: true,
    },
    'smtp:inbound': {
        label: 'Receive internet email (port 25)',
        description: 'WordJS opens the public SMTP port 25 for this plugin and hands it every email that arrives from the internet. Only ONE plugin can hold this permission at a time: revoke it from the current holder first.',
        risk: 'high',
        icon: 'fa-inbox',
    },
    'ai:use': {
        label: "Use the site's AI provider",
        description: 'Ask the AI provider an administrator configured for generated text. The plugin never sees the key; every request is billed to the site and rate-limited.',
        risk: 'med',
        icon: 'fa-wand-magic-sparkles',
    },
    'content_access:provider': {
        label: 'Decide who reads members-only content',
        description: 'Answer which access levels each account holds and which levels the post editor offers. What it answers opens members-only entries site-wide: grant it only to the memberships plugin you trust.',
        risk: 'high',
        icon: 'fa-id-card',
    },
    'notifications:send': {
        label: 'Send notifications',
        description: 'Emit in-app notifications to admins.',
        risk: 'med',
        icon: 'fa-bell',
    },
    'notifications:read': {
        label: 'Read notifications',
        description: 'Receive a copy of every in-app notification sent to any user. Reset codes, tokens and verification links are redacted.',
        risk: 'med',
        icon: 'fa-bell',
    },
    'notifications:provider': {
        label: 'Notifications provider (administrator-level)',
        description: 'Act as the site\'s notification delivery backend. It receives the full, unredacted content of every notification it delivers — including the sign-in codes and links other plugins send — so treat this grant like making the plugin an administrator.',
        risk: 'high',
        icon: 'fa-bell',
        adminEquivalent: true,
    },
    'express:register_route': {
        label: 'Register API routes',
        description: 'Add its own HTTP endpoints under the API. Runs in the plugin sandbox.',
        risk: 'low',
        icon: 'fa-route',
    },
    'media:private_read': {
        label: 'Deliver private media files',
        description: 'Read the description of PRIVATE media-library files and send their contents as the response of the plugin\'s own routes. The plugin decides who receives a private file (for example, a buyer holding a paid download link), so grant it only to a plugin you trust to keep those files private.',
        risk: 'high',
        icon: 'fa-lock',
    },
    'admin_menu:register': {
        label: 'Add admin menu',
        description: 'Add its own item(s) to the admin sidebar.',
        risk: 'low',
        icon: 'fa-bars',
    },
    'assets:write': {
        label: 'Add scripts and styles to public pages',
        description: 'Load a JavaScript or CSS file from its own plugin directory onto your public pages. The script runs in every visitor\'s browser, with access to whatever they can see or type on the page. The host checks the file is inside the plugin\'s directory and emits the tag itself — the plugin cannot inject raw HTML — but the code it points at is the plugin\'s own.',
        risk: 'high',
        icon: 'fa-file-code',
    },
    // The one capability that is NOT sandboxed at all: the plugin's compiled UI (admin page, admin hooks,
    // Verso blocks) is imported into this admin app's own origin, so it runs with the session of whoever
    // is looking — an administrator's here. Isolation (separate-origin iframes) is planned; until then
    // this grant is the whole control, and the copy has to say so plainly.
    'browser:script': {
        label: 'Run code in your browser',
        description: 'Runs code in your browser with your administrator session. Its admin page, admin extensions and editor blocks are loaded into this admin app itself, so that code can do anything you can do here — create users, change roles, install plugins. It is not sandboxed and not scanned. Grant only if you trust this plugin as much as an administrator account.',
        risk: 'high',
        icon: 'fa-code',
    },
    'roles:declare': {
        label: 'Register its own user roles',
        description: 'Add the user roles listed below, so you can give someone access to this plugin\'s screens and nothing else. Such a role can only ever hold this plugin\'s own permissions, plus entering the admin panel and the user\'s own account page — the platform refuses anything else, so it can never reach your content, users, settings or another plugin. You choose who holds it, in Users; if some users already hold it, how many is shown next to the role.',
        risk: 'med',
        icon: 'fa-user-tag',
    },
    'network': {
        label: 'Outbound network',
        description: 'Make outbound network calls (fetch / raw sockets). This is an exfiltration risk — data can leave your server. Grant only if you trust this plugin.',
        risk: 'high',
        icon: 'fa-globe',
    },
};

/**
 * Look up platform metadata for a permission token, falling back to a neutral med-risk entry so
 * an unrecognised token still renders sensibly rather than crashing the grant screen.
 *
 * With `t` (the admin's i18n lookup), the label and description come in the admin's language from
 * `perm.<token>.label` / `perm.<token>.description` (lib/i18n.ts, es/en/pt); the English above is the
 * fallback for a key a language lacks. The grant screens of a Spanish admin showed all of it in English.
 */
export function permMeta(token: string, t?: (key: string) => string): PermissionMeta {
    const base = PERMISSION_META[token];
    if (!base) return { label: token, risk: 'med' };
    if (!t) return base;
    const tr = (key: string, fallback?: string) => {
        const v = t(key);
        return typeof v === 'string' && v && v !== key ? v : fallback;
    };
    return { ...base, label: tr(`perm.${token}.label`, base.label) as string, description: tr(`perm.${token}.description`, base.description) };
}
