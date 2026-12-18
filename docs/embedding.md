# Embedding

## Embedding (`./gateway`)

`mcp-server-corpayone/gateway` is for hosts that serve several companies from
one process and do their own per-user authorization. One instance per
company (Corpay One team):

```ts
import { createCorpayGateway, corpayToolCatalog } from 'mcp-server-corpayone/gateway';

const gateway = createCorpayGateway({
  clientId, clientSecret,        // the host's app at app.corpayone.com/developers
  refreshToken, teamId,          // from the company's consent
  onRefreshToken: token => save(token),
  policy: { enableWrites: true },
});
await gateway.callTool('list_expenses', { state: 'Awaiting' }, { caller: 'user-1' });
```

- Reads no `CORPAYONE_*` variable; the addresses are fixed (production by
  default, `environment: 'staging'` for Corpay's test service).
- The team is a hard boundary; an expense addressed by id is refused unless it
  belongs to the team.
- A renewed refresh token is handed to `onRefreshToken` before anything else is
  sent. Without `onRefreshToken`, or when it fails, the instance stops and
  sends nothing more: a token the host has not kept would be lost.
- `corpayToolCatalog` lists every tool with its risk level, the requests it may
  make and `requiresConfirmation` (only `approve_expense`: approving releases
  the bill for payment).
- Changes run directly when the policy enables writes. There is no
  prepare/commit step in the gateway: the host decides who may change what.
- One deletion, `delete_duplicate_expense` (risk level `destructive`): a
  document Corpay One itself marked as a duplicate (`state` and
  `friendlyStatus` both `Duplicate`, `paymentDate` given as null, no links to
  other expenses). It is read first, and read again after the delete: only a
  document Corpay One no longer finds (404) is reported as `deleted: true`;
  otherwise the answer says `deleted: "unknown"`. Any other expense is not
  deleted: a bill waiting for approval may already be approved by some of its
  approvers, and nothing documented in the answer says so. Deleting an
  expense in Corpay One also deletes it in connected integrations, which is
  why only duplicates, never processed or synced, are deleted.
- Answers are typed: each tool passes on only the fields of its answer type
  (`src/corpay/gateway-answers.ts`), each checked for its kind (id, code,
  company or VAT number, text, date, number, true/false). No bank or card
  field is in any list, and no link is passed on but the host's own link to a
  file (`get_expense_attachment`): attachment and website
  fields are not listed, and a link in any text, also in an error, is
  replaced by `[link removed]`. Text is also scrubbed of bank and card
  numbers, as an extra guard. A change answers with what was done, from its
  own input and typed, never Corpay One's body. See the CHANGELOG (2.0.0) for
  the answer shapes.
- Attachments. `get_expense_attachment` answers with a link from the host,
  never the file: pass `fileLinks` to `createCorpayGateway`, and the tool
  calls it with `{ tool, ids: { expenseId, attachmentId }, fileName,
  contentType }` and answers with `file: { fileName, contentType, url,
  expiresAt }`. Without the hook the tool is refused. Corpay One's own signed
  link never leaves the instance. When the link is opened,
  `gateway.openFile('get_expense_attachment', ids, context)` returns
  `{ ok: true, body, fileName, contentType, sizeBytes? }` (a stream from
  Corpay One's file store, checked and audited as a call of the tool) or
  `{ ok: false, result }`. A JPEG or PNG of at most 100 KB (the file, or the
  first page Corpay One rendered of a PDF) is also in the result's `shown`
  as an image. Serve an opened file as a download
  (`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`) and
  cancel `body` when it is not read to the end.
- `add_expense_attachment` puts one more file on an expense. Its catalog
  entry has `file: { field: 'contentBase64', nameField: 'fileName',
  typeField: 'contentType', maxBytes, types }`; the file is checked with
  `decodeFileInput` (strict base64, size, type from the first bytes) before
  anything is sent. The main file is never replaced. No file, base64 or file
  name is written to an audit record.
- `bills_due` answers in a fixed form, declared as `outputSchema` on the
  tool: the unpaid bills (`Bill` or `FuelBill` in state `Awaiting`, `Pending`,
  `Booked` or `Paused`) falling due in a span of at most 31 days, summed per
  day in the company currency (main unit), with the largest bills and their
  vendor. A bill in another currency is counted in `notInBaseCurrency`;
  `complete` is false when there were more pages than one call reads.
- Errors are fixed texts by HTTP status, with
  `failure: { httpStatus, requestId }`.
- Secrets must be printable ASCII of at least 16 characters. A result or an
  error text does not hold a secret: the exact value and its URL- and
  JSON-encoded forms are replaced by `‹redacted›`, and a result that still
  holds one is withheld. Only the whole secret is matched there: the
  system's data is passed on as it came, and a text that only shares some
  characters with a secret is ordinary data. The tool list, audit records and
  construction errors hold no piece of 6 characters of a secret; pieces are
  looked for only there, never in what goes back to the caller
  (`SecretRedactor.forRecords`). The Basic credentials (base64 of the client
  id and secret) are added with `addDerived`, so they are only ever matched
  whole.
