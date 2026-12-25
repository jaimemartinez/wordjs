# Redirects and missing pages

**Redirects** («Redirecciones») in the sidebar's settings group keeps old addresses working. It is for
administrators (**Manage options**), and on a network every site has its own list.

## When you change an address

Change the slug or the parent of a **published** page or post and its old address starts leading to the new one by
itself. The redirect appears in the list with the origin **Automatic** («Automática»).

- The pages below a page keep working too: when `/services` becomes `/our-services`, `/services/design` still opens
  the *design* page. This covers up to 1000 pages below it.
- Change the address again and every old one leads to the newest. Put the first address back and its redirect goes
  away.
- A draft leaves nothing: nobody could visit its old address.
- Move the page to the bin or unpublish it and its old addresses answer "page not found" until it is public again.
  Delete it for good and its automatic redirects are deleted with it.
- Importing a WordPress site creates no redirects.

## Adding one yourself

Press **Add redirect** («Añadir redirección»):

| Field | What to put |
|---|---|
| **Old address** («Dirección antigua») | A path of this site, such as `/old-page`. Capitals and a final slash do not matter. |
| **New address** («Dirección nueva») | A path of this site, or a full `https://` or `http://` address. |
| **Type** («Tipo») | **Permanent (301)** tells search engines to use the new address. **Temporary (302)** keeps the old one in their results. |
| **Applies to** («Se aplica a») | Only this address, or this address **and everything below it**. All of it leads to the one new address; the rest of the path is not added to it. |

**An existing page always wins.** A redirect only works while nothing answers at its old address. If a page appears
there later, the list says **A page is there** («Hay una página ahí») and visitors see the page.

These are refused, with the reason under the field:

- the home page, and addresses of the panel, the API, sign-in, installation, plugins, themes and media;
- addresses of files (`/photo.jpg`, `/robots.txt`). Old pages with an ending, such as `/about.html` or
  `/index.php`, are accepted;
- an old address with `?`. WordPress addresses such as `/?p=123` cannot be redirected, because they are the home page;
- a redirect that would lead back to itself. When one leads to another, the visitor goes straight to the last one.

Each row can be edited, turned off or deleted. A change is visible to visitors within about a minute, usually at once.

> The server answers 308 for permanent and 307 for temporary. Search engines treat them like 301 and 302.

## Many at once: CSV

**Import CSV** («Importar CSV») reads a file with a header row:

```csv
source,target,status,match
/old-page,/new-page,301,exact
/blog,/news,301,prefix
```

`status` and `match` are optional. `source URL`, `destination` and `HTTP code` are understood as well, and rows marked
as regular expressions are refused. You first see how many rows will be added and which are refused, with the line and
the reason; nothing is written until you press **Import** («Importar»). A redirect that exists is never replaced. A
file holds up to 5000 rows, and a site up to 10,000 redirects of your own.

**Export CSV** («Exportar CSV») downloads all of them in the same format.

## Missing pages

The **Missing pages** («Páginas no encontradas») tab lists the addresses visitors asked for that do not exist, the most
visited first. **Create redirect** («Crear redirección») opens the form with the address filled in; once saved, the
address leaves the list. **Remove from the list** and **Empty the list** only clean it: an address comes back if someone
visits it again.

- Only the path, the number of visits and the first and last time are kept: nothing about the visitor, and never what
  follows the `?`. Addresses that look like an email, a long number or a code are not kept.
- Visits by programs that do not run JavaScript, such as most search engine crawlers, are not counted.
- The list holds 1000 addresses. When it is full, the least visited make room.
