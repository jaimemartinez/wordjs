# Broken links

**Admin → Broken links** («Enlaces rotos»; also from Site Health) finds the links, images, videos and embeds in
your published pages that do not work. It is for administrators. On a network, each site has its own.

## Checking

Press **Check now** («Comprobar ahora»). The check starts within a minute and runs in the background: you can
leave the screen and come back. A large site takes a while, because each other site is asked at most once per second.

What is read: published pages and posts that anyone can see. Drafts, private, password-protected and members-only
content is not read. The header, the footer, menus, widgets and content added by plugins are not checked.

## The results

- **Broken** («Rotos») — the address does not exist: a page, category, author or file of this site that is missing or
  not published, another site that answered «not found» (404 or 410), or a domain that does not exist.
- **Not verified** («Sin verificar») — no clear answer: the other site refused the request, was down or too slow, or
  has a certificate problem. Many of these work for visitors, so open them before changing anything.
- An old address that a [redirect](./redirects.md) sends to a working page is not listed.
- **Ignored** («Ignorados») — addresses you chose to hide. They are still checked, but do not cause notices.

Each address shows what is wrong and the pages that hold it (up to ten); **Edit** opens the page.

**Not checked** in the summary counts addresses the check cannot decide, such as the search page, a plugin's page or
a file outside the media library; with other sites turned off, it includes theirs.

## Settings

- **Also check addresses of other sites** (on): your server contacts the sites you link to. They see your server's
  address and a generic program name, as with any visit, and nothing about your visitors or which page has the link.
  Turned off, only addresses of this site are checked; a check that is running stops contacting other sites within seconds.
- **Check every week** (off): checks on its own and shows a notice in the panel when new broken links appear.

## Limits

One check asks up to 2,000 addresses of other sites and lists up to 500 problems. The screen says when a site is larger.
Addresses on a private network (10.x, 192.168.x, `localhost`) are never contacted.
