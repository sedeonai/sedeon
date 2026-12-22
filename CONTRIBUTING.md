# Contributing

sedeon is an alpha, and maintainer time is limited. These rules keep every contribution reviewable. Everyone who
takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Start with an issue

Every change starts as an issue — a bug, a step in the install guide that did not work, a documentation fix, or a
proposal. Say what you ran (version or commit, and how you deployed it), what happened and what you expected.
Security problems are the exception: report them privately, as [SECURITY.md](SECURITY.md) describes. Questions
go to [Discussions](https://github.com/sedeonai/sedeon/discussions), not to issues.

## Pull requests: small, and for an accepted issue

- Open a pull request only for an issue that a maintainer has accepted, and link that issue.
- Keep it small: one issue, one change, with its tests. If the work is large, agree in the issue on how to split it
  first.
- A pull request without an accepted issue, or much larger than its issue needs, may be closed without review.

## Say when you used AI

If an AI tool wrote or substantially changed any part of your contribution — code, tests, documentation, or the
text of an issue or pull request — say so in it, name the tool, and say what you checked yourself. You are
responsible for all of it: read it, run it, and be ready to explain any line of it.

## Before you open a pull request

You need Bun 1.3.11 and PostgreSQL 16 with the `vector` (pgvector) and `pg_trgm` extensions. The
`pgvector/pgvector:pg16` image has both; for example, a throwaway test database:

```sh
docker run -d --name sedeon-test-db -p 55432:5432 \
  -e POSTGRES_USER=sedeon -e POSTGRES_PASSWORD=sedeon -e POSTGRES_DB=sedeon_test \
  pgvector/pgvector:pg16
```

Then, from the repository root:

```sh
bun install --frozen-lockfile
bunx tsc --noEmit -p .
SEDEON_DATABASE_URL=postgres://sedeon:sedeon@localhost:55432/sedeon_test bun test
```

The tests empty the tables of the database they connect to, so they refuse to run unless its name starts with
`sedeon_test`, and they refuse to run while `SEDEON_API_URL` is set in your shell. Point them only at a database
that holds nothing you need. To run one file, pass its path: `bun test test/<name>.test.ts`.

Conventions — tests check the first two:

- Code comments, test titles, documentation, and the text people see in the screens, the CLI and error messages
  are in English.
- Product code contains no words from a particular business domain; domain material belongs in a pack or an
  adapter.
- A bug fix comes with a test that fails without the fix.

## License

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE), like the rest of
the project.
