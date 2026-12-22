# sedeon-memory

Delegated recall from [sedeon](../../README.md) memory. A subagent does the searching and returns the
answer; the retrieved transcripts stay out of the host agent's context.

## Install

```
/plugin marketplace add <this repo>
/plugin install sedeon-memory@sedeon
```

Requires the sedeon MCP server (tools `memory.brief`, `memory.grep`, `memory.recall`, and `result.read`
for results that come back split into pages).

## What it ships

| | |
|---|---|
| `memory-researcher` agent | Answers one question from memory. Returns the answer plus the memory ids behind it. |
| `/remember` skill | Tells the host agent when to delegate and how to phrase the question. |

## Why delegate

Reading memory directly costs context. A `memory.brief` call returns whole past conversations, often
tens of thousands of characters, and a real lookup takes several `grep` passes on top of it. All of
that lands in the host agent's context, competing with the work the user actually asked for.

The subagent absorbs that. The host sends a question and gets an answer.

## Why not `memory.ask`

sedeon also ships `memory.ask`, which delegates on the **server** side — a dedicated reader model runs
the same loop. Two differences:

- `memory.ask` makes model calls on the server for every question (up to six with the default reader
  settings). This plugin uses the client's own model, so there is no server-side inference cost.
- The reader's quality sets the ceiling. With the same retrieval, a strong client-side model answers
  markedly better than the packaged reader — the gap is the reader, not the retrieval.

Use `memory.ask` when the calling agent is weak or when you want the read priced and controlled
server-side. Use this plugin when the calling agent is capable, which is the usual case in Claude Code.

## What the agent knows

The procedure in `agents/memory-researcher.md` comes down to three rules:

- **Do not stop at `brief`.** It usually returns one session; the second piece of evidence comes from `grep`.
- **Fact layer vs session layer.** Facts put statements side by side, which shows contradictions and the
  order of events; sessions keep the surrounding wording, which an exact figure or quote needs. The agent
  picks per question, and defaults to facts on a large store.
- **Confirm absence by searching for it.** Grep, read zero hits, and check that the result does not say
  the search was partial before answering "not in the record".

## Model requirements

This plugin's `memory-researcher` **inherits the host's model** (the agent definition has no `model:` field).
That is intended — **run it on an opus-class host.**

Reading memory is **judgment**, not retrieval, and the reader model carries most of the quality.
A weaker model does not just give slightly worse answers — instead of saying "not in the record", it
**answers confidently.** That is the most dangerous failure for a memory agent.

Pinning a cheap model here buys more **confident wrong answers** than it saves in tokens.
