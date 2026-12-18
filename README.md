# mcp-server-billy

A [Model Context Protocol](https://modelcontextprotocol.io) server for [Billy](https://www.billy.dk), the Danish online accounting system (now part of Shine). It lets Claude, or any other MCP-capable assistant, answer questions about a company's customers, invoices, bills and books, and, when changes are turned on, do everyday bookkeeping: draft and approve invoices and bills, e-mail an invoice, credit an invoice and register payments.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Billy or Shine.

- **Reads by default.** Changes run only when you turn them on.
- **Never the risky parts.** No tool deletes anything approved, booked or sent, sends an e-invoice, moves money, or changes the chart of accounts, VAT rates, the company's details, users or bank details.
- **Built to be run for others.** The access token is kept out of errors, logs and results, and a host can embed the tools and act for the person asking.

Built against Billy's public API documentation (<https://www.billy.dk/api>, API v2). The tests use answers shaped as that documentation shows them; they have not been run against a live Billy company.

## What you can ask

The answers below are shortened. The company, customers and numbers are made up.

**"Which invoices are overdue, and by how much?"**
> 5 invoices for 48,750.00 kr. in total. Fjordhus ApS owes the most: 2 invoices for 21,000.00 kr., the oldest 34 days overdue.

Uses `billy_list_invoices`.

**"Invoice Nordlys Café for 10 hours of consulting at 950 kr., 14 days net."**
> Draft invoice 1043 for Nordlys Café: 10 hours at 950.00 kr., 11,875.00 kr. incl. VAT. It is not approved or sent.

Uses `billy_list_contacts` and `billy_create_draft_invoice`.

**"Approve it and e-mail it to their bookkeeper."**
> Invoice 1043 is approved and e-mailed to Sofie Holm at Nordlys Café.

Uses `billy_approve_invoice` and `billy_send_invoice`.

**"Fjordhus paid 12,000 kr. into the bank today for invoice 1031. Register it."**
> The payment of 12,000.00 kr. is registered on the bank account against invoice 1031. 9,000.00 kr. is still outstanding.

Uses `billy_register_payment`.

**"Which bills from suppliers have not been approved yet?"**
> 3 draft bills: Westside Print (2,450.00 kr.), Nordic Freight (1,180.00 kr.) and the office rent (14,000.00 kr.).

Uses `billy_list_bills`.

**"Who owes us money?"**
> 2 customers owe 6,250.75 kr. that is overdue. Fiktiv Handel owes 5,000.00 kr., 135 days overdue.

Uses `billy_overdue_by_customer`.

## Tools

| Area | What the assistant can do |
|---|---|
| Contacts and products | Read; create and update, also many at once |
| Invoices | Read; draft, change a draft, approve, e-mail, credit with a draft credit note, delete a draft that was never approved or sent |
| Bills | Read; draft, attach the supplier's invoice, approve, delete a draft |
| Attachments | Attach a file to a bill, an invoice or a daybook transaction; put a file in the inbox; list the files of a record or the inbox; open a file through a short-lived link |
| Overviews | Who owes us money, unpaid and overdue invoices now, bills falling due this week |
| Payments | Register that an invoice or bill was paid (moves no money), also many at once |
| Books | Chart of accounts, postings, daybooks and VAT rates (read); a draft daybook transaction |

Every tool, with what it refuses, is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later and a Billy access token (Billy, **Settings -> Access tokens**; see [docs/configuration.md](docs/configuration.md#getting-an-access-token)). Build from source:

```bash
git clone https://github.com/borgels/mcp-server-billy.git
cd mcp-server-billy
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add billy --env BILLY_ACCESS_TOKEN=<token> -- node /path/to/mcp-server-billy/dist/transports/stdio.js
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "billy": {
      "command": "node",
      "args": ["/path/to/mcp-server-billy/dist/transports/stdio.js"],
      "env": {
        "BILLY_ACCESS_TOKEN": "<token>"
      }
    }
  }
}
```

## Configuration

Settings are read from the environment (see `.env.example`). Add `BILLY_ENABLE_WRITES=true` to allow changes. All settings and the Docker image that serves HTTP are in [docs/configuration.md](docs/configuration.md).

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP, one instance per company; see [docs/embedding.md](docs/embedding.md).

## Security model

- Every caller acts with the rights of one Billy access token, which is tied to one company. Put per-user access control in a gateway in front of the server.
- The token is sent only to Billy over `https`, and is redacted from errors, logs, the audit log and every result.
- Text from Billy can be written by anyone with access to it, so treat it as untrusted input.
- Contacts and invoices contain personal data, which reaches the language model your client uses.

The full security model is in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Threat model

What is and is not guaranteed about the access token is in [docs/security.md](docs/security.md#threat-model).

## Development

Commands and project layout are in [docs/development.md](docs/development.md). See also [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## Releasing

See [docs/development.md](docs/development.md#releasing).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 0.4.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
