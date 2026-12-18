# Task assignments: execution profiles per task

ultracheap_task p1. A long task (a signaller recurring task, or any request that names a task) can choose which
execution profile its runs use, without changing a project's, a workflow's or the installation's defaults.

## What a run carries

`run.json` `input.assignment`, frozen when the run is created:

```json
{ "task": "vsurvivor-cycles", "profiles": { "default": "sonnet", "projects": { "vsurvivor": "local" } },
  "by": "signaller", "at": "…", "via": "ponderer/long-task/run-090" }
```

- `default`: the profile of the task's runs in general (the support work: planning, delegation, review).
- `projects.<project>`: the profile of the task's runs in that project (the implementation).
- `via`: the run that handed it on (absent on the run that was given it with the request).

## Where it comes from

| Entry | How |
| --- | --- |
| A request | `agdev core request <wf> … --task <id> [--profile <p>] [--profile-for <project>=<p>]…`; HTTP `POST …/runs` with `assignment: {task, profiles}` (a run's own `--run-profile` is separate: [runs.md](runs.md) *Choosing a run's profile*) |
| A conversation (intake before the task exists) | `agdev core conversation assign <id> --task <id> --profile <p> …`: every run the room starts from then on (conductor, member turns) is given it |
| A delegation | the parent's assignment goes on to the child unchanged, with `via` (local delegations; a peer delegation does not carry it) |
| A hand-back | the new run keeps the assignment of the run it was handed back from |
| A recurring task | signaller stores `profiles` with the task and passes them at every claim (`--task <id> --profile … --profile-for …`); the same receipt sends the same stored arguments |

## How an attempt resolves its profile

At each claim (`Exec.execution`), the first that applies:

| Priority | Source | Scope | `settings.profileFrom` |
| --- | --- | --- | --- |
| 1 | a person's `agdev core run resume --profile` | later attempts of this run | `resume seq N by X` |
| 2 | the run's own choice, `input.runProfile` (agdev_core_redesign p12; [runs.md](runs.md) *Choosing a run's profile*) | this run | `run choice by X[ via <delegation uid>]` |
| 3 | the assignment's `projects.<this run's project>` | the task in this project | `task <id> project <p>[ via <run>]` |
| 4 | the assignment's `default` | the task | `task <id> default[ via <run>]` |
| 5 | the workflow's `execution.profile` | the workflow | `workflow` |
| 6 | the executor's default | the host | `host default` |

The attempt records `settings.profile` and `settings.profileFrom`; attempts begun since P12 also keep `profileFrom` in
the run's reduced `control.attempt.settings`. Retries, reconciles and resumes read the same frozen input, so the choice
stays.

A run's own choice and a task assignment are different scopes. The assignment's project map cannot tell two sibling
runs in one project apart, and changing it changes what every descendant inherits; `--run-profile` selects one run
and is never inherited. A request may give both (`--task … --profile … --run-profile …`).

A worker that does not offer the profile, or cannot keep the session the workflow asks for on it, leaves the job
waiting with the reason (`the run's task <id> assigns execution profile "<p>", which this execution host does not
offer …`) in the run's job note and view; nothing else is launched.

## agcode profiles

The executor gives an attempt on an `agcode` profile `--max-turns` (`agcode_max_turns` in `wfexec.toml`, default 400)
and `--deadline-s` equal to the attempt timeout. The inference endpoint is the instance overlay's
`[local.provider.ollama] base_url` (`<state>/agautolab/agents.local.toml`). Profiles themselves (e.g. candidate local
models) are declared only in the core `agautolab/agents.toml` and used only when a task or a person names them: the
overlay accepts `schema`, `local`, `roles` and `capabilities`, and a `[profiles.*]` table there fails every executor
tick (`E_OVERLAY_SCOPE`).

A model served at its own endpoint (not the provider's) declares `base_url` in its `[models."<id>"]` table; the agcode
launch passes it as `AGCODE_BASE_URL` unless the overlay sets that provider's `base_url`. `local-mistral5`
(`localllm/mistral5-flash`, pj-localllm's llama.cpp proxy on the author's workstation, `http://localhost:18136`, effort low) uses
this; the first call after idle waits ~2 min for the model load, and a 503 `overloaded_error` means an ollama model is
loaded (retry later).
