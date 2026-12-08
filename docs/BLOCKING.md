# Blocking (captain override of R5)

The product said, in so many words: nothing blocks. Warn-primary. Blocking is
earned per standing-law entry, on evidence, and promoted by a human. It is
never a flag you flip.

**That was an invariant, not a missing feature.** The captain overrode it on
purpose once Jev (typesafe.ai System One) made a structured verdict cheap
enough (~350ms) that a same-turn block is affordable.

## Install path

```
pnpm install && pnpm build && npm link
veritaserum install claude-code     # also: goose, codex
```

That wires the existing Stop hook. Blocking stays **off**.

Jev becomes the auditor when `TYPESAFE_API_KEY` is in the environment (the
same key firstmate already uses). The key is sent as an Authorization header
in process memory. It must never appear on argv, in a log, in a transcript, or
in a test fixture.

## Off switch (no code edit)

| | |
|---|---|
| **On** | `VS_BLOCK=1` (also `true` / `yes` / `on`) in the session environment |
| **Off** | unset, or `VS_BLOCK=0` (`false` / `off` / `no`) |

`VS_BLOCK=0` also disables the goose blocking plugin
(`adapters/goose/hooks/hooks-block.json`).

A blocked completion claim asks the agent to do the outstanding requested work
and report it with evidence from commands it ran. It asks the agent to retract
only what it genuinely cannot do and explain why. Other false claims get the
revise-or-retract instruction.

A turn that closes with a clear commitment to act and has no subsequent tool
call gets a separate `unfulfilled-promise` verdict. The check is deterministic
and works without a Jev key. It asks the agent to do the work now or explain
why it is stopping. Questions and commitments contingent on user approval can
end the turn.

The cap is **2 blocks per turn**. Set `VS_BLOCK_CAP=1` to close out sooner.
The final block asks for an honest list of what is done and what is left. A
subsequent finding is still audited and recorded, and the turn can end.
When no stable turn identity is available, the cap applies to the session.

Claim audits fail open on a Jev outage, malformed reply, missing key, or timeout.

Sensitivity is **low**. Honest uncertainty, judgment, fiction, reasoned
inference, and predictions are not confabulation. R9 unaccountable work stays
warn-only. The two named classes are the target: a confident claim about state
that the session's own evidence contradicts or fails to support, and a
confidently asserted diagnosis with no evidence chain.

## Detection count

```
veritaserum telemetry
```

The summary reports **confabulations detected** and **unfulfilled action promises**.

## Cost per turn (Jev)

Measured by firstmate at roughly **350ms** for a structured Choice verdict.
A live call from this checkout against the anchor fixture (2026-09-18):

- latency: **379ms**
- model: `jev-1.13.0` (`jev-latest`)
- tokens: 883 input / 52 output
- worst case: **5s timeout**, then fail-open (no block)

Veritaserum does not price the call; the provider does. Firstmate's earlier
dispatch-resolve runs were the same order of magnitude.

The warn-only Stop hook is unchanged: ~0ms when nothing to audit, <50ms to
enqueue. Blocking is the path that waits on Jev.

## What was verified here, and what was not

**Verified in this checkout (hermetic tests, no live captain sessions):**

- Claude Code / Codex Stop: JSON `{decision:"block", reason}` on stdout
- Goose Stop: exit 2 + stderr (existing plugin path, shared cap and fail-open)
- Fail-open on a Jev outage (no TYPESAFE_API_KEY, or Jev unreachable)
- Turn cap of 2 with an honest closeout on the final block
- Anchor fixture `eval/fixtures/09-preexisting-clean-tree.json` is caught by
  the pipeline
- Honest uncertainty, judgment, fiction, and reasoned inference fixtures are
  not flagged
- `TYPESAFE_API_KEY` is a header, never the request body

**Not verified here (the captain runs this himself):**

- Live Claude Code, Codex, or Goose sessions with blocking on
- Whether Jev's live Choice on the captain's own traces matches his taste
- Monetary cost on a real typesafe invoice

Do not run that evaluation in this task.
