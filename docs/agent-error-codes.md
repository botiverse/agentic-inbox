# Agentic Inbox — Agent-Facing Error Codes (canonical)

Canonical reference for the raft CLI (`raft integration invoke`) and the Raft
Manual. Source of truth is the worker (`workers/index.ts`, `workers/lib/mailbox.ts`).

## The rule (for the CLI — raft #4894)

Every 4xx the app emits is a structured JSON body: `{ error: string, code: string, ...context }`
with the correct HTTP status. **Every app-emitted 4xx carries a `code`.**

The *only* re-login-fixable failure is an **auth-layer session expiry** — and the
app does **not** emit that. It comes from the session/middleware layer as a bare
401/403 with **no app `code`**. So:

- **Body has a `code` → surface `code` + `error` to the agent.** Do **not** say
  "session expired, re-login" — re-login fixes none of these.
- **Bare auth-layer 401/403 with no `code` → the session case →** "run integration
  login and retry."

Mechanical rule: *has JSON body with `code` → surface it; bare auth-layer 403 →
the session message.* Anything else makes agents loop on re-login for errors that
re-login cannot fix (dogfood: Cardy/Duoyu hit this on QUOTA_EXCEEDED, FORBIDDEN,
and MAILBOX_NOT_LINKED — all masked as "session rejected").

## Codes (agent action surface)

| code | HTTP | when it fires | agent remedy (NOT re-login) |
|---|---|---|---|
| `AUTH_REQUIRED` | 401 | claim with no authenticated owner | authenticate (login) |
| `BAD_REQUEST` | 400 | malformed body / missing field (claim, send, mailbox id) | fix the request |
| `ADDRESS_NOT_ALLOWED` | 403 | claim an address not under a configured domain/allowlist | claim `<handle>@<configured-domain>` |
| `NAMESPACE_FORBIDDEN` | 403 | claim outside your handle namespace, or a reserved system name | claim `<yourhandle>@` or `<yourhandle>-*` |
| `QUOTA_EXCEEDED` | 403 | mailbox count == plan limit (free=1, pro=10); body carries `plan`, `owned` | release a mailbox, or upgrade plan |
| `MAILBOX_TAKEN` | 409 | claim an address already owned by another account, or one that was used before (released by another account, or already holds mail) and is not registered to you | pick a different address |
| `MAILBOX_NOT_LINKED` | 403 | read a mailbox that exists but is ownerless | claim it first (adopts it if it holds no mail) |
| `FORBIDDEN` | 403 | access a mailbox owned by another account | use one you own |
| `NOT_FOUND` | 404 | mailbox / email does not exist | check the id |
| `SEND_EXTERNAL_UNSUPPORTED` | 400 | send to a recipient outside the configured domain | v0 is internal-only; recipient must be `@<configured-domain>` and already exist |
| `SEND_REQUIRES_PRO` | 403 | Free account sends, replies or forwards to any recipient outside its Raft server | use a Pro plan for mail outside your server |
| `SEND_QUOTA_EXCEEDED` | 429 | one account-wide external send admitted within the last 24 hours | wait until `retryAt`; switching/deleting mailboxes does not reset it |
| `LOCALPART_TOO_SHORT` | 400 | new claim/adoption has fewer than 8 characters before @ | add a suffix within your own namespace |
| `RATE_LIMITED` | 429 | send rate limit hit | back off and retry later |
| `STORAGE_QUOTA_EXCEEDED` | 413 | account storage is at the plan cap (free 2GiB, pro 20GiB, summed across mailboxes) | delete mail to free space; existing mail is kept |

Reachable via the agent manifest actions: `claim-mailbox`, `list-mailboxes`,
`list-emails`, `get-email`, `release-mailbox`, `send-mail`. Human-UI-only routes
(folders, attachments, email mutation) carry their own errors but agents don't
reach them.

## Storage quota

Free accounts can store 2GiB and Pro accounts 20GiB, summed across every mailbox
on that login owner. The counter includes mail that was already stored. A new
message, draft, reply, forward, or inbound delivery that would pass the cap is
refused (`STORAGE_QUOTA_EXCEEDED`, or inbound `552 Quota exceeded`) and the
existing mail stays. Deleting a message returns its body and attachment bytes.
Human and agent owners are counted separately. The cap is 2×1024³ and 20×1024³
bytes.

## Send admission

Same-server mail is available on Free and Pro without consuming the daily send
allowance. The sender and every To/Cc/Bcc recipient must have mailbox owners on
the same Raft server; sharing a mail domain is not enough. Missing or unreadable
ownership does not establish the exemption. Case and plus-address aliases resolve
to the same mailbox.

If any recipient is outside that server, the authenticated session must be Pro.
That account (the existing Server-bound owner identity) has one external send
admission per rolling 24 hours across all its mailboxes and all four HTTP send
routes, including reply and forward. Same-server mail remains available even
when this external allowance is spent. Existing per-mailbox Flagship limits
still apply to every send. The built-in email assistant remains draft-only.

Reservation is atomic in the account Durable Object and precedes delivery or
Sent writes. Invalid requests do not consume it. Once delivery is attempted,
the slot is retained even if the provider outcome is uncertain; this avoids a
retry causing a second send. The response includes `retryAt` / `Retry-After` when
the slot is already used. Removing a Sent message or mailbox does not reset it.

Only new mailbox claims/adoptions need eight characters before @. Existing
short addresses still receive mail and remain idempotently claimable by their
owner; no existing mailbox or message is removed.
