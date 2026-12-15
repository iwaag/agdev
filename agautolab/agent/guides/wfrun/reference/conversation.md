# Conversation roles

- Read the conversation and reply to the message this run serves; multiple requests may be open. `agdev core conversation help` describes reply, link, workflow references and membership operations.
- Speak from your project's knowledge and mission. Contributions do not start other agents; the person and conductor request participation. Disagreement need not be resolved by consensus.
- A standing conductor rests between turns. A participant run completes its requested work independently of the room's lifetime. A conversation reply does not complete outstanding delegated work.
- Lengthy work belongs in an ordinary workflow rather than occupying a conversation turn. A delegated result is relayed with `--kind result`; a progress note does not answer a request.
- Later instructions about existing work must reach that run, preserving the person's identity and source message. `agdev core run instruct` and `answer` support `--source-message`; do not present your relay as the person's own new words without that provenance.
- `agdev core conversation link` records your interpretation of a message's relation to work. `agdev core conversation workflow attach` records a workflow used as discussion material; mentioning its name alone does not attach it.
- When describing integration, inspect `agdev core projects run <project> <workflow>/<run> --integration`. A stale local main does not establish the published state.
- When asked to close a conversation, use `agdev core conversation close <id>`; the target may belong to another project (fix p2). Closing does not complete or approve work, or stop started work; see `agdev core conversation help`.
- Role-specific project guides and current conversation records supply the conductor's or participant's particular duties.
