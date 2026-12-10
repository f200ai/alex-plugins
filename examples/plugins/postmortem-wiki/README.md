# postmortem-wiki

An example Agent Alex plugin that finds and creates postmortem pages in a team wiki. Built only with the
public plugin SDK, [`@f200/alex-plugin`](../../../sdk/plugin-ts/README.md).

| Tool                     | Tier   | Access | What it answers                                                             |
| ------------------------ | ------ | ------ | --------------------------------------------------------------------------- |
| `page_find`              | read   | allow  | Pages in a space by title text or incident id: `count`, `found`, the pages. |
| `postmortem_page_create` | change | ask    | Creates the postmortem under a parent page; returns `page_url`.             |

Rules the plugin holds, each with a test in `test/`:

- **No approval, no page.** `postmortem_page_create` refuses a caller token without `approval_id`.
- **One page per incident.** A create is refused when the space already has a page for that incident id
  (page property or the id as a whole word of the title); the refusal names that page.
- **The page names its approval.** Properties `alex_approval_id`, `alex_call_id`, `alex_requested_by` and a
  footer line in the body. A caller cannot set them.
- **A count, not a page to total.** `page_find` counts every match across all list pages, sorts by title then
  id, and an empty result states the space, wiki host and query it searched.
- **Every answer names its subject:** `source`, `wiki_host`, `space`, `asked_at`.
- **Refusals** carry a stable reason: `approval_required` (no approval), `invalid_request` (a find with
  neither title nor incident id, or a second page for an incident), `not_found` (a space or parent page the
  wiki does not have), `egress_denied` (a wiki host outside `egress`, or http), `not_ready` (a `WIKI_URL`
  that is not a URL or holds credentials) and `upstream_status` (the wiki refused the token, or answered
  something unusable).
- **Credentials stay out.** All HTTP goes through `ctx.http`: https to the `egress` host only. The token is
  sent only as a bearer header; no result, refusal or log line holds it. Page text is data.

## The wiki API it expects

```text
GET  /api/spaces/<space>/pages?title=&incident_id=&cursor=  -> {pages: [{id, title, incident_id, parent_id, url, updated_at}], next_cursor}
GET  /api/spaces/<space>/pages/<id>                         -> one page, 404 when absent
POST /api/spaces/<space>/pages  {title, parent_id, incident_id, body_markdown, properties} -> the created page
```

Mapping to real wikis (a thin adapter in `src/wiki.ts`):

- **Confluence Cloud:** space = space key; find = `GET /wiki/api/v2/pages?space-id=&title=` plus CQL `title ~`.
- Confluence incident id = a page property (`/pages/{id}/properties`); create = `POST /wiki/api/v2/pages` with `parentId`.
- Confluence body: convert markdown to storage format, or post `representation: wiki`; token = API token (Basic).
- **Notion:** space = a database id; find = `POST /v1/databases/{id}/query` with a title or `Incident` filter.
- Notion create = `POST /v1/pages` with `parent.page_id`, properties for the Alex ids, markdown as blocks.

## Configure and run

| Variable                          | What it is                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `WIKI_API_TOKEN`                  | Secret. Bearer token of a wiki user that may read and create pages.                                    |
| `WIKI_URL`                        | Config. Base URL of the wiki, https; its host must be in `egress`. Default `https://wiki.example.com`. |
| `ALEX_ISSUER`                     | Base URL of your Alex install; the plugin fetches its signing keys.                                    |
| `ALEX_PLUGIN_AUDIENCE`            | `plugin:<connection id>` of this plugin in Alex.                                                       |
| `ALEX_PLUGIN_FIXTURES=1`          | Fixture mode: a fixed demo wiki from memory; no wiki, no token needed.                                 |
| `ALEX_PLUGIN_CALLER=insecure-dev` | Laptop only: no caller token is checked, listens on loopback.                                          |
| `PORT`                            | Optional, 8080 by default.                                                                             |

```bash
(cd ../../../sdk/plugin-ts && npm ci && npm run build)   # once: the SDK is a file: dependency here
npm ci && npm run manifest && npm test
npm start                                                # MCP at http://0.0.0.0:8080/mcp, /healthz
```

Replace `wiki.example.com` in `EGRESS` and the `WIKI_URL` default (`src/plugin.ts`) with your wiki's host, then
`npm run manifest`.

**Fixture mode**: `ALEX_PLUGIN_FIXTURES=1 npm start`. Spaces SRE and PAY, results marked `source: fixture`.
The create still needs an approval and keeps the new page in memory, so a later `page_find` shows it. The
caller token is still checked. `fixtures/*.json` are the `alex plugin test` cases.
