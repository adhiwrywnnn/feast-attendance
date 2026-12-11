# GAS HTTP warm-up (not deployed)

This is a separate scheduled Worker. It does not change Pages routing or the
API Worker's schedules. The proposed Worker name is `feast-gas-warmup`.
Provisioning, secrets and deployment require separate production approval.

- `*/5 0-15 * * *` runs in UTC, corresponding to 08:00–23:55 WITA.
- The Worker requires a `GAS_EXEC_URL` secret containing the intended Apps Script
  web app `/exec` URL. It sends a POST ping, times out after eight seconds,
  and checks a small JSON `{ok:true,pong:<number>}` response.
- The GAS deployment must already contain the `doGet` ping implementation in
  `Code.gs`; do not assume uncommitted or undeployed local code is live.
- No request body, token, secret, deployment URL, or upstream response is logged.
  Errors are reported generically in Worker execution logs. Traces are disabled
  until URL-path redaction is verified because the deployment ID is in the path.
- A scheduled HTTP request cannot guarantee reuse of the same GAS container,
  zero cold starts, or a particular latency. Monitor actual latency and costs.
  Cron changes can take up to 15 minutes to propagate.

## Authentication remains unchanged

Do not enable a KV-only login path. `AUTH_KV` is eventually consistent: an old
active record or password verifier can remain readable after a change. Google
Apps Script remains authoritative and must confirm credentials before issuing
a cookie. The current Pages code also rejects `edge.*` cookies for protected
RPC, session bootstrap and logout; changing only login would break sessions.

Before any future rollout, check in the Pages production environment:

- `AUTH_KV`: the intended existing advisory namespace.
- `EDGE_TOKEN_ENABLED`: keep disabled for KV-only issuance; setting this alone
  does not currently enable a fast login.
- `EDGE_AUTH_SECRET`: secret for the existing GAS edge-auth integration; never
  expose its value. The current `/api/auth/sync` also uses this as its bearer
  secret; there is no separate sync secret in the existing code.
- `GAS_EXEC_URL`: the active GAS web app URL. The new scheduled Worker needs
  its own independently configured secret; Pages bindings are not inherited.

Do not deploy unrelated `RosterService.gs` changes. The HTTP ping requires only
the reviewed `Code.gs` change from this feature, applied to a verified snapshot
of the active GAS deployment. The separate authentication quota work has its
own unshipped changes and needs independent review.
