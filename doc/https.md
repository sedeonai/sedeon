# HTTPS

The server speaks plain HTTP on its port. To reach it from other machines — people's browsers, their own Claude Code
— put HTTPS in front of it. `compose.yaml` has a profile for that: a [Caddy](https://caddyserver.com) proxy that answers
on port 443 and passes every request, event streams and WebSocket included, to the server.

Contents: [Turn it on](#turn-it-on) · [Who signs the certificate](#who-signs-the-certificate) ·
[Trust the proxy's own certificate authority](#trust-the-proxys-own-certificate-authority) ·
[What changes](#what-changes) · [Check it](#check-it) · [Your own proxy](#your-own-proxy) ·
[When something is off](#when-something-is-off)

## Turn it on

1. **Pick the name clients use**: a DNS name that points at this host, a name you add to the hosts file of each
   client machine, or the host's IP address. Residents need nothing for it — the supervisor maps the name to the docker
   host inside their containers (an IP address they reach as it is).
2. **Set it in `.env`** (the HTTPS part of `.env.example`):

   ```sh
   SEDEON_DOMAIN=sedeon.example.com
   SEDEON_PUBLIC_URL=https://sedeon.example.com
   ```

   `SEDEON_PUBLIC_URL` is the address the server gives clients: its OAuth metadata, the MCP address and the links in
   notifications are made from it. It must be `https://<SEDEON_DOMAIN>`, followed by `:<port>` when
   `SEDEON_HTTPS_PORT` is not 443; the proxy refuses to start while the two disagree.
3. **Start the proxy** with the profile `https` — together with `residents` if you run residents:

   ```sh
   docker compose --profile https --profile residents up -d
   ```

4. **Open the port** `SEDEON_HTTPS_PORT` (default 443) to the machines that connect. Keep the server's own port
   (`SEDEON_SERVE_PORT`, 8787) closed: while `SEDEON_DOMAIN` is set it answers this host only.

## Who signs the certificate

| `SEDEON_TLS` | The certificate | What it needs |
|---|---|---|
| `internal` (default) | Signed by the proxy's own certificate authority (CA), created on its first start. | Each client machine trusts the CA's root certificate once ([below](#trust-the-proxys-own-certificate-authority)). Residents trust it by themselves. Works on a private network and with an IP address. |
| your email address | A public certificate from Let's Encrypt, which the proxy renews by itself. | `SEDEON_DOMAIN` is a public DNS name of this host, and port 443 is reachable from the internet under it (`SEDEON_HTTPS_PORT` stays 443). |

Let's Encrypt checks the name over port 443 from the internet, so the whole server — REST, OAuth, MCP and the two
screens — is then reachable from the internet, which caution 3 in the [README](../README.md) advises against for
this release. Choose it only for a test organization, knowing that every route then rests on its tokens alone.

An external service that calls the server — a webhook from your issue tracker, Slack — needs a public certificate,
and with it the same exposure.

## Trust the proxy's own certificate authority

With `SEDEON_TLS=internal` the proxy keeps its CA's keys in its own volume. The root certificate — public, and valid
for ten years — is the one file it shares:

```sh
docker compose cp proxy:/ca/root.crt ./sedeon-root.crt
```

- **Browsers**: add `sedeon-root.crt` to the trusted root certificates of the operating system (or of the browser).
- **Claude Code**: start it with `NODE_EXTRA_CA_CERTS=/path/to/sedeon-root.crt`
  ([connect your own Claude Code](mcp-clients.md)). The same works for other Node and Bun programs.
- **curl**: `--cacert sedeon-root.crt`.
- **Residents**: nothing to do. The supervisor mounts the root certificate read-only into each resident container and
  points `NODE_EXTRA_CA_CERTS` at it.

A machine that trusts a root accepts any certificate signed with that root's key, for any name. Here the key is on the
server host, in the proxy's volume: whoever controls that host's docker could impersonate any website to every
machine that trusts the root. If that is too much, use Let's Encrypt, or give the root only to the programs that need
it (`NODE_EXTRA_CA_CERTS`, `--cacert`) instead of to the operating system.

## What changes

- **Plain HTTP answers this host only.** While `SEDEON_DOMAIN` is set, the server's port is published on 127.0.0.1;
  other machines use HTTPS. `SEDEON_HTTP_BIND` changes where it listens.
- **Residents use HTTPS.** With `SEDEON_PUBLIC_URL` on https and `SEDEON_WORKER_API_URL` unset, the supervisor gives
  residents the public address, maps `SEDEON_DOMAIN` to the docker host inside their containers and, with the proxy's
  own CA, mounts its root certificate. Its log says so:
  `run-workers → residents reach the server at https://… (… = this docker host) and trust the root certificate in the volume sedeon_ca`.
  A resident that was already running keeps its old address until it restarts; to move every resident now, stop
  their containers (`docker ps -q --filter name=sedeon-worker- | xargs docker stop`) and the supervisor starts them
  again, with the new address, on its next pass.
- **Client addresses.** Requests through the proxy reach the server from the proxy. The server takes the client's
  address from the proxy's `X-Forwarded-For` header, and believes that header only when the request comes from the
  proxy itself (`SEDEON_TRUSTED_PROXY`). The limit on MCP client registrations counts per client address.
- **Links and sign-in.** Links in notifications use `<SEDEON_PUBLIC_URL>/app`. With Google sign-in, add the https
  address to the Google client's authorized JavaScript origins.
- The proxy does not use port 80: a plain-HTTP request on 80 is not redirected.

## Check it

```sh
curl --cacert sedeon-root.crt https://sedeon.example.com/health
curl --cacert sedeon-root.crt https://sedeon.example.com/.well-known/oauth-protected-resource/api/mcp
```

The second answers with `"resource":"https://sedeon.example.com/api/mcp"` — the public address, not localhost. With
Let's Encrypt, leave out `--cacert`.

## Your own proxy

If a reverse proxy of yours already terminates TLS, leave the profile off and point that proxy at the server's port:

- Set `SEDEON_PUBLIC_URL` to the address your proxy answers.
- Set `SEDEON_TRUSTED_PROXY` to your proxy's address as the server sees it, so that the server believes your proxy's
  `X-Forwarded-For` — and only your proxy's.
- Pass streamed responses through without buffering (event streams, MCP) and WebSocket upgrades on `/ws`.
- Give residents an address they can reach in `SEDEON_WORKER_API_URL`. If your certificate is not public, put its
  root certificate as `root.crt` in a docker volume and name the volume in `SEDEON_WORKER_CA_VOLUME`.
- Keep the server's port unreachable from other machines (with docker compose, `SEDEON_HTTP_BIND=127.0.0.1`).

## When something is off

| What you see | What to do |
|---|---|
| `docker compose logs proxy`: `set SEDEON_PUBLIC_URL=https://… in .env` | Set `SEDEON_PUBLIC_URL` to exactly that address, then run the `up` command again. |
| `docker compose logs proxy`: `set SEDEON_DOMAIN in .env to use the https profile` | Set `SEDEON_DOMAIN`. |
| A client fails with `unable to get local issuer certificate` (or `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`) | It does not trust the proxy's CA: [trust the root certificate](#trust-the-proxys-own-certificate-authority), or start it with `NODE_EXTRA_CA_CERTS`. |
| A resident's log: `ignoring extra certs from /sedeon-ca/root.crt` | The root certificate is not in the CA volume yet: start the proxy (`--profile https`). With both profiles in one command, the supervisor waits for the proxy. |
| Let's Encrypt issues nothing | The name must resolve to this host from the internet, and port 443 must be reachable; `docker compose logs proxy` says why. |
| The server's log: `[proxy] … SEDEON_PUBLIC_URL is not set` | Set `SEDEON_PUBLIC_URL` to the address clients use. |
