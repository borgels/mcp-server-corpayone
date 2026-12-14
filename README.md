# mcp-server-corpayone

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [Corpay One](https://www.corpayone.com/) accounts-payable API. It lets Claude, or any other MCP-capable assistant, read bills and receipts, code them, manage the coding vocabulary, and, when explicitly enabled, approve or decline them.

This is an independent, unofficial project. It is not developed, endorsed or supported by Corpay.

- **Reads work out of the box.** Every write is refused unless the server is configured to allow it, and each one goes through a prepare/commit step so a change is reviewed before it happens.
- **Approval is a separate switch.** A server can code bills all day without ever being able to approve one.
- **One company per instance, if you want.** Pin the server to one Corpay One team, and a request for another team is refused.

## What you can ask

The answers below are shortened. The company, vendors and numbers are made up.

**"Which bills are waiting for approval, and who has to approve them?"**
> 5 bills for 48,920.00 DKK. The largest, from Nordic Office Supply (21,400.00 DKK), waits for Karen Holm.

Uses `corpay_list_expenses` and `corpay_get_expense_approvers`.

**"What does the invoice from Fjord Freight say?"**
> Freight Copenhagen–Aarhus in November, 6 deliveries, 9,300.00 DKK incl. VAT, due 15 December.

Uses `corpay_get_expense_attachment` with the rendered pages.

**"Code the Fjord Freight bill to freight costs with the label Warehouse."**
> Prepared: category 2210 Freight (was empty) and the label Warehouse. Committed.

Uses `corpay_list_coding_options`, `corpay_prepare_expense_coding` and `corpay_commit_prepared_operation`.

**"Split the Westside Telecom bill: 60 % to the Sales label and 40 % to Admin."**
> Prepared two amount lines, 1,740.00 and 1,160.00 DKK, coded to Sales and Admin. Committed.

Uses `corpay_prepare_expense_amount_lines`.

**"What happened to the bill from Harbour Cleaning?"**
> Received 2 December, coded by Peter the same day, approved by Karen on 4 December.

Uses `corpay_get_expense_activities`.

**"Which bills fall due this week?"**
> 7 bills for 38,450.00 DKK, most on Friday. The largest, from Nordic Office Supply (21,400.00 DKK), falls due on 18 December.

Uses `corpay_bills_due` (in the embeddable gateway).

## What it covers

| Area | What the assistant can do |
|---|---|
| Bills, receipts and credit notes | Read with state, vendor, amounts, coding and activity; read the attached file or its pages |
| Coding | Code an expense (category and labels at once); split it into coded amount lines |
| Coding vocabulary | Read and maintain categories, label lists and labels |
| Vendors | Read, create and set external ids |
| Approval | Approve or decline an expense awaiting approval (separately enabled) |
| Webhooks | Read and manage subscriptions |

Card transactions, payment methods, team members, departments and items need scopes that Corpay grants only on request. Every tool is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later and an app at `https://app.corpayone.com/developers`. Build from source and capture a refresh token once:

```bash
git clone https://github.com/borgels/mcp-server-corpayone.git
cd mcp-server-corpayone
npm ci
npm run build
npm run auth:grant
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add corpayone \
  --env CORPAYONE_CLIENT_ID=<client id> --env CORPAYONE_CLIENT_SECRET=<client secret> \
  --env CORPAYONE_REFRESH_TOKEN=<refresh token> --env CORPAYONE_ENV=production \
  -- node /path/to/mcp-server-corpayone/dist/transports/stdio.js
```

Add `CORPAYONE_ENABLE_WRITES=true` for coding and `CORPAYONE_ENABLE_APPROVALS=true` for approvals. Amounts are in minor units (`930000` is 9,300.00 DKK). The grant, the team boundary, the write policy, Docker and HTTP are in [docs/configuration.md](docs/configuration.md).

## Security in short

- Every caller acts with the one Corpay One identity in the server's environment. Put per-user access control in a gateway in front of the server, and pin the team with `CORPAYONE_TEAM_ID` when several people share it.
- Creating or deleting teams, managing members and payment methods are refused whatever the settings.
- Credentials come only from the environment, never from tool arguments. The server does not terminate TLS.
- Text from Corpay One is treated as data. Bills and vendors contain personal data, which reaches the language model your client uses.

More in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/tools.md](docs/tools.md): what the tools do, amounts and ids, attachments, webhooks and notes on the API.
- [docs/configuration.md](docs/configuration.md): credentials, scopes, the team boundary, the write policy, prepare and commit, Docker and HTTP.
- [docs/security.md](docs/security.md): security model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`).
- [docs/development.md](docs/development.md): verifying a deployment.
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 1.2.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
