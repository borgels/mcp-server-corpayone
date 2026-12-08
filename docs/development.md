# Development

See also [CONTRIBUTING.md](../CONTRIBUTING.md).

## Verifying a deployment

```bash
npm run typecheck && npm test        # offline
CORPAYONE_TEAM_ID=<team> npm run smoke:live   # read-only, hits the real API
```

The live smoke test also asserts that a cross-team read is refused, so it
doubles as a check that the boundary is actually in force.
