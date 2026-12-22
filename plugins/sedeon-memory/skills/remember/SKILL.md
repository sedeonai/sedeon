---
name: remember
description: Look something up in the user's stored sedeon memory — past conversations, decisions, preferences, standing instructions. Use when the user refers to something from before ("what did I say about…", "how long between…", "did we ever…", "what's my preference for…") or when answering well needs context the current conversation does not carry. Also use before telling the user something is not in their memory.
---

# Recalling from sedeon memory

Delegate the lookup. Do not call `memory.brief`/`memory.grep` yourself for anything beyond a one-shot
check — retrieved sessions can run to tens of thousands of characters and land in your context, where they crowd out the
work the user actually asked for.

```
Agent(subagent_type: "sedeon-memory:memory-researcher", prompt: "<one self-contained question>")
```

It returns the answer plus the memory ids behind it. The transcripts stay in its context, not yours.

## Writing the question

The agent cannot see your conversation. Everything it needs goes in the prompt.

- **Self-contained**: not "what did they say about it" but "what did the user say about the Postgres
  connection pool size".
- **Today's date** whenever the question involves "now", "recently", "still": *"…as of 2026-08-22"*.
- **One question per call.** Two unrelated questions in one prompt get one blended answer. Fan out
  instead — several `Agent` calls in a single message run in parallel.
- **Say whether you want the record or a judgement.** Memory keeps them apart: what happened
  (the default) versus what someone *thought* about it. *"What did we decide about the vendor?"*
  reads the record; *"Did anyone think the vendor was risky?"* needs beliefs, and the agent has to be
  told so — otherwise it searches the record, finds nothing, and correctly reports absence of the
  wrong thing.

## When to read directly instead

Call `memory.brief` / `memory.grep` yourself when:

- you need the **exact wording** and will quote it, or
- you already have the `memory_ids` and want one targeted `memory.grep`, or
- the lookup is a single yes/no you will act on immediately.

The delegation is for questions that need searching — several greps, cross-checking sessions, deciding
whether something is absent. That is where the transcripts pile up.

## Reading the answer

The agent is instructed to distinguish *"the record does not cover this"* from *"I could not find it"*,
and to name both sides when the record contradicts itself. Take those at face value; they are not hedging.

It returns memory ids. When an exact figure or quote matters, `memory.grep` those ids yourself to
verify — the answer is a second-hand reading.

## Writing to memory

This skill is about reading. To store something, call `memory.remember` directly — it is one call and
returns nothing large.
