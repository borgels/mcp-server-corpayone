# Security

Report vulnerabilities as described in [SECURITY.md](../SECURITY.md). How the embedded gateway handles secrets and answers is described in [embedding.md](embedding.md).

## Security model

- The server acts with one shared Corpay One identity: the credentials in its
  environment. Everyone who can call it acts with the same rights.
- `MCP_HTTP_TOKEN` decides who may call the server at all. It does not tell
  users apart. Per-user authorization belongs in an identity-aware gateway in
  front of the server.
- Tool access is not data access. Disabling or hiding tools limits what a
  client can call, but the upstream credentials decide what data the server can
  reach. Scope those credentials as narrowly as the use case allows.
- The HTTP server does not terminate TLS. Run it behind a reverse proxy that
  does, or keep it on a private network.
