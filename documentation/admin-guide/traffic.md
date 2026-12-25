# Traffic report

[Admin guide](README.md) › Traffic report

WordJS counts the visits to your site by itself, with no outside service. On the **Dashboard** («Panel de Control»),
the **Activity Overview** («Resumen de Actividad») chart shows the last 7 or 30 days; under it,
**Open the traffic report** («Ver el informe de tráfico») opens the full report. Both are for administrators. On a
network, each site has its own report.

## What the report shows

Choose **7 days**, **30 days** or **90 days** at the top. A day starts at midnight in the site's time zone
([Settings → General](settings.md#general)), and today is included.

- **Page views** («Páginas vistas»): how many times pages of the public site were opened. The admin, the editor's
  previews and programs that identify themselves as robots (search engines, link previews, monitors) are left out.
- **Daily visitors** («Visitantes diarios»): each person counts once a day. Someone who comes on three days counts
  three times, because WordJS does not keep anything that would recognise them the next day. People who share an
  internet connection may count as one.
- The **change** beside each number compares it with the period of the same length just before, whose figures are
  written under the tiles. Because today is not over, the last day of that period is counted up to the same time of
  day. When its data is already deleted (always the case for 90 days with the normal retention), the report says
  there is no comparison.
- **Visits by day** («Visitas por día»), a chart, with **Show the data by day as a table** under it.
- **Most viewed pages** («Páginas más vistas»): the first 20, by address.
- **Campaigns** («Campañas»): visits that arrived through a link with campaign tags. Add `utm_source` and
  `utm_campaign` to the links you share, for example
  `https://example.com/offers?utm_source=newsletter&utm_campaign=christmas`, and each one gets its own line.
  WordJS does not record which page a visitor came from, so links without tags do not show here.

**Download CSV** («Descargar CSV») saves the days, pages and campaigns on screen as one file for a spreadsheet.

The figures can be up to a minute old. On a site with more than 200,000 views in the period, the pages and campaigns
lists count only the most recent days, and the report says from which one; the totals and the chart stay complete.

## What is kept, and for how long

For each page view, WordJS stores:

- the address of the page, without the rest of its query string except the campaign tags `utm_source`, `utm_medium`
  and `utm_campaign`;
- the date and time;
- a 16-character code derived from the visitor's IP address, the date and a secret of your server. It changes every day
  (at midnight UTC), so it cannot link one day's visits to another's.

It does **not** store the IP address, the browser or device, the page the visitor came from, or which account was
signed in, and it uses no cookie to count. Visits recorded by a version before this report also have the rest of the
query string, and are deleted at the same age.

Visits are deleted automatically after **90 days**. The bottom of the report always says what applies on your site.
