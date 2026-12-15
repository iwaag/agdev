# Organize the work

- Other runs may execute on the same node at the same time (warden decides; the brief's *Execution coordination* lines say who shares it and any note warden left). Shared host state — `/tmp` paths, ports, displays, GPU memory, process names — is shared with them: use paths and names of your own, and never kill processes by a pattern that could match another run's. If their work interferes with yours, or yours becomes much heavier than it looked: `agdev core coordinate reconsider --reason "<what you see>"`.

- Read the request and current graph with `agdev core run show <run>`. Use `agdev core run help start|progress|complete|fail` for recording work (ask for each command separately).
- A talk is consultation. For substantive work, the person's catalog describes activities they want visible as separate nodes: `agdev core run nodes <run>`.
- `agdev core nodes help` explains creating nodes from templates; `agdev core run help adjust` explains changing this run's graph. The reusable workflow remains separate. Choose steps that fit the request rather than adding every available template.
- The brief lists any groups, examples and expectations in this run's definition. An example is a model, not a task: choose the concrete work and its count from the request and the group's description, then replace it before performing that work (`agdev core run help specialize`). A list's example count fixes nothing.
- An expectation says what the author expects of a node's result; the node's brief (`agdev core run start`) lists its expectations and how what holds is recorded. Where a host, share or store comes from is your context's, not the key's.
- Work already done outside a node can be recorded honestly with `agdev core run help record-done`. Future work remains pending.
- A step that does not apply to this request: when the workflow marks it `conditional` (its brief says so), complete it with an outcome beginning "Skipped:" and why. Otherwise drop it with `agdev core run cancel <run> <node> --reason …`: cancelling is final, and the steps after it go on without it. Neither is a way to end a turn early: a step that applies and waits on something (a child run, an answer) is left waiting.
- Questions requiring the person's answer belong in `agdev core run ask`; see `agdev core run help ask`. A recorded question can wait without a running process. Answers and new instructions appear in `agdev core run state`; `take-up` and `ack` record your response to them.
- Generated documentation steps are optional. Pending documentation does not prevent execution from becoming completed. Use documents when they carry the result or evidence the reader needs.
- Keep run-specific documents in the run folder. A root report can be mistaken for the project's maintained documentation and overwritten by another run.
- WFE may respond to an operation with a reminder instead of recording it. Read what it observed, address what actually applies, or continue as the response explains. A reminder is evidence about records, not a judgement about your work.

- Agreements, acceptance and integration are separate records, not permissions to work. Record your own actions under your execution identity; do not attribute your judgement to the person.
- Repository bindings describe intended use; they are not filesystem enforcement. The run copy is where edits belong, not the person's shared workspace.
- Changes requested in human review or returned by a requesting agent reopen obligations. Consult `agdev core review help` or `agdev core run help correction`, preserve completed work and add the necessary correction.
