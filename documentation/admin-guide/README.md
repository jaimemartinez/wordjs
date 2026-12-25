# Admin guide

How to run a WordJS site from the admin panel: everything a site owner or an editor does at
`https://<your-site>/admin`, screen by screen. It describes WordJS 2.12 as it is on screen.

Installing, upgrading and operating the server are in the [operator documentation](../README.md#operating-and-deploying);
step-by-step walkthroughs are in the [tutorials](../tutorials/README.md).

## The panel's language

The admin speaks English, Spanish or Portuguese. Pick yours with the language switcher at the bottom of
the sidebar (**EN English**, **ES Español**, **PT Português**). The choice is yours alone; it does not change
the public site's language (that is **Site language** in [Settings](settings.md#general)).

This guide gives each label in English and, the first time it appears, in Spanish too:
**Move to…** («Mover a…»). A few messages that come straight from the server are English in every
language; the guide says so where it matters.

## Who can do what

The default roles, from most to least:

| Role | Can |
|---|---|
| Administrator («Administrador») | Everything: users, plugins, settings, security, menus. |
| Editor («Editor») | Publish and edit anyone's posts and pages, upload and organise media (including renaming and deleting folders), moderate comments, manage categories and tags. |
| Author («Autor») | Write and publish their own posts, upload media and move their own files into folders. |
| Contributor («Colaborador») | Write their own posts and send them for review; no uploads. |
| Subscriber («Suscriptor») | Read, and manage their own account. |

**Users → Roles** («Roles») lets an administrator create roles with their own capabilities. Plugins can add
roles too; those only reach the plugin that declared them.

## Site Health, Servers and Updates

Three screens look after the installation itself. They are on the main site only and need **Manage options**:

- **Site Health** («Salud del sitio») checks the versions, folders and disk, the database, mail and its DNS,
  HTTPS, the reverse proxy, scheduled tasks and plugin isolation, each in plain words with a link (or a
  button) that fixes it.
- **Servers** («Servidores») lists the machines of a multi-machine install and their health, gives a
  short-lived join token (and the command) for a new machine, and takes a machine out.
- **Updates** («Actualizaciones») shows whether a newer WordJS is out and what it changes, and installs it
  with one click: it makes a backup first and puts the previous version back if anything fails. It works for the
  standard install and for a split install on one machine started with `npm start`. Where the panel cannot
  update (a container, a git checkout, separate mode), it says what to do instead.

**Broken links** («Enlaces rotos») sits next to them but belongs to each site of a network: see [its page](broken-links.md).

## Never a browser pop-up

Every confirmation, question and warning opens inside the panel, in your language: WordJS never uses the
browser's own `alert`/`confirm`/`prompt` boxes, and forms check their fields themselves and say what is
wrong under the field. If you ever see a browser pop-up while using the admin, it is a bug: please report it.

## Pages in this guide

| Page | What it covers |
|---|---|
| [Signing in and your account](account.md) | **Remember me**, two-factor, your picture, your email, your password, downloading or deleting your data |
| [Traffic report](traffic.md) | Page views, daily visitors, most viewed pages and campaigns; what is kept about a visit and for how long |
| [Media library](media.md) | Uploading, folders, moving files, the file details, editing images, the editor's media picker |
| [Posts, pages, categories and tags](content.md) | The post settings, the date picker, scheduling, creating tags from the editor, languages and translations, the Categories and Tags screens |
| [Menus](menus.md) | Adding pages, posts, categories, tags and links; submenus; new tab; menu locations |
| [Redirects and missing pages](redirects.md) | Old addresses that lead to new ones, automatic redirects, CSV import and export, the pages visitors did not find |
| [Comments](comments.md) | Moderating, threaded replies on the site, the moderation rules and the notification emails |
| [Users](users.md) | Adding and editing users, bulk role changes and deletions, what happens to a deleted user's content |
| [Settings](settings.md) | General (including **Week starts on**), Reading & Discussion, Writing & comments, Media, Performance & Cache (Redis) |
| [Emails](emails.md) | Editing the subject and words of every message the site sends, per language; placeholders, the preview, a test to yourself, the layout's colours |
| [Plugins](plugins.md) | Installing from the Marketplace or a ZIP, permissions, activating, deactivating and deleting |
| [Audit log and duplicate records](audit-and-integrity.md) | How long the audit log is kept, checking that nobody changed it, the copy to a syslog server or webhook; resolving repeated logins, emails and slugs |
| [Broken links](broken-links.md) | Checking the links and images of published pages, on demand or weekly; what «Not verified» means; ignoring an address |
| [Site address and HTTPS](site-address-and-https.md) | The certificate form, **Automatic Certificate Renewal** for several names, the HTTPS switch, Site address |

This guide covers WordJS itself. Each plugin adds its own screens; what the official plugins do is in the
[plugins reference](../plugins-reference.md).

The visual editor itself has its own tutorial: [Your first page with the Verso editor](../tutorials/05-your-first-page-with-verso.md).
