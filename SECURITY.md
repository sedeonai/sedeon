# Security policy

## Report a vulnerability privately

Do not report a security problem in a public issue, discussion or pull request.

Use GitHub's private vulnerability reporting: open this repository's **Security** tab and choose **Report a
vulnerability**. The report stays private between you and the maintainers.

A useful report says:

- the version or commit you ran, and how you deployed it — the docker compose setup from the
  [install guide](doc/install.md), or something else;
- what an attacker needs first: network access to the server, a token and its capabilities, a resident, an
  installed extension, or text that a resident reads;
- the steps to reproduce it, what happened, and what you expected;
- the impact as you see it.

Test only against a deployment you run yourself. Leave out real credentials, tokens and other people's data;
describe them instead.

## What to expect

- **A first response within 7 days** of your report.
- Then we tell you whether we treat it as a vulnerability, and we keep you informed while we fix it.
- The fix ships in a new release with a GitHub security advisory that credits you, unless you prefer not to be
  named.
- Please keep the problem private until the fix is released, or for 90 days after your report if that comes
  first. If a fix needs longer, we say why and agree on a date with you.

## Supported versions

sedeon is an alpha (0.x). Security fixes go into the next release only; earlier versions do not receive fixes.
Upgrades do not preserve data, so back up before you upgrade
([known limitations](doc/known-limitations.md#upgrades)).

## What counts as a vulnerability

The [security model](doc/security-model.md) says what sedeon enforces and what it leaves to you. A way around
something it enforces is a vulnerability — for example:

- acting as another subject, or using a capability your token does not carry;
- reading or changing another organization's items;
- a suspended resident that can still act, or a revoked token that is still accepted;
- a resident that obtains a server secret or an external-system credential;
- an installed extension whose changed bytes are loaded;
- an audit log entry that names an actor who did not act.

The risks listed under
[what sedeon does not protect against](doc/security-model.md#what-sedeon-does-not-protect-against) are not
vulnerabilities on their own: control of the host, the database, the server keys or the docker socket; a
resident's own tools and network access; a resident misled by content into using capabilities it holds; extension
code, which runs with the server's rights; a server exposed without a firewall and TLS; tokens visible in the host's
process list or in browser storage. If sedeon makes one of these worse than the security model says, report it.
