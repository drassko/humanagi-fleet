# @humanagi/db

The shared database entry point (ADR-0044, [F-08 §3](../../docs/designs/F-08-robot-link.md)). Server-only.

- `createCoreDb(conn, options)`: the tenant transaction (`tx`), which switches to the tenant role given in `options`, sets the tenant, the request and the actor, runs the audit commit check and appends audit rows (ADR-0035, ADR-0037).
- The audit entry check, the actions list and `runOutsideEffect` (F-05).
- `PgLiveBus`, the LISTEN/NOTIFY live bus (F-09, ADR-0011), the only code that runs `NOTIFY` or `LISTEN` (`tools/check_live_events.py`).

`services/api` builds its `Db` on this package; `services/robot-link` uses it with its own tenant role.

```bash
pnpm --filter @humanagi/db test
```
