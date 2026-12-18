# Tools

## What it can do

**Read** — expenses (bills, receipts, credit notes) with their state, vendor,
amounts, attachments and coding; the attachment files themselves; the activity
log and approver list for an expense; the coding vocabulary (categories, label lists and labels); vendors;
webhook subscriptions. With broader scopes also credit accounts and card
transactions, payment methods, team members, departments and items — see below.

**Write** — code an expense (category and labels, set atomically); split an
expense into coded amount lines; create vendors and set their external ids;
maintain categories and label lists; manage webhook subscriptions.

**Approve** — approve or decline an expense awaiting approval. Gated separately;
see below.

Start with `corpay_search_capabilities` to discover the tools and the
allowlisted endpoints.

## Two things that will bite you

**Amounts are in minor units.** An amount of `930000` is 9,300.00 DKK. This
applies to everything the API returns and everything you send it.

**Coding uses Corpay's internal ids, not accounting numbers.** A category has
both an `id` and a `number`; the write takes the `id`, while the number is what
a bookkeeper recognises. Always resolve ids with `corpay_list_coding_options`
before coding, and match on the number or name found there.
## Attachments

`corpay_get_expense_attachment` returns the invoice or receipt file itself.
Corpay has no endpoint that serves the file: `/v3/expenses/{id}` lists each
attachment with a CloudFront URL signed for about an hour — the original
upload (`isOriginal`, usually a PDF) plus one rendered JPG per page. The server
downloads from that URL and returns the content:

- `format: "file"` (default) — the original, as an embedded resource (PDF) or
  an image.
- `format: "pages"` — the rendered pages as images, which every MCP client can
  show to the model. Use this to read what an invoice says.

Each result also carries the signed `downloadUrl` and when it expires. The
expense is team-checked first, only `https://attachments.corpayone.com` is
fetched, no credentials are sent to it, redirects are refused, and a call
returns at most 15 MB and 10 pages.

In the embedded gateway (`./gateway`) the file never goes into an answer:
`get_expense_attachment` gives the host's short-lived link instead, and
`add_expense_attachment` puts one more file on an expense. See
[embedding.md](embedding.md).

## Webhooks

`validateWebhookSignature` (exported from `./gateway`) verifies the
`X-Roger-Signature` header — `t=<epochSeconds>;v1=<hex>`, HMAC-SHA512 of
`<t>.<rawBody>` keyed by `CORPAYONE_WEBHOOK_SECRET`. Pass the raw, unparsed
body.

## Notes on the API

Built against the published OpenAPI documents at `api.corpayone.com/docs`
(public-v1, v2 and v3). The endpoint allowlist is generated from them, so an
unlisted path fails locally instead of reaching Corpay.

One endpoint is not in those documents: `PATCH /v2/expenses/{id}` with
`application/json-patch+json`. It is the only way to set category, labels and
departments in a single atomic request, so it is used for coding and marked
`provisional` in the catalog. Its writable paths are `/categoryId` (scalar) and
`/labels` and `/departments` (plain id arrays); the JSON Patch op must be `add`
when the field is empty and `replace` when it is not, which is why the expense
is read before the patch is built.
