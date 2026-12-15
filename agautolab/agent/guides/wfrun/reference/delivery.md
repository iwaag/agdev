# Answer or hand over a result

Use the destination in this attempt. An ordinary run view and a WFE conversation room are different surfaces.

## A request answered in the run view

- The person reads the run's outcomes, questions and attached files. Put an answer in those records, not only in your session output.
- For a concise answer, the node's outcome can contain the answer itself: `agdev core run complete <run> <node> --outcome <answer>` after starting the node.
- For a longer answer, write it in the run folder and attach the existing file with `--artifact <path>` on completion. The outcome explains what the file answers. `agdev core run help attach` describes attaching an existing result separately.
- A short outcome is useful as a summary when the body is available elsewhere. “Answered the question” is not the body.

## A request from a WFE conversation room

See [conversation roles](conversation.md) when participating in or conducting a room.

- `agdev core conversation show` reads the room and message IDs. `agdev core conversation help` describes replies and other operations.
- Reply with `agdev core conversation reply --re <message-id> …`. `--completing <node>` records the reply and node completion together. A progress note is not the answer to the request.
- A file path alone gives the reader no way to open it. Include the result's usable link; the room's linked-run information supplies file routes.
- Questions still use `agdev core run ask`; WFE delivers them and routes answers back. Later words concerning existing work can be carried to that run with `agdev core run instruct` or `answer`, preserving their source message.

## Work only the person can do

- First ask through the run itself: a question (`agdev core run ask … --to <the person>`) or a human review. Its ID is the request; the run waits on it and the answer comes back to it.
- Register by hand (`agdev core person request add --text … --why … --receipt … --origin <where you found it> --done-when <what shows it done>`) only real work no record carries and only the person can do: a key or recovery kit to keep, a login, a host-only operation, a retention or custody decision. One receipt per obligation and opening; reuse it in a later report, never for other work. When WFE does not answer, the command queues it and WFE registers it later.
- In the report, one line per obligation: `Person: <request ID>` (or `Person: pending <receipt>`). `agdev core person request check <report>` flags a declaration without an ID; nothing registers or closes a request from a report's words.
- A decision someone needs an answer to is a question or review, never a manual request the person marks done.
- Before asking the person at all: decide within your mandate or ask your requester; ask the person only when they reserved it, only they can do it, or a binding instruction says so ([checklist](../../../../../core/docs/person-requests.md#checklist-for-a-producer-ensure_notification-p4)). A missing tool you may restore is yours; "show me both before you pick" in the request is a consultation you keep. The service audits declarations (`agdev core person request audit`).

## Results the person needs to try or review

- `agdev core present help` explains freezing and serving a result. `agdev core review help` explains handing finished work to the person for review and receiving requested changes.
- A presentation and human-review node suit work that needs this form of inspection. A simple factual answer does not need a server or review ceremony.
- Verify that the delivered files exist and that the proposed opening method works. Describe checks actually performed and any limits. A native application needs practical launch instructions.
- Keep ownership of presentation servers clear: `agdev core present status` shows them; `stop` ends them. A stopped page is not an available link. Human review can restart its registered presentations when the person begins reviewing.
- A presentation shows one frozen result during a run and is stopped at review or cleanup. What must stay available afterwards, at the project's current state, is a project service (`project.yaml` `services`, `agdev core help services`): once your change is integrated, the node restarts it from the default branch. A Boast page's buttons talk to such a service, never to a process a run started.
- A program that must keep running after this run (a helper a page's buttons call, a controller page, an API) is a project service: declare it in `project.yaml` (`services`; `agdev core help services`). A node then runs it from the project's default branch and restarts it when that branch moves. Do not leave one running from this copy (`nohup`, `setsid`): a run copy never follows the default branch, so it would go on serving this run's code. `agdev core services` shows what already runs.
- In full (from the run guide; `agdev core run service try` answers with what a trial requires): When you change a project service (its code or its declaration), show it running before the run ends, not first on the default branch: commit, push your run branch (`git push origin HEAD` from this copy, which is on it) and ask for a trial (`agdev core run service try`; `agdev core run help service`). The service's node then runs your commit beside the live service, on ports it gives (`AGDEV_SERVICE_PORT`, `AGDEV_SERVICE_PORT_<NAME>` for the project's other services), with `AGDEV_SERVICE_TRIAL` set: a service must work from those variables, and under `AGDEV_SERVICE_TRIAL` it must not write where the live one keeps the person's work. Look at the trial yourself first. When the request asks to be shown, or the change is to something a person works with, your own look is not the showing: hand it to the person (a question or a human review) while the trial is up, say "the trial on this run's page", and complete the run only after they answered; completing the run ends the trial. Never write its address into a tracked file. A shared service the tool uses may have its own rule for a trial (where a tried tool saves): read that service's consuming document. You do not start the service yourself. A trial is not a place to keep anything: it ends with the run and its data is deleted with it.
- A changed project service is shown with a trial (`agdev core run service try`, `agdev core run help service`), not with a presentation: a presentation is frozen files, a trial is the service itself running from your commit beside the live one, opened from the run's page. Wait for the person with the trial up when they are to look; it ends when the run does.
- The project's showcase is separate from one run's report. When the work changes what the project offers, consult `agdev core boast status <project>` and `agdev core boast reference`.
