# Connect your own Claude Code

People can work in sedeon from their own Claude Code, or from another MCP client, over HTTP. The server's MCP address
is `<SEDEON_PUBLIC_URL>/api/mcp`. Claude Code signs in through your browser once and then renews its access by
itself — nobody has to watch it.

Contents: [Before you start](#before-you-start) · [Add the server](#add-the-server) · [Sign in](#sign-in) ·
[The consent page](#the-consent-page) · [While it runs](#while-it-runs) · [See and end connections](#see-and-end-connections) ·
[A token instead of signing in](#a-token-instead-of-signing-in) · [Other MCP clients](#other-mcp-clients)

## Before you start

- **HTTPS.** From another machine the server must answer over HTTPS ([HTTPS](https.md)). On the server's own machine
  `http://localhost:8787` works as well.
- **The proxy's own certificate authority.** If the server's certificate comes from the proxy's own CA, start Claude
  Code with that CA's root certificate (how to get the file: [HTTPS](https.md#trust-the-proxys-own-certificate-authority)):

  ```sh
  NODE_EXTRA_CA_CERTS=/path/to/sedeon-root.crt claude
  ```

- **An account.** You sign in the way you sign in to the app (`/app/`): Google sign-in or a token.

## Add the server

```sh
claude mcp add --transport http --scope user sedeon https://sedeon.example.com/api/mcp
```

`--scope user` makes it available in every project; leave it out to add it to the current project only.

## Sign in

Start Claude Code, run `/mcp`, choose `sedeon` and authenticate — or run `claude mcp login sedeon`. Your browser opens
the app's consent page; sign in if the app asks. After you answer, the browser returns to Claude Code.

On a machine without a browser (over SSH, for example), run `claude mcp login --no-browser sedeon`. It prints the
address to open: open it in a browser on another machine, answer, then copy the address that browser ends up on — it
starts with `http://localhost:` and does not load — and paste it into Claude Code.

If signing in ends with `Existing OAuth client information is required when exchanging an authorization code`,
Claude Code could not save what it registered — on macOS it keeps sign-ins in the Keychain, which a session without
access to it (a changed `HOME`, for example) cannot use. Sign in from a session that can, then run as before.

## The consent page

- **Connect as**: yourself, or one of your organization's residents. Connecting as a resident needs the right to
  issue tokens in the organization (`token:write` or `admin:write`), both in the token you signed in with and in your
  cap source — every renewal checks it again there. What the client then does is recorded as that resident, with you
  as the member who approved the connection.
- **What it may do**: the capabilities of the one it connects as. For a resident, those of its cap source. For you,
  those of the token you signed in with that are also in your cap source — every renewal narrows to it — and the page
  names any it leaves out.
- **The client's name** is what the client calls itself; the server does not check it. The page shows where your
  browser returns after you answer: for Claude Code, an address on `localhost`.
- **How long**: each access token lasts 15 minutes, and the client renews it while it keeps working. The connection
  ends when it goes unused for 7 days (30 days for a resident), when someone ends it, or when the access of the one it
  connects as is withdrawn. If your capabilities come only from the token you signed in with, and that token may not
  issue tokens, the connection ends when that token expires; the page shows when. Revoking the token you signed in
  with ends the connections you approved with it.

## While it runs

- Every request carries a short-lived token. Ending a connection stops it at once: the next request gets `401`, and
  the client's renewal is refused.
- Each renewal checks again what issuing a token checks: a member who was suspended, left the organization or had
  their tokens cut off loses the connection, and a capability taken away is gone from the next access token, within
  15 minutes.
- `claude -p` renews its access by itself but cannot sign in for the first time. Sign in once interactively.
- Claude Code renews an access token a few minutes before it expires. With a lifetime of only a few minutes
  ([`SEDEON_OAUTH_ACCESS_TTL_SEC`](configuration.md#9-advanced--tuning)) it renews at almost every request.
- When the server restarts, Claude Code opens a new session by itself and repeats the call that failed.
- Each renewal token works once. Claude Code keeps the new one it receives; if an old one is used again more than a
  minute later, the server takes that as a stolen copy and ends the connection. Do not copy one Claude Code sign-in to
  another machine.

## See and end connections

- **Your own**: in the app, open **Account** and find **Connections**. **End** stops one; the last five that ended are
  listed under **Recently closed**.
- **Everyone's in the organization**: in the admin console, **Tokens** lists the connections below the tokens (to see
  them you need `token:write`, `admin:write` or `admin:read`). Over REST: `GET /api/oauth/grants?scope=org`, and
  `POST /api/oauth/grants/<id>/revoke` to end one.
- A connection can be ended by the one it connects as, by the member who approved it, and by anyone with `token:write`
  or `admin:write` in the organization.
- Cutting off every token a member holds ([runbook](runbook.md#tokens)) ends that member's connections too.

## A token instead of signing in

For a script, or a client without OAuth, put a token in a header:

```sh
claude mcp add --transport http sedeon https://sedeon.example.com/api/mcp --header "Authorization: Bearer <token>"
```

Nothing renews such a token: when it expires, issue a new one. The older way — `sedeon mcp` as a local server that
your client starts with a token in its environment ([configuration](configuration.md#9-advanced--tuning)) — still works.

## Other MCP clients

The MCP address follows the MCP authorization specification: OAuth 2.1 with PKCE (S256), dynamic client
registration and protected resource metadata (`/.well-known/oauth-protected-resource/api/mcp`). A client that
registers a loopback `http` redirect address (any port) or an `https` one can connect. Claude Code is the client this
release was checked with; what is not supported is in [known limitations](known-limitations.md#mcp-clients).
