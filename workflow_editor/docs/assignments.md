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
| A request | `wfe request <wf> … --task <id> [--profile <p>] [--profile-for <project>=<p>]…`; HTTP `POST …/runs` with `assignment: {task, profiles}` |
| A conversation (intake before the task exists) | `wfe conversation assign <id> --task <id> --profile <p> …`: every run the room starts from then on (conductor, member turns) is given it |
| A delegation | the parent's assignment goes on to the child unchanged, with `via` (local delegations; a peer delegation does not carry it) |
| A hand-back | the new run keeps the assignment of the run it was handed back from |
| A recurring task | signaller stores `profiles` with the task and passes them at every claim (`--task <id> --profile … --profile-for …`); the same receipt sends the same stored arguments |

## How an attempt resolves its profile

At each claim (`Exec.execution`): a person's `wfe run resume --profile` first, then the assignment (the run's
project, else the default), then the workflow's `execution.profile`, then the executor's default. The attempt
records `settings.profile` and `settings.profileFrom` (`task <id> via <run>`, `workflow`, `resume seq N by X`,
`host default`). Retries, reconciles and resumes read the same frozen input, so the choice stays.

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
