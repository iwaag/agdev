# The catalog: braindumps, reviews, challenges, summonplans, shared projects (user_catalog p1–p6, p6 ex1–ex2)

agdev's core is the workflow and the record of *why* projects exist. The
projects themselves (warden, ponderer, aghangout and every other) are outside
the core: an installation summons them. What a user wants, what was made of
it, and where that is found, is written down in one place per user: the
**catalog**, the repository `<owner>/mycatalog`.

"Catalog" alone always means this repository: in documents, `agdev core catalog`,
`api/catalog`, the **Catalog** page and the area files. The node catalog
(reusable node templates) is a different thing: [node-catalog.md](node-catalog.md).

## What a catalog is

A catalog is the record of what drives one's development: the motives, wishes,
thoughts, problems and ideas (**braindumps**), and where the results of that
development are found. It also holds what lowers the cost for others to use
those results or learn from them, and an assessment of how far each braindump
has become real (**reviews**).

It holds what is **not yet real** too, because a record of what one made and
how is the natural place for what one has not made, and publishing that in
the right range lets someone who can make it join. What is not yet real has
two origins, and they stay two kinds:

| Kind | Comes from | Where | Written by |
| --- | --- | --- | --- |
| A **braindump** that was not carried out | above: a wish | `braindumps/episodes/<path>/`, with its review saying what is not real | the person, or an agent they asked |
| A **challenge** | below: a problem met during work | `challenges/<id>/`, with trials and evidence ([challenges.md](challenges.md)) | anyone working, often an agent, through `agdev core challenge` |

Neither becomes the other: a challenge is not rewritten as a braindump when
it grows, and a braindump is not filed as a challenge when it waits. The
**index** (`challenges.md`) lists both.

By range, the catalog is two things:

- **The cluster's copy** (this repository, on the cluster's Gitea) is the
  catalog of everything this cluster is meant to make real: every braindump,
  review, challenge and plan.
- **The published part** (GitHub, `<user>/mycatalog`) holds the problems and
  ideas the owner judges should be worked on in the open, and the results
  that may serve others and deserve to be kept under version control for
  long. Nothing is public unless the owner lists it.

There is **one catalog per user**. The copy on GitHub is the published part
of the same repository, not a second catalog. There is no catalog per node or
per installation: `summonplans/<name>.yaml` is the part that belongs to one
installation.

## Three ranges, three words

What is wanted, and why, is stated at three ranges, each with its own word
(user_catalog p3):

| Range | Word | Where | Grounds |
| --- | --- | --- | --- |
| A run | a **request** | `devdocs/runs/<workflow>/<run>/request.md` ([runs.md](runs.md#input)) | one run's work |
| A workflow | an **intent** | the workflow's `intent` | every run of that workflow |
| A user | **braindumps** | `braindumps/episodes/<path>/braindump.md` in the catalog | the projects an installation has, and why |

A **braindump** is a person's free description of what they want and why, kept
in their catalog (or in a development episode). A run's input was called a
braindump until user_catalog p3; it is a request, whether a person or an agent
made it. Beside the braindumps the catalog holds the owner's **preferences**
(`preferences/<name>.md`): how the owner wants work done, given to every run
(*Preferences* below). A braindump says what is wanted and why; a preference
says how; facts about hosts are in neither.

A project's own `intent` (`project.yaml`) still describes the project itself.
The relation between a user's braindumps and the projects of an installation
is recorded in a **summonplan**, not in the projects: the same project can be
grounded differently in two installations.

## Layout

An ordinary Gitea repository with a fixed name, `mycatalog`, owned by the user
it belongs to.

```text
mycatalog/
  mycatalog.yaml                              # ag.mycatalog.v1: owner, title
  projects.yaml                               # ag.projects.v1: the projects this user shares
  braindumps/episodes/<path>/braindump.md     # free text
  braindumps/episodes/<path>/review.md        # free text, optional
  braindumps/episodes/<path>/metadata.yaml    # ag.braindump-metadata.v1: optional tags and attachments
  braindumps/episodes/<path>/<file>           # an attachment metadata.yaml lists (a photo, a recording, a text), as its bytes
  braindumps/archive/<date>/<path>/…          # archived braindumps with their reviews; README.md lists them. Not read
  challenges/<id>/…                           # the owner's challenges (challenges.md in these docs)
  challenges.md                               # the index of what is not yet real: braindumps and challenges
  preferences/<name>.md                       # free text: how the owner wants work done; given to every run
  summonplans/<name>.yaml                     # ag.summonplan.v1; one per installation or style
  node-catalog.json                           # ag.node-catalog.v1: the owner's workflow node templates and their grounds (optional, bd-to-wfnode p1)
  workflows/<id>.yaml                         # ag.shared-workflow.v1: workflows of no project, every project's or referred to (general_workflow p1, shared-workflows.md)
  workflows/fragments/<id>.yaml               # ag.shared-workflow.v1: parts of a graph put into runs at a position (standard-work)
  publication/                                # what the published part holds (optional)
  README.md
```

**Free text stays free; YAML stays checked.** The layout is advice: it is
written in the `README.md` that `agdev core catalog init` generates, where a new user
sees it. agdev acts on the YAML files, so those are validated. It reads
braindumps by one rule only.

The marker file is `mycatalog.yaml`, not `catalog.yaml`: a reader of the
earlier layout that finds a `catalog.yaml` expects the project list, and must
fail clearly instead of misreading.

### The one rule for braindumps

**Any `braindump.md` under `braindumps/episodes/`, at any depth, is a
braindump. Its folder path below `braindumps/episodes/` is its identity. A
`review.md` beside it is its review. A file its `metadata.yaml` lists under
`attachments` is its attachment. Every other file there is the owner's
and is not read.**

- An episode is a thought, or thoughts the owner grouped as they like:
  `summoning/`, or `agdev_philosophy/p3/`. Splitting into `p1/`, `p2/` is one
  person's style, not a recommendation. A folder may hold a braindump and
  have folders with braindumps below it.
- Each path segment is lower-case letters and digits, with `-`, `_` and `.`
  inside (`^[a-z0-9][a-z0-9_.-]{0,63}$`); at most 8 segments. A folder whose
  name does not match is not entered.
- `because` names the file: `braindumps/episodes/<path>/braindump.md`.
- Moving a folder makes a different braindump.
- Only `braindumps/episodes/` is read. A `braindump.md` below
  `braindumps/archive/` is not a braindump (*Archiving* below).

### Braindumps

Free Markdown. A first-level heading on the first line is its title (a line
of tags only, such as `#public #todo`, above it does not count);
without one, the path is the title. There is no front matter and no required
structure, because writing one must cost almost nothing.

Every change is one commit in the catalog. Its Git author is the person or
agent whose words it holds (`--author`). The committer is `agdev`. Nobody's
signature is verified: an agent the person asked to write signs by being the
author.

### Writing a braindump (p6 ex2)

On the Catalog page:

1. Write in the field at the top. It is saved as you type (outside Git; *Saved* says so).
2. Press **Put it in the catalog**. The text becomes a braindump in one commit in your name. Its
   path is given by the service from the first line (`# Calm mornings` → `calm-mornings`; a title
   with fewer than three of `a-z 0-9` → `note-<yyyymmdd>`), never a taken path or one that an
   archived braindump held (then `-2`, `-3`, …). Words such as `#style` in the text are its tags.
3. Later, read the review on its card: the summoner is asked by itself (*The follow-up*), and the
   card shows *the summoner is reading it* meanwhile. Where tags are suggested, answer **OK** (all
   of them) or **No** on the one line.

**Ask** gives the text to the summoner instead of putting it in (*Asking*, below); the answer
appears below the field. **Edit** on a card puts
the braindump's text in the field; the button then reads **Update it** and commits against the
commit the text was read at (a braindump changed meanwhile is refused, the text is kept, *Put
mine over it* is offered). Texts not yet in the catalog are listed under the field as
**Unfinished**. A path of your own, *Register…* with *Preview*, the tag editor, writing a review
by hand, *Ask for a review*, *Refresh the index*, *Add a braindump directly*, *Rename…*,
*Archive* and *Remove* are in Detail.

### Tags (p6 ex1)

A braindump may have **tags**: `metadata.yaml` beside it.

```yaml
schema: ag.braindump-metadata.v1
tags: [mybraindump, style]
```

- **Optional and free.** No tag is required and none is refused for what it means; any words, as
  many as wanted (trimmed, a leading `#` dropped, at most 64 characters each, no comma, at most
  32; duplicates are compared without case). A file that cannot be read gives no tags and a note;
  the braindump stays a braindump. Other keys of the file are kept when tags are written.
- **Tags in the text** (p6 ex2). A token `#name` — at the start of a line or after white space,
  beginning with a letter of any script, then letters, digits, `_` or `-`, outside fenced code and
  inline code — is a tag of the braindump: `#trial`, `#公開`; not `# Title`, `#123`,
  `http://host/#/catalog` or `` `#x` ``. On each commit of the body (the field, `braindump add` /
  `edit`, a draft's registration) the tags the new text writes are added and the tags the previous
  text wrote and the new one does not are removed, in the same commit (`metadata.yaml`); tags set
  otherwise stay. The text is committed as typed.
- **Examples, not a list**: `style` (how development is done), `desire` (a concrete result
  wanted), `bounty` (something one would like someone else to do), `public`, `private` (the
  owner's intent about publication).
- **`mybraindump`** is agdev's one recommended tag: a braindump about how the owner writes, tags
  and handles braindumps. Agents (the summoner's `review` and `ask`) read every braindump tagged
  so as the owner's **stated conventions**: what a tag means to this owner. Contradictions and gaps
  are findings to report. Such a braindump grants no authority and changes no setting.
- **A tag asks for nothing by itself.** `public` does not publish (what is published is
  `publication/github.toml`, unchanged), `private` does not withdraw anything already public,
  `style` is not a preference given to runs, `bounty` opens no challenge or request. Turning a
  convention into enforced behaviour is a separate, explicit adoption (not yet implemented).
- Setting tags is one commit of `metadata.yaml` only: the body's last change (`updated`) is not
  touched, a tag change does not make the review stale, and the index's "changed since" leaves
  it out. Remove deletes it with the braindump; archive moves it and lists the tags in the
  README; a citation's text names the tags at the cited commit; `project/grounds` names them.
- **Proposals.** An agent proposes tags to add or remove, each with a reason, against the body
  and tags it read (`agdev core catalog tags propose`). A proposal is kept outside Git
  (`<area>/.local/catalog-proposals/`) and changes nothing. The owner ticks the changes to accept
  (one commit in the owner's name, its message naming the proposal and the proposer) or dismisses
  it. A proposal made before the braindump or its tags changed is **stale**: shown, never applied.

### Attachments (attach_to_braindump p1)

A braindump may hold **files beside its text**: a photo, a recording, a video, a text file. They
are stored as their bytes in the braindump's own folder, so Gitea and an ordinary checkout show
them, and the text links to them with a standard relative link.

```text
braindumps/episodes/calm-mornings/
  braindump.md          # … the window at 6 am ([sketch.png](./sketch.png)) …
  metadata.yaml         # attachments: [sketch.png, notes.txt]
  sketch.png
  notes.txt
  scratch.txt           # not listed: the owner's, as before
```

```yaml
schema: ag.braindump-metadata.v1
tags: [desire]
attachments: [sketch.png, notes.txt]
```

- **The list decides.** A file is an attachment when `metadata.yaml` `attachments` names it. Every
  other file of the folder stays the owner's and is not read, as before; folders below it are
  other braindumps, and each nested braindump lists its own files. The same layout can be written
  directly in Git: add the file and its name to the list.
- **A name** is one filename (NFC, trimmed): no `/` or `\`, not hidden (`.x`), no control
  character, at most 200 bytes, and not a file the catalog keeps itself (`braindump.md`,
  `review.md`, `metadata.yaml`, `README.md`, `.gitkeep`, compared without case). Japanese names
  and spaces are fine. A name that breaks this is left out of the list with a note
  (`metadata.problem`). Adding a file whose name is already an entry of the folder (a file or a
  folder) is refused.
- **Only regular files.** A listed name that is a symbolic link or a folder is not read; a listed
  file that is not there (removed by a Git edit) is still shown, by its name, as missing.
- **Tags and attachments are kept together.** Setting tags keeps the list; changing the list keeps
  the tags and any other key of the file.
- **Limits** (`shared/catalog.ts`): 64 files per braindump, 32 MiB per file.
- **Publication.** An attachment is published only when `publication/github.toml` selects it, as
  any file ([[file]], or a [[tree]] of the folder: *Add to the public list* takes the folder's own
  files, attachments included). A `never-publish` tag rule covers the braindump's registered
  attachments too: `agdev core catalog publication check` and the publication tool refuse each one that
  is selected, alone or by a tree. A selected braindump whose text links to one of its attachments
  that is not selected is reported (`omitted` in the check, a `notice` from the tool), not refused:
  the owner decides whether to include it.
- **Writing them.** Files reach the catalog through the draft of the text (*Drafts*): each file
  added to a draft is staged beside it, outside Git (`<draft>/files/<sha256>`), and recorded in the
  draft's revision with its name, size and hash; taking one off is a new revision too, so a
  reload, a removal and a retry keep the chosen set. A draft of a change (*Edit*) starts with the
  braindump's own files and the list as it was read (`ofAttachments`). Registering writes the body,
  `metadata.yaml` and the newly added files in **one commit** in the owner's name; a file taken off
  an edit is removed from the folder. Under the catalog's lock the writer refuses a new file whose
  name is already an entry of the folder (409 `attachment-taken`) and an edit whose braindump's
  attachments changed since they were read (409 `changed`); a refused registration leaves the
  draft as it was. The receipt names every file with its hash, and a retry checks them against the
  recovered commit before the draft is marked registered. An edit that changes only the files is a
  change too. Removing the draft removes its staged files.
- **On the Catalog page.** *Attach files…* under the field (or dropping files on it) adds them to
  the text being written, for a new braindump and for *Edit* alike. They are listed under the text
  with a small preview: an image, the browser's audio or video controls, the first lines of a text;
  any other file by its name with a download link. **Insert reference** writes a standard relative
  link at the cursor (selected words become its label) and the text is saved as usual:
  `sketch.png` gives `[sketch.png](./sketch.png)`; `メモ [1] (案).txt` gives
  `[メモ \[1\] (案).txt](./%E3%83%A1%E3%83%A2%20%5B1%5D%20%28%E6%A1%88%29.txt)` (the target
  percent-encoded, brackets in the label escaped), which the page and Gitea both follow. Adding a
  file writes nothing in the text: the wording is the author's. An opened card lists its
  attachments the same way, previews read when it is opened; a link in its text or review to one
  of them opens the file at the revision the card shows (`?at=<commit>`), and Gitea follows the
  same relative link in its own view.
- `GET api/catalog/braindumps/<path>` and every listing carry `attachments`: `{name, path, kind,
  present, size?, problem?}` (`kind`: image, audio, video, text or other, by extension). `wfe
  catalog braindump show` prints them.

### Drafts (p6 ex1)

A **draft** is the owner's text before it is a braindump: written freely, without choosing a path,
kept **outside Git**, and registered in the catalog only when the owner chooses.

- **Where**: the folder `catalog.json` `drafts` names, prepared with `agdev core catalog draft use
  shared://<share>/<folder>/` (or an absolute folder); without it `<area>/.local/catalog-drafts/`.
  The folder holds a marker naming the catalog. A share that is not mounted, a missing folder or
  a missing marker makes drafts **unavailable** (503); nothing is written elsewhere, and the page
  keeps what was typed. agdev-a keeps them in `shared://agshare/catalog-drafts/`.
- **What a draft is not**: a ground, a citation, an entry of the index, something reviewed or
  published. A draft's tags are its own until registration.
- **Saving**: each save is a new revision (an integer) with the text's sha256, written atomically;
  a save names the revision it was made on and is refused when someone saved after it. The page
  saves as one types and says *Saving…*, *Saved, revision n*, or *Not saved: why* — the text stays
  in the editor, and this browser also keeps a copy of text that never reached the service.
- **Asking**: *Ask* freezes the saved revision and queues the summoner's workflow `ask` on the
  area's local worker (where the draft can be read); see *Asking (p7)*. The answer is kept beside
  the draft, labelled with the revision it read; an answer on an older revision says so. Nothing
  is registered by asking.
- **Registering**: the path is optional (p6 ex2): without one the service gives it as in *Writing a
  braindump*. A draft made with `of: <path>` and `ofBase: <commit>` (the page's *Edit*, `draft new
  --of`) is a change of that braindump: registering it is an edit against that commit, with the
  same receipt and trailer; a braindump changed meanwhile answers 409 `changed`. The page's main
  button is `POST api/catalog/drafts/<id>/put`: save, then register, in one call.
  Detail's *Register…*: choose a path, preview (the text, tags, problems, a warning when the path was a
  braindump that is now archived), register. It is one catalog commit of `braindump.md` and
  `metadata.yaml`, in the owner's name, of exactly the previewed revision. A taken path is refused
  and the draft is unchanged; an archived path needs a confirmation that it is the same braindump.
  The draft records a receipt before the commit and is marked registered only after the commit is
  read back; a retry after an unknown result finds the earlier commit (its `Draft-Registration`
  trailer) before making one. Registering publishes nothing, maps no project and writes no
  preference. The draft and its advice stay until the owner removes them.
- **Records and retention**: the draft, its snapshots and advice are files in the draft folder.
  The advice run's request, node outcomes and run folder (committed to the summoner's repository)
  hold ids, hashes and counts only. The model harness's session log on the executing host does
  keep what the agent read and wrote; it is outside Git, and it is a record of the text.
- **Limits**: advice runs only on the local worker; with drafts on a share another host could
  read, a remote worker still does not read them. Drafts have no history beyond their snapshots
  for advice; removal is final.

### Asking (p7)

The field has a second button, **Ask**. **The button decides what the text is; the service never
guesses**: *Put it in the catalog* makes the text a braindump; *Ask* gives it to the summoner to
read and answer, and nothing of it enters the catalog. The text may be an unfinished braindump
(the answer is advice on it: ambiguities, related braindumps, possible projects, your
conventions), an instruction ("suggest the links", "rename this braindump", "make my tag
conventions rules") or a question. A text that holds a wish and an instruction is put and asked
in two steps.

The summoner's workflow `ask` answers in words and may propose **at most a few actions from a
fixed list**, each one line under the answer with **Do it** and **No**:

| Action (`do`) | **Do it** carries out |
| --- | --- |
| `suggest-links` | asks the summoner to suggest links for the whole catalog (*Links*) |
| `review` (one braindump, or those that are due), `index` | the request the buttons of Detail make |
| `tags` | tags of one braindump in one commit in your name, or of the asked text; its line is **OK** / **No** |
| `rename`, `archive` | *Renaming*, *Archiving*, of the one braindump named |
| `use-text` | the summoner's rewritten text becomes your text in the field; nothing is put in |
| `adopt-rule`, `retire-rule` | *Rules* |
| `hand-over` | a request to the workflow `freework` of the project that holds the `facilitation` role, with your text as the request |

Nothing is done before the click, and the service carries the action out, not the run. An action
the writer refuses (a path taken meanwhile) says why on its line and can be tried again. What
fits none of the actions is answered in words only. No action removes a braindump, writes a plan
entry's `source`, `commit` or `roles`, summons or retires a project, or publishes. The hand-over
is the way out for everything that is not about the catalog, and **the one action that puts the
text into Git** (the request of that run): its line says so.

**What stays outside Git**: the asked text and the answer, beside the draft in the drafts folder
(`<draft>/advice/<ask>.json`, `ag.catalog-ask.v1`: the kind the summoner read the text as, its
words, each action with its state). The run's request names the draft and the ask by id; its
record has ids and counts only. The summoner does not read `braindumps/archive/`.

Under the field, after *Unfinished*: **Asked**, one line per asked text with the state of its
answer and of its actions, until you press **Dismiss**. A text the summoner read as an
instruction or a question is listed there and not under *Unfinished*, and dismissing its last
answer removes the text; an unfinished braindump that was asked about stays in *Unfinished*.
Without a summoner here Ask says so and nothing is recorded.

### Links (p7)

A **link** is one item of a `because`: this braindump is a ground of that project. Links are
suggested by the summoner and agreed by the owner; nothing else writes them but a person editing
the plan (and `propose`, when it adds a project).

1. Write braindumps. The *Braindumps* list then starts with *N braindumps have no suggested links
   yet:* **Suggest links (N)** (or ask for it in the field). The request covers the whole catalog,
   also while a tag filter shows only some cards. Detail keeps **Suggest links again** there, with
   the last suggestion's commit, run and counts, after every link has been answered.
2. The summoner's workflow `ground` reads the whole catalog at one commit and, for every project
   of this installation's plan and of `projects.yaml`, suggests the braindumps that ground it,
   each with the sentences of the braindump that say so; links that exist and that it would drop,
   with why; what no project serves; which projects have no ground. It adds and removes no
   project, writes no plan and does not read `braindumps/archive/`. Its only write is `wfe
   catalog links suggest`, kept outside Git (`<area>/.local/catalog-links.json`) with the commit
   it read; a newer suggestion replaces it. A quote that is not in the braindump at that commit
   refuses the suggestion.
3. The suggestion waits on the Catalog page as one item (*N suggested links*; optional unless an agent bound an item as
   required — ensure_notification p2, [person-requests.md](person-requests.md#required-decisions-on-catalog-items-ensure_notification-p2)): one line per
   link, *add* or *remove*, with the braindump, the project, the quoted sentence and the reason,
   **OK** and **No**; with two or more additions, **OK to all N additions**. One click is one commit in your
   name, writing `because` in the plan and, where the project is listed there, in `projects.yaml`
   (the plan's `grounds` becomes the commit it was written on). A link whose braindump or project
   is gone by then is dropped, not written. *OK to all* is every suggested addition; a suggested
   removal is answered on its own line. The item leaves *Waiting for you* with its last answer.
   An agreed link is seen as the project's chip on the braindump's card, in the project page's
   *Why this project exists* and in Detail's projects table.
4. The follow-up then asks for the review of the braindumps whose links changed (a review reads
   the projects its braindump grounds), then for the index.

Links are suggested when you ask, not by themselves. "No project serves this" is one line on the
braindump's card; a project without a ground stays in Detail's table. Creating a project for a
wish is `propose` (reachable by the hand-over), or the summoner's `create`, with or without a braindump.

### Rules (p7)

What stays local and what is published follows the five principles of *What stays local, what is published* in the core's docs/external-publication.md; this section does not restate them.

Tags ask for nothing by themselves. A **rule** makes one of your own tag conventions binding: it
is adopted **by the owner, from a sentence the owner wrote** in a braindump tagged `mybraindump`.
Reading a convention never activates anything, yours or an imported one.

`rules.yaml` at the catalog's root:

```yaml
schema: ag.catalog-rules.v1
rules:
  - id: private-never-publish          # <tag>-<follows>
    tag: private
    follows: never-publish             # or suggest-publish
    source: {braindump: mybraindump, commit: <40 hex>, sentence: "…"}
    adopted: {by: <who>, at: <time>}
```

Two things can follow from a tag, no more:

- **`never-publish`**: the public file list cannot select the braindump or its review. `wfe
  catalog publication check` (and `status`) refuses a selection that holds either, naming the
  rule and its source, and reports every other selected file that names the braindump by its path
  or title (the index, another review) for you to read. `agdev-external-publish` refuses to build
  such a candidate by the same reading of `rules.yaml` at the pinned revision (it needs PyYAML for
  a catalog that has rules; a repository without `rules.yaml` is published as before). Adopting
  the rule does not erase what was public before.
- **`suggest-publish`**: a braindump so tagged and not in the public list shows **Add to the
  public list**, which appends its folder as a `[[tree]]` to `publication/github.toml` in one
  commit (`agdev core catalog publication add <path>`). Nothing is pushed by it: publishing stays your
  act with the publication tool.

A braindump with both tags: `never-publish` wins and its card says so. With neither: nothing
follows. Other tags have a meaning, not a consequence.

**Adopting**: ask once in the field (for example "make my tag conventions rules"); the summoner
reads the `mybraindump` braindumps and proposes each rule as an action naming the braindump, its
commit and the sentence; **Do it** writes it in your name. Or `agdev core catalog rules adopt`. The
service refuses a rule whose braindump is not tagged `mybraindump` or whose sentence is not in
its text at that commit. **A changed source**: when the source braindump changes after the
adoption, the rule stays in force and is marked *its source changed*; asking again proposes what
to adopt again, change or retire. Disclosure is never widened without a click. Simple shows a
rule only where it acts (a card kept private, a card suggested for the public list) and in an
answer that proposes one; the adopted rules with their sources and **Retire** are in Detail.

#### Rules on projects, and the default licence (p8)

What a braindump **states about a project's disclosure** becomes a rule the same way, from a
sentence of any braindump (not only `mybraindump`): `rules.yaml` is `ag.catalog-rules.v2` (v1 is
still read) and holds two more kinds.

```yaml
  - id: project-example-never-publish     # project-<project>-<follows>
    project: example
    follows: never-publish                # or publish
    source: {braindump: private_projects, commit: <40 hex>, sentence: "…"}
    adopted: {by: <who>, at: <time>}
  - id: default-licence
    follows: default-licence
    licence: CC0-1.0                      # an SPDX id
    share: never                          # the owner's own preference: never part of an imported style
    source: {braindump: note-20261117-2, commit: <40 hex>, sentence: "…"}
    adopted: {by: <who>, at: <time>}
```

- **`never-publish` on a project**: no tool of this installation publishes it.
  `agdev-external-publish` refuses `build`, `stage` and `push` for the project's workspace (code
  `rule`, naming the rule and its sentence), and the publisher declines a request for it in
  `scope`. Retiring the rule does not publish anything; adopting it does not withdraw what was
  public before (the page says so).
- **`publish` on a project**: the project is *to be published*; the Catalog page offers **Ask the
  publisher**, and the request names the rule as the owner's authorization for a new public
  repository `github.com/<owner>/pj-<id>`. What is worth publishing stays the publisher's
  judgment.
- **`default-licence`**: the licence of a project's first publication. The publisher uses it and
  asks only where the candidate holds another's material or the project states another licence.
  Existing public repositories keep theirs. `share: never`: a style import never shows or
  proposes it.
- **`share: never` on any rule** (improve_publish p1): the rule stays in this installation; it is
  neither published nor offered by a style import. `agdev core catalog rules share <id> never|default`
  sets or removes it (one commit); the default licence is always `never`. Nothing forces a rule
  public.

#### Rules on run records, workflows and episodes (improve_publish p2)

What a braindump states about a **kind of content** of a project is a fourth kind of rule, from a
sentence of any braindump:

```yaml
  - id: runs-suggest-publish              # <content>[-<project>]-<follows>
    content: runs                         # runs | workflows | episodes
    project: gimmickimg                   # optional: this project only
    follows: suggest-publish              # or never-publish
    source: {braindump: agdev_philosophy/p4, commit: <40 hex>, sentence: "…"}
    adopted: {by: <who>, at: <time>}
```

- **`suggest-publish`**: the sentence is the criterion the publisher reads when it judges a
  project's runs (`agdev core catalog disclosure runs <project>`). It selects nothing: each run the
  publisher proposes is published only after the owner's or Omni's answer on the list.
- **`never-publish`**: the publication tool refuses a contract that selects that content (code
  `rule`).
- A rule for one project decides over a general one; between equals `never-publish` wins.
- **Without a rule, run records and episodes stay local**: the publisher proposes none and the tool
  refuses to select them. Workflows follow their project (the publisher's guide); a `workflows`
  rule exists only when the owner states something about workflows.
- The `ground` run proposes them with the links, each with its sentence; a statement about one
  project's runs is a rule for that project. A proposed `never-publish` already refuses; a proposed
  `suggest-publish` does nothing until **OK**. `agdev core catalog rules adopt --content runs [--project
  <id>] --follows suggest-publish|never-publish …` adopts one directly.
- Public form, as for every rule: public when its braindump is in the public list and it is not
  `share: never`; a rule naming a project kept private never is.

`agdev core catalog disclosure` prints, after the projects, the statements on content in force and those
waiting for **OK**.

**One `rules.yaml`, published as its public part.** The file on Gitea holds every rule, private
and public, and is the only one the installation enforces. When it is in the public list, the
publication tool publishes it in a derived form: the rules whose braindump the list selects, that
are not `never-publish` on a project and not `share: never`, without `source.commit`, with
`adopted.by` the public account. It is selected as one plain `[[file]]`; nobody edits or trims it.
`agdev core catalog publication status` (and `check`) prints a `rules` line: which rules are public, and
for each other one why not.

**Proposed by the summoner, answered by the owner.** The `ground` run (*Links*) also reads what
each braindump states about each project — *stated private*, *stated public*, or nothing, each
with its sentence; a tag on a braindump is not a statement about the projects it names — and the
default licence, and proposes them with the links. They wait under **Waiting for you** with **OK**
(adopt the rule, one commit) and **No**. A **proposed `never-publish` already refuses**: from the
proposal on, the tool refuses the project until the owner answers **No**. A proposed `publish`
does nothing until **OK**. Disclosure is never widened by a reading. Both stated for one project:
private wins, and the line says so.

**What was answered is not asked again.** A statement whose rule is in `rules.yaml` already (same
project or content and the same `follows`; the same default licence), with the rule's sentence still
in its braindump, is left out of a new suggestion and counted (`adopted`); an open statement that
became a rule meanwhile is closed as agreed when the suggestion is next read. A rule whose sentence
is gone from its braindump may be proposed again from a new one. What the owner declined (a
statement, the licence, a link) stays declined in the next suggestion while the braindump it was
read from has the same text.

`agdev core catalog disclosure [<project>]` prints per project *private*, *to be published*, *public*
(with its repositories, from the workspace's publication journal), *public without a statement*
or *not stated*, the statement that decides and the default licence; `--json` is what the
publisher reads. `agdev core catalog disclosure agree|decline (<n> | licence) --suggestion <id>` answers a proposal of
the suggestion shown (another suggestion is refused with a reload path).

### Reviews

A review is free text about a braindump: what became real, where, and what
did not. It is `review.md` beside the braindump. It has no score, no state
field and no required structure.

- One commit per change; the Git author is the writer.
- "The braindump changed after its review" is derived from Git: the
  braindump's last content change is newer than the review's. It is shown as a
  note. Nothing inside `review.md` is needed for it. A commit that only moves
  a file does not count as a change of what it says.
- Removing a braindump removes its review with it.

### Archiving

A braindump that is no longer what the owner wants to stand on is
**archived**, not deleted (user_catalog p6): `agdev core catalog braindump archive
<path>`, or **Archive** on its card. `--all` archives every braindump, to
clear a catalog in order before writing it again; that is a command only.

- **What moves.** `braindump.md` and `review.md` go from
  `braindumps/episodes/<path>/` to `braindumps/archive/<date>/<path>/` (the
  service's local date), with `metadata.yaml` and the registered attachments it lists
  (attach_to_braindump p1; as their bytes; the README links them). A second archive on the same day adds to the same
  folder; a path already there, holding any of these files, gets a numbered folder (`<path>.2`), never an
  overwrite. Other files of the episode folder are the owner's and stay. The dry run names
  exactly the files the archive moves; a listed attachment that is missing is a warning.
- **What it is afterwards.** No braindump: it grounds nothing, is not
  reviewed, not listed for the index, not offered for citing, and not
  validated. It stays readable in the repository's tree. `GET api/catalog` and
  `agdev core catalog status` list the archive folders with their counts and links
  (`archived`); the page shows them at the end of *Braindumps* in Detail.
- **`because` is emptied of it, not rewritten.** The same commit takes the
  braindump out of every `because` in `summonplans/*.yaml` and in
  `projects.yaml`, keeping the files' comments and order. A list left empty
  is `because: []`, "no ground". No ground is written in its place; the
  agents of such a project are told that it has no ground here.
- **A binding is removed with it** (bind_braindump_to_projects p1). The same commit takes the
  braindump out of every `bound` of the plans; the README lists the project and the note of
  each, and the commit message names the projects. Their agents are no longer given it. A binding
  to every project of a plan (p2) is removed the same way and listed as "every project of the plan".
- **The mapping is kept.** `braindumps/archive/<date>/README.md` lists each
  archived braindump with its title, its last commit, its review, and the
  projects that named it, per plan and in `projects.yaml`. `--note` is
  written there and in the commit message.
- **One commit, and a tag before it.** The move, the README and the `because`
  changes are one commit, so that no commit of the catalog has a `because`
  that points at nothing. The tag `archive/<date>` (then `archive/<date>.2`,
  …) is set on its parent: the last state with the braindumps in place.
- **What was cited stays as it was.** Citation records are not edited. A
  message or a run that cited an archived braindump keeps the text at its
  pinned commit; where the citation is shown it says *removed*. A new
  braindump at the same path would be listed as cited by those, so a path is
  reused only when the same braindump is meant.
- **Not done by it.** The index is not rewritten (it is shown as older than
  the catalog; ask for it again). A `[[tree]]` of `publication/github.toml`
  that names the folder is reported and left to the owner.

`agdev core catalog braindump remove` is for a braindump that should not be in the
tree at all; it stays only in the history, and is refused while a plan names
it, in a `because` or in a `bound`. Its review, metadata and registered attachments are removed
with it; unlisted files and folders below it stay.

### Renaming (p6 ex2)

`agdev core catalog braindump move <path> <new path> --author <who>` (*Rename…* in Detail) is one commit:
the files directly in the braindump's folder move byte for byte (`braindump.md`, `review.md`, `metadata.yaml`,
its attachments, any other file there; folders below it are other braindumps and stay), and every `because` naming
it in `summonplans/*.yaml` and `projects.yaml` names the new path, as does every `bound` item of a
plan (its note is kept). A new path that holds a file,
or that an archived braindump held (unless `--reuse-archived`), is refused. What cited the old
path shows it removed, as after an archive; the follow-up rewrites the index.

### Challenges

The owner's challenges are in the catalog, under `challenges/<id>/`, in the
layout and with the contract of [challenges.md](challenges.md): `wfe
challenge`, `api/challenges` and the challenge pages are unchanged, and
`<area>/challenges.json` names the catalog as the challenge repository (`wfe
catalog init` writes it when the area has none). Every installation of one
owner on a cluster names that owner's catalog; a second user would have their
own, and sharing challenges between users is not built.

Failure records — problems with how the work went, written mostly by agents
as they meet them — are challenges tagged `failure`
([challenges.md](challenges.md#failure-records)); they are kept beside the
braindumps in the same catalog and carried into a conversation the same way.

Two writers push to the repository: the catalog's (`server/catalog.ts`,
braindumps, reviews, plans, the index) and the challenge writer
(`server/challenges.ts`, through its journal). Each starts again from the new
head when its push is refused; neither force-pushes. A challenge attached to
a message or a run is pinned as `{id, commit}`, so the commits that hold
challenges are never rewritten. Evidence files (images, audio, video) stay in
Git; the published part leaves files out with `exclude`.

When `challenges.json` lists `mirrors`, the whole catalog is copied there:
after a challenge publication and after a catalog commit.

### The index: `challenges.md`

`challenges.md` at the root is the index of what is not yet real: for each
such thing its kind (braindump or challenge), a link, and one or two lines on
what is missing. A braindump with no review is listed as not reviewed, not
judged.

- **An agent writes it, not a parser.** Reviews are free text, so "not yet
  real" is a reading. The summoner's workflow `index` reads every braindump
  with its review and every challenge whose state is not `resolved` or
  `withdrawn`, and rewrites the file whole with `agdev core catalog index put`, as
  its own author. Its first line says which catalog commit was read.
- **The core stores and shows it and reads nothing from it.** It is not a
  second place to keep state: a challenge's state is in its `summary.md`, a
  braindump's in its review.
- **"Changed since the index"** is derived from Git: the newest commit under
  `braindumps/episodes/` or under `challenges/` is newer than the index's last change.
  A commit that only moves files does not count. It is shown as a note; the
  index is rewritten by the follow-up after a braindump is put in, changed,
  renamed, archived or removed (p6 ex2), or on request (`agdev core catalog index
  request`, **Refresh the index** in Detail).

### Who keeps reviews and the index

No project owned the catalog's upkeep; the **summoner** does, because it is
the one project every installation has and it already reads the braindumps.
Its workflows `review` (one named braindump, or every braindump with no
review or changed after its review) and `index` are requested with `wfe
catalog review request [<path>]` and `agdev core catalog index request`, or from the
Catalog page. Both write through `agdev core catalog`, as `summoner-agent`. Without
a summoner the requests are refused with the reason; a person can still write
either by hand.

### The follow-up (p6 ex2)

After a braindump is put in or changed (the field, `braindump add` / `edit`, a draft's
registration), the service asks the summoner by itself: the **review** of that braindump, then the
**index** once no review is waiting or open. A rename, an archive and a removal ask for the index
only. The requests are the ones the buttons make, in the name of the person who made the change,
and one open request per review or index holds (asking again returns the open run).

- **One round per two minutes**: a round starts two minutes after the first change noted since the
  last one; later changes join it. A change while its run is open starts the next round when the
  run ends.
- **When it is not done**: a run that ends (completed, cancelled, stopped) without a review newer
  than the braindump is asked once more; after that the card says *not reviewed* and why. A request
  that is refused (no summoner here, the queue refuses) is not retried. *Ask for a review* and
  *Refresh the index* in Detail remain; a later change starts over.
- **Where it is**: `<area>/.local/catalog-followup.json` (paths, names and runs; no text), written
  by the writers wherever they run on this host, acted on by the WFE service every 15 s. `GET
  api/catalog` carries it as `followUp`; the card links the run, which is an ordinary run of the
  summoner, seen and cancelled on its page.
- **Done** means the review is newer than the braindump and its operating guidance was read at the
  braindump's present revision (use_braindump_more p2); an owner's answer to a guidance question
  asks for the review again.
- **Off**: `"followUp": false` in `<area>/catalog.json`. Nothing is noted, nothing is asked; the
  buttons work as before. (`WFE_NO_CATALOG_FOLLOWUP=1` keeps a service's loop off.)

### Preferences

`preferences/<name>.md` holds the owner's standing preferences: how they want
work done in every project (the language of documents, what a report starts
with, how a result is handed over). Free Markdown, one file per subject;
`<name>` follows the pattern of a braindump path segment. No front matter and
no manager field: the Git author is the writer.

- **Every file is given whole to every run and every authoring session**, as
  a system-scope context source `system/preference/<name>` whose provenance is
  the catalog repository, the path and the commit of the file's last change
  ([context.md](context.md)). A change is used from the next attempt. An
  installation without a catalog has no such sources; a catalog that cannot
  be read is noted and never stops an attempt.
- **What belongs where.** A preference says *how* the owner wants work done.
  A braindump says *what* is wanted and why. Facts about hosts (addresses,
  what runs where) are in neither: they stay in the system context's local
  blocks, which are not in Git.
- **Who writes.** The owner, on the Catalog page or with `agdev core catalog
  preference put`. An agent may write one as its own author, and only what
  the owner said or confirmed (a lesson the owner agreed to, a correction the
  owner gave); it says in the commit message where the owner said it.
- **Publication** is the owner's choice, by the same file list as braindumps
  (`[[tree]]` for `preferences`). Nothing publishes them by default.

A braindump that says how one particular decision is to be made (for example,
which machines suit a job, or how its result is checked) is **operating guidance**. It is given
to the agents that make that decision, and not to every run (use_braindump_more p1, p2,
[context.md](context.md#operating-guidance-use_braindump_more-p1-p2)). Nothing has to be written
for it beyond the braindump:

- The summoner's review reads each braindump it reviews and says whether it is guidance. When it
  is, the review names the passage, the deciding project and workflow, and when the decision is
  made.
- The braindump's card shows this under **Operating guidance**: the agents it is given to, for
  which decision, the review's question if it had one, and the history. Answer the question there,
  give it to the proposed agents, correct the recipients, or say *Not guidance*.
- An edit is read again by the follow-up's review. A rename keeps the assignment, and an archive or
  a removal withdraws it.
- The assignment is local to the installation (`guidance.json`, not in Git).

### Workflow node templates (bd-to-wfnode p1)

The activities the owner expects as distinct workflow steps ([node-catalog.md](node-catalog.md))
can live in the catalog, as `node-catalog.json` at its root, beside the braindumps that ground
them. An installation opts in with `"nodes": "catalog"` in `catalog.json` (`agdev core nodes import`
moves the area's file and switches it). From then on:

- **One authority.** The User nodes screen, `agdev core nodes`, the editor's palette, run creation and
  delegation read and write that file, every change one commit. Core owns the node types,
  validation, instantiation and execution; a workflow owns each node made from a template.
- **Grounds.** A template revision may name the braindump passages it was adopted from
  (`grounds`). A manual edit after an adoption is a new revision with no grounds, shown as
  *edited by hand*.
- **Proposals from braindumps.** The summoner's review reads each braindump it reviews against
  the templates (`agdev core catalog nodes show <path>`). When the text expresses an expectation about an
  identifiable workflow step, it proposes a revision of the matching template, a new template, a
  link of the passage as the present revision's grounds, or a retirement, each with the supporting
  passage (`agdev core catalog nodes propose`). A braindump about a project usually has none.
- **On the card.** The braindump's card shows **Workflow nodes**: each proposal with the type,
  the designer's expectation, the executor's description, the passage and, for a revision, the
  change from the present definition. *Adopt* commits the definition and its grounds together.
  *Decline* leaves the catalog as it is. Adoption compares the braindump's revision and the
  template's revision the proposal was made against. A stale proposal is shown and refused, and a
  repeated adoption is applied once.
- **Later changes of the braindump.** An edit leaves the adopted revisions and their grounds as
  they are. It marks the relation *for review*, and the next review may propose a replacement or a
  retirement. A rename moves the grounds to the new path, and an archive or a removal marks them
  withdrawn.
- **Where things live.**
  - Proposals and their excerpts are kept locally (`<area>/.local/node-proposals.json`), never
    in Git.
  - Run snapshots and workflow files carry only the portable template content.
  - The file is not in the published selection unless the owner lists it.

Until user_catalog p3 these were two local system blocks (`developer`,
`developer-preferences`). On an installation with a catalog the block store
refuses to create blocks with those ids and points here.

### `ag.mycatalog.v1`

```yaml
schema: ag.mycatalog.v1
owner: developer
title: "developer's catalog"
```

### `ag.summonplan.v1`

```yaml
schema: ag.summonplan.v1
name: my-plan                       # = the file name
intent: "one line on what this set of projects is for"
grounds: <commit of the catalog the plan was written against>
# cluster: <url of the cluster's catalog>   # with cluster: grounds (a child, below)
bound:                              # optional: what the owner set on every project of the plan
  - braindump: braindumps/episodes/project_dev_styles/braindump.md
    note: "Unless a project has a binding of its own, the standard development style applies."
entries:
  - project: warden                 # the managed project id
    source: http://gitea.example/<owner>/pj-warden.git   # any Git URL
    commit: <sha>                   # exact revision (40 hex)
    because: [braindumps/episodes/nondeterministic-recovery/braindump.md]
    bound:                          # optional: what the owner set on the project for its agents to follow
      - braindump: braindumps/episodes/project_dev_styles/braindump.md
        note: "This project follows the standard development style."
    roles: {recovery: recover, coordination: coordinate}
    state: adopted
    note: optional free text
```

| Field | Meaning | Checked |
| --- | --- | --- |
| `grounds` | The catalog commit whose braindumps the plan was derived from. Braindumps may change afterwards; the plan still says which wording it followed. With `cluster`, the cluster catalog's commit. | 40 hex; missing = warning |
| `cluster` | Optional (cluster_building p1): the URL of the cluster's catalog the plan's `cluster:` grounds name. | required when a `because` names `cluster:…`; another URL than catalog.json's is a warning |
| `bound` (of the plan) | Optional (bind_braindump_to_projects p2): braindumps the owner bound to **every project of the plan**, each `{braindump, note}` as an entry's `bound`. An entry's own binding of the same braindump replaces it for that project. See *Binding a braindump to a project*. | as an entry's `bound` |
| `project` | The project id. | id pattern, unique in the plan |
| `source` | Where the project comes from: any Git URL. | http(s)/ssh/git/file URL, `user@host:path` or an absolute path |
| `commit` | The exact revision `agdev core summon apply` acquires ([summon.md](summon.md)); for `created`, the project's first commit. | 40 hex; missing is an error for `summoned` and `created`, a warning for `adopted` |
| `because` | The braindumps that ground the entry. `[]` is allowed and shown as "no ground". Do not invent a ground to fill the field. | each `braindumps/episodes/<path>/braindump.md`, present in the repository, or `cluster:braindumps/episodes/<path>/braindump.md`, present in the cluster's catalog (an installation that reads none refuses it) |
| `bound` | Optional (bind_braindump_to_projects p1): braindumps the owner bound to the project in this installation, each `{braindump, note}`. `braindump` is written as a `because` item; `note` is the owner's own sentence on how the braindump applies to this project, and may be empty. See *Binding a braindump to a project*. | each braindump as for `because`; one bound twice in an entry is an error; a note of at most 1000 characters |
| `roles` | Roles of the core this project fills (below). | known names, value shape, each role filled once |
| `state` | `adopted`: already present, described after the fact, never fetched. `summoned`: to be obtained from `source` at `commit`. `created`: made in this installation (`agdev core summon create`), never fetched; `source` is its root repository here. | one of the three |

#### Roles

The core assumes these are filled. `agdev core summon apply` records who fills them in
`<area>/roles.json` and derives the configuration keys each owns; what a project
must provide for a role, and what happens while one is not filled, is in
[summon.md](summon.md).

| Role | Value | What the core asks of it | Filled by (one installation's choice) |
| --- | --- | --- | --- |
| `recovery` | workflow | recovers runs the observer finds stuck or failed | warden `recover` (`submitters.json`, observer) |
| `coordination` | workflow | coordinates runs across workers and projects | warden `coordinate` (`workers.json` `coordination`) |
| `facilitation` | workflow | conducts facilitated conversations | ponderer `conduct` (`conversations.json` `facilitator`) |
| `conversation-archive` | `true` | holds archived conversations | ponderer (`conversations.json` `archive`) |
| `conversation-page` | `true` | serves the conversation page (`/hangout/`) | aghangout |
| `dialogue-renderer` | `true` | renders character dialogue lines | aghangout (`conversations.json` `dialogue.renderer`) |
| `editor-page` | `true` | serves the workflow editor page and its embeddable graph (`/wfe/`) | agdevgui (`<area>/editor-page`) |
| `workbench-page` | `true` | serves the page where a person works in the tools of every project | ourway (its project service `workbench`) |

### `ag.projects.v1`

`projects.yaml`: the projects this user shares, for a summoner to choose from. An entry has a plan
entry's shape without `state`: whoever writes a plan from it copies `project`, `source`, `commit`
and `roles`, and writes `because` from their own braindumps.

```yaml
schema: ag.projects.v1
owner: iwaag
projects:
  - project: ponderer
    source: https://github.com/iwaag/pj-ponderer.git
    commit: <sha>            # optional: a recommended revision
    description: "orchestration: …"
    roles: {facilitation: conduct, conversation-archive: true}   # optional: the core roles it can fill
    because: []              # optional: braindumps of this catalog behind it (they may stay private)
```

`roles` is checked like a plan's (known names, value shape), except that two entries may offer the
same role: choosing between them is the plan's work.

## The published part

What stays local and what is published follows the five principles of *What stays local, what is published* in the core's docs/external-publication.md; this part does not restate them. The catalog on Gitea is the one the installation acts on;
the public `<github user>/mycatalog` is its derivative.

Publication is the owner's choice. The repository always stays on the
cluster's Gitea. A copy on GitHub, if any, is made with the external
publication tools (docs/external-publication.md in the core), under the same
fixed name: `<github user>/mycatalog`. A summoner looks there for a user's
shared projects. What is public is what `publication/github.toml` lists;
everything else is private.

**What is public is chosen per braindump and per challenge.** The owner adds
one `[[tree]]` per folder to the file list:

```toml
[[tree]]                                   # a braindump with its review
public = "braindumps/episodes/summoning"
from = "source:braindumps/episodes/summoning"

[[tree]]                                   # a challenge without its evidence files
public = "challenges/ch-0004"
from = "source:challenges/ch-0004"
exclude = ["*.png", "*.mp4", "*.wav"]
```

`agdev core catalog publication status` shows the public paths the list selects,
grouped as braindumps, reviews, challenges and the rest, and the last public
commit (from the journal of the folder the catalog is published from: `wfe
catalog publication use <folder>` records it in `catalog.json`). The Catalog
page marks each braindump and challenge **published** or **internal** from
the same reading. Before a push the publication tool shows the candidate and
runs the forbidden-word check and the search for the names of private
projects; the publisher still reads every file. When the owner adopted rules (*Rules*),
`agdev core catalog publication check [--source <folder>]` says what they make of
the selection and exits 1 on a refusal, and the publication tool refuses a
candidate that holds a braindump a `never-publish` rule covers.

**What the check reads (p8).** Beside the tag rules: a selected `projects.yaml` whose `because`
names a braindump a tag rule keeps private is **refused** (an item whose braindump is merely not
public stays: it says that grounds exist). Every selected file that names a project kept private
is **refused** by the publication tool (improve_publish p1; `refused … names project` lines) unless
the contract has an `[[allow]]` for it with `found = "private:<id>"` and why the public text needs
the name (`project … kept by [[allow]]` lines); `check` exits 1 on a name not allowed. What tells
more than the name (what the project is, its state, its runs, its files) is removed or generalized
by the owning agent, never allowed. Braindumps no tag rule covers are listed as
*not decided*: they stay internal. `rules.yaml` joins the public list with the first braindump
tagged `mybraindump` (`agdev core catalog publication add rules.yaml` adds it alone): it is what makes
the conventions more than words for a reader.

**Publishing it (p8).** Every publication of the catalog is a `publish` run of the publisher
(target `mycatalog`): the Catalog page's *The public list changed since the last publication:*
**Ask the publisher**, `agdev core catalog publication request`, or the action `publish` of an answer.
The publisher reads every selected file, the reviews above all, and delegates the catalog's
changes to the summoner's workflow `catalog-publication-edit` (the catalog's owning agent), which
writes them through `agdev core catalog publication put | add` and `review put` only; the check runs on
each written contract and refuses what a rule refuses. The Catalog page's **Public** section
lists what is public now (the catalog, the projects with their repositories), what waits (the
list changed, braindumps tagged for the list and not in it, projects to be published), what is
kept private and by which sentence, and what is not decided.

**Per project, what is public and why (improve_publish p3).** Below those lines, each published project
(and the catalog) is a row that opens into what is public, selected, kept local and pending, grouped as run
records, workflows, code and other files, each item with *Why* (the owner's sentence or answer → the
contract's selection → the publication commit) and its request: *Keep local* (at once, through a hold; the
owning agent then writes the `[[local]]`) or *Propose publication* (the publisher asks once on the exact
change, bound to its proposal; the answer is one explicit choice — approve all, approve selected, decline all — under
*Waiting for you*, fixes/stall p3, [external publication](../../docs/external-publication.md) *One bound choice*). The reading
distinguishes public (journaled) from selected, kept local from never decided, and previously public (in
history, with a known public commit) from public now. For the catalog, Detail lists each rule's public form —
present, or why not (`share: never`, it names a private project, its braindump is not in the public list) —
with **Share: never / default**, the same as `agdev core catalog rules share`: sharing a rule publishes the rule, not
the content it governs. A row is read when opened and cached until the source, journal, holds or catalog
change; projects with hundreds of runs take a few seconds the first time. A state that cannot be read is shown
as unavailable with its reason. The procedure and the hold: the core's docs/external-publication.md, *Seeing
and changing it from the Catalog page*.

The owner of this core publishes `iwaag/mycatalog` with `projects.yaml`,
`mycatalog.yaml` (its `owner` becomes the public account) and a README, and
the braindumps and challenges its file list names. Summonplans stay internal.
An entry's `because` whose braindump is not published only says that grounds
exist; a published one can be opened. Nothing in the catalog
may hold host facts, credentials or cluster addresses that are not already in
a `source` URL. Cluster facts belong to the system context.

## How an installation finds it

`<area>/catalog.json`, written by `agdev core catalog init`:

```json
{ "repository": { "id": 412, "owner": "developer", "name": "mycatalog" }, "branch": "main", "plan": "my-plan" }
```

`plan` names the summonplan that describes this installation. An optional
`publicationWorkspace` is the folder the catalog is published from. The repository
is also in the registry as category `catalog`. The service keeps its own
clone at `<area>/.local/catalog/`. It reads from that clone, refreshed from
Gitea at most every 10 s, and writes through it. Before each write the clone
is reset to Gitea, and a change counts only once Gitea has it. A push that
loses a race is tried once more on the new head. The clone never holds work
of its own. The Gitea credentials are the service's own (`gitea.json`).

`agdev core catalog init` refuses when `<owner>/mycatalog` exists with content that
is not a catalog (no `mycatalog.yaml` with `ag.mycatalog.v1`). A catalog that
already exists is attached, not recreated. Installations that share one Gitea
user share one catalog.

### The cluster's catalog (cluster_building p1)

A cluster has **one** catalog: the parent installation's. A child installation reads it and never
writes it. Its `catalog.json` gains

```json
"cluster": { "url": "http://<parent>:3000/<owner>/mycatalog.git", "branch": "main",
             "page": "http://<parent>/wfe/#/catalog" }
```

(`agdev core catalog cluster use <url> [--branch b] [--page url]`; `use --none` removes it). `page` is where
a person writes a braindump for it: the parent's Catalog page.

- The service keeps a second, read-only clone at `<area>/.local/catalog-cluster/`, fetched at most
  every 60 s (anonymous, or an inventory token for that origin, as summoning reads a source).
- The child keeps its own small catalog (`agdev core catalog init` on its own Gitea) for its plan only. With
  `cluster` set, a new braindump there is refused (409 `cluster-catalog`, naming the cluster's page).
- A plan entry grounds on the cluster's braindumps with `because:
  [cluster:braindumps/episodes/<path>/braindump.md]`; the plan then says `cluster: <url>` and its
  `grounds` is the cluster catalog's commit. `project/grounds` in a run, `agdev core catalog why` and the
  Catalog page read those texts from the cluster clone.
- `agdev core catalog cluster status | braindumps | show <path>`, `GET api/catalog/cluster[/<path>]`, and on
  the Catalog page the card *The cluster's braindumps* (marked `cluster`, read-only; the projects of
  this installation's plan grounded on each).
- A braindump of the cluster's catalog is cited as `cluster:<path>` (`agdev core conversation post --cite
  cluster:<path>`, `agdev core request --cite cluster:<path>`, the conversation page's picker): pinned to the
  cluster catalog's commit and given to runs like any cited braindump.
- The parent does not enforce the cluster catalog's rules (`rules.yaml`) on a child.

**What the children made, read on the parent (cluster_building p2).** On a collecting installation
([cluster.md](cluster.md)) a member's advertised project whose `because` names `cluster:<path>` and
whose advertised `cluster` URL is this installation's catalog is shown at that braindump. "This
catalog" is decided by Gitea's identity, not the URL's spelling: the repository's `id` and
`clone_url` read anonymously from the advertised URL's Gitea equal those of `catalog.json`'s
repository on this installation's Gitea (cached 10 minutes). The parent copies nothing.

- `api/catalog`: each braindump has `elsewhere` (the installation, its name, the project's state,
  intent, head, the workflows that take requests, freshness and the links to the project, the
  installation's conversations and Catalog page), and `clusterProjects` lists them all. The Catalog
  page draws them beside the local projects, marked with the installation (amber when stale).
- `agdev core catalog braindump show <path>` says "made from it elsewhere in the cluster: …"; `agdev core catalog
  why <project>` prints the project as each installation advertises it. A summoner's review reads
  these and does not call such a braindump unrealized.
- **Disclosure** is read here for them too: `agdev core catalog disclosure` lists them, marked `[on
  <installation>; not published from here]`; `ground` may propose what a braindump states about
  them, and a `never-publish` rule about one puts its id into the publication tool's name search at
  once. The page offers no **Ask the publisher** for a project that lives elsewhere: publishing a
  child's project from the parent is not supported.

### The layout before user_catalog p1

Earlier the repository was called the *mind repository*: `mind.yaml`
(`ag.mind.v1`), `catalog.yaml` (`ag.catalog.v1`), `braindumps/<slug>.md`,
`<area>/mind.json`, `<area>/.local/mind/`, registry category `mind`,
`wfe mind`, `api/mind`, `#/mind`. None of these is read any more.

- The area files are renamed once by the service at start (and by the first
  `agdev core catalog` command), when only the old names exist. The registry's
  category `mind` is read as `catalog`.
- A repository with `mind.yaml` and no `mycatalog.yaml` is reported as an old
  layout. `agdev core catalog migrate --author <a>` converts it in one commit: files
  moved, schema lines, every `because` in `summonplans/*.yaml` and
  `projects.yaml`, and the file entries of `publication/github.toml`.
  `--dry-run` prints the changes. It refuses on a repository already in the
  new layout. `README.md` is the owner's text and is not rewritten.
- A public catalog that still has `catalog.yaml` is not read by
  `agdev core summon style`; its owner migrates and publishes again.

## Importing a development style

A public catalog, your own included, is a **reference** (principle 1 of docs/external-publication.md
in the core): importing reads it and proposes; nothing of it is adopted as it stands, and the local
rules built from it may say the opposite. A rule marked `share: never` is never offered.

A user who publishes `<github user>/mycatalog` on GitHub, public, with a valid
`projects.yaml` on `main`, has a development style that others can import by
naming the user: `agdev core summon style <user> --author <who>`, `POST
api/summon/style {user, author, dryRun?}`, or *Import a development style* on
the Catalog page. The core reads `projects.yaml` at the head of `main`,
refuses a user without such a repository or with a list that has errors or no
projects, and requests `summoner/propose` with the wish to reproduce that
user's style, naming the catalog and the commit it read. The summoner proposes
the listed projects that are not present, explains them, and asks; nothing
is acquired, registered or wired before the person agrees in that run. A user's
catalog on another host is read only when a braindump or request names it; the
convention by user name is GitHub's (`--from <git url>`, or a URL in the page's field,
reads such a catalog the same way).

The repository is fetched once and read at that commit (bd-to-wfnode p3). The same
reading lists its published **node examples** (`node-examples/<id>.json`) against your
own templates: new, the same, a different template of the same id, adopted earlier,
changed upstream since. You adopt each as shown, adapt its wording or id, or skip it,
here and at once ([node-catalog.md](node-catalog.md#examples-from-another-catalog-bd-to-wfnode-p3)).
The same reading lists its published **shared workflows and fragments**
(`workflow-examples/`, general_workflow p5), each adopted with what it requires
([shared-workflows.md](shared-workflows.md#importing-someones-workflows-p5)).
Nothing from the examples goes to the summoner. A catalog without `projects.yaml` that
publishes examples is a style too: it requests nothing. Publishing your own is a
`[[node]]` in your catalog's contract (*The published part*, below); a shared workflow or a
fragment is a `[[workflow]]` or `[[fragment]]` there (general_workflow p5,
[shared-workflows.md](shared-workflows.md#published-examples-p5)).

## Importing from your own catalog (double_layer_network p5)

A second installation of the same owner is either a **member** of the cluster's catalog (*The cluster's
catalog*, above: it reads the parent's catalog and writes nothing of its own but its plan) or
**standalone**: its own catalog holds everything it needs, and what it takes from another catalog it
**imports**. An import goes one way, is read once at a named commit, records where it came from, and
leaves a copy that is the importer's to change; nothing follows the source afterwards, and a later
import of the same thing shows what changed upstream. agdev-B is standalone since this phase; the member
form is kept and used by no installation ([nodes.md](../../docs/nodes.md)).

What can be imported, and how:

| What | Command | Recorded |
| --- | --- | --- |
| Shared workflows, fragments, node templates | `agdev core summon style --from <git url> --whole --dry-run`, then `agdev core summon workflow-example --from <url> --whole <id> --at <commit>` (requirements first, as for published examples) or `agdev core summon example --from <url> --whole <template> --at <commit>` | `origin: [{kind: external, repository, commit, id, revision}]` on the workflow, `external` on the template |
| Braindumps | `agdev core catalog braindump import --from <git url> <path>… [--at <commit>] [--below] [--replace] --author <who>` | `imported:` in the braindump's `metadata.yaml` |
| Support projects | a plan entry naming the source and its commit (`agdev core summon acquire`, *summon*) | the plan entry |

**`--whole`** reads a catalog as its owner keeps it: `workflows/<id>.yaml`, `workflows/fragments/<id>.yaml` and
`node-catalog.json` at one commit, not the published `workflow-examples/` and `node-examples/`. It is for a
catalog its reader may read in full (your own, on your LAN); the grounds and origins stay home, their
braindump passages are shown as `cited`, and each workflow's `requires` is worked out as the publisher would
(every template and fragment it names, at that commit's revision). The states and the adoption are those of
*Importing someone's workflows* ([shared-workflows.md](shared-workflows.md#importing-someones-workflows-p5)).
No projects are read and nothing is requested of the summoner. An installation that reads the cluster's
templates (`"nodes": "cluster"`) cannot adopt: it switches to its own first (`agdev core nodes provider area`, then
`agdev core nodes import`).

**Braindumps.** Each named path (with `--below`, every braindump under it too) is copied to the same path
here: the files directly in its folder byte for byte — body, `metadata.yaml` with its tags, attachments,
whatever else the owner keeps there — except `review.md`, which is the source installation's account of what
became real there; this installation's summoner writes its own (the follow-up). `metadata.yaml` gains

```yaml
imported:
  repository: http://<parent>:3000/<owner>/mycatalog.git
  commit: <the commit read>
  path: expo/testbed            # its path there
  author: iwaag                 # who wrote it (the first commit of braindump.md there)
  written: <date>
  changed: {commit: <last change there>, author: <who>, at: <date>}
  by: <who imported it>
  at: <date>
```

All of one import is one commit with the trailer `Imported-From: <url>@<commit>`. A braindump tagged
`private` at the source comes only when its own path is named, never through `--below`. A path that is here
already is compared (the `imported` record aside): the same is nothing to do; a different one is shown, file by
file, and nothing of the import is written unless `--replace` takes theirs. `--dry-run` shows what would come.
A member (`cluster` set) is refused as for any new braindump.

## Citing a braindump

A person who talks in a conversation, or asks a workflow for work, can **cite**
braindumps of the catalog (user_catalog p4). Citing is offered and never
required: a request may stand alone.

- **What a citation is.** `{kind: braindump, id: <path>, commit, title,
  sha256}`: the braindump's path, the catalog commit it was cited at (the
  catalog's head when the message or request was accepted, or the commit named
  with `<path>@<commit>`), the title it had and the hash of its text then. A
  path or a commit that does not resolve is refused when the message is sent.
  Only this installation's catalog can be cited.
- **What the receiving run gets.** One file per cited braindump,
  `attachments/braindump-<path with "/" as "--">@<commit12>.md` (for example
  `attachments/braindump-agdev_philosophy--p3@0123456789ab.md`), and the
  reference with that file in `run.json` `input.attachments[]`. The file says
  what it is, then holds the braindump's text at the cited commit, its review
  as it was then with its author and date (or that none existed), and the
  names of the projects this installation's plan grounded on it then. The
  projects' records are not included. A later edit of the braindump never
  changes the file; `agdev core catalog braindump show <path>` is the present text.
- **How it is labelled.** As the ground of this request: what the person
  stands on when asking. It is not an instruction to carry out in full, and it
  is not a preference. The run's brief names cited braindumps apart from
  challenges and files, in those words.
- **Where it is made.** `cites` on a person's message (`POST
  api/conversations/<id>/messages`, the creation route with `text`, the
  facilitation start; `agdev core conversation post|start --cite <path>[@<commit>]`),
  and on a request (`POST api/workspaces/<id>/runs`; `agdev core request … --cite`,
  `agdev core run create … --cite`). In a conversation the citation is stored with
  the message, beside its challenges (the store's `attachments` rows, kind
  `braindump`), and every run started for that message is given it: a
  one-to-one partner's run, the conductor's, and a project's run the
  conductor asked about that message ([conversations.md](conversations.md)).
- **Changed since.** The conversation view lists the citations of each
  message with `changed` (the last change of the braindump's text when it is
  no longer what was cited, else `null`) and `removed`. What was cited stays
  as it was.
- **A preference is never cited.** Every run has every preference already. A
  challenge keeps its own attachment ([challenges.md](challenges.md)); the two
  kinds stay two kinds.

### Back references

Each citation is recorded where it is made, one line in
`<area>/.local/citations.jsonl`: `{braindump, commit, at, by, where}`, with
`where` a conversation's message (`{kind: conversation, conversation,
message}`) or a run whose request named it (`{kind: run, workspace, project,
workflow, run}`). A run started for a conversation's message is reached
through that conversation and has no record of its own. Runs and
conversations are never scanned for citations, and nothing from before
user_catalog p4 exists to be found.

`GET api/catalog/braindumps/<path>` and `agdev core catalog braindump show <path>`
return them as `citedBy`, newest first, each with `label`, `href` (a run's
view; a conversation opens in the conversation client) and `changed` (whether
the text differs now from the cited commit). `GET api/catalog` gives the
count per braindump (`cited`). The summoner's `review` reads `citedBy` as
evidence of work done toward a braindump.

### From the Catalog page

An opened braindump card has, beside *Ask for a review*, **Talk about this**
(a new conversation in the conversation client with the braindump cited in
its composer: `<hangout>/?cite=<path>`) and **Request work** (a project and
one of its published workflows are chosen and the request is written; it is
sent as the person's request with the citation). Each entry of the index
that links to a braindump or to a challenge has the same two; an entry of a
challenge attaches the challenge (`<hangout>/?attach=<id>`, the request
route's `challenges`). The card lists **Cited by**. A preference card has
none of this.

## Why a project is here, in its runs

Every agent of a project the plan names is told why the project is here
(summoner p5): the run context's project scope has a source
`project/grounds` ([context.md](context.md)) with the plan's entry for the
project (state, source and commit, the roles it fills, its note), the full
text of each braindump in its `because`, and after each braindump its review
when it has one, labelled as a review with its author and date. A summoned
project's agent therefore knows that it was summoned, for what, on whose
words, and what of that was already said to be real. `agdev core catalog why
<project>` shows the relation.

## Binding a braindump to a project (bind_braindump_to_projects p1)

The owner can **set a braindump on a project**, with a short note in their own words:

```
agdev core catalog bind audioanlys project_dev_styles --note "This project follows the standard development style." --author iwaag
```

or **Bind** under *Bound to* on the braindump's opened card (Detail). It is one commit in the
author's name that adds `{braindump, note}` to `bound` of the project's entry in the installation's
plan (`catalog.json` `plan`). Binding the same braindump again replaces the note; `agdev core catalog
unbind <project> <braindump>` (or **Unbind**) takes it out. Only a project that has an entry in the
plan can be bound.

- **What follows.** Every run and authoring session of the project is given the braindump
  **whole**, under the note, as something to follow: a source `project/bound/<path>` of the
  project scope ([context.md](context.md)), right after why the project is here. A conversation
  partner, a conductor and a project asked in a conversation are runs of the project's workflows,
  so they have it too. The text says: follow it in this project's work; an instruction of the run
  that says otherwise decides for that run; the braindump is whole, so parts of it may be about
  other cases, and the note says which applies here. The review is not included.
- **Whole, not a section.** The braindump is the owner's only original. Nothing is cut out of it or
  rewritten for a project; what differs per project is the note.
- **In the plan, not in the project.** `project.yaml` belongs to the project and travels with it;
  a binding is the owner's statement about the project in one installation. The same project can be
  bound differently, or not at all, in another plan. `projects.yaml` has no `bound`.
- **It takes effect** at the next attempt on the installation that wrote it, and within five
  minutes on the others (they read the catalog at most that often).

How it differs from the other ways a braindump reaches an agent:

| | Says | Who decides the recipients | Where it is kept | Given as |
| --- | --- | --- | --- | --- |
| `because` (a ground) | why the project is here | the owner (links), per project | the plan and `projects.yaml` | purpose, with the review: `project/grounds` |
| `bound` (a binding) | what the project's agents follow, with the owner's note | the owner, per project | the plan | to follow, whole: `project/bound/<path>` |
| a citation | what one request stands on | whoever asks, per message or run | the message or run, pinned to a commit | the ground of that request |
| a preference | how the owner wants work done everywhere | nobody: every run | `preferences/<name>.md` | `system/preference/<name>` |
| operating guidance | how one decision of one workflow is made | the summoner's review, corrected by the owner | `guidance.json`, local, outside Git | for that occasion: `<scope>/guidance/<record>` |

A braindump may be a ground and bound to the same project: its text is then given once, under
*why the project is here*, and the binding says to read it there as what to follow. A braindump
that is bound to a project and also assessed as operating guidance for that project or one of its
workflows is given once, by the binding (*one delivery*); guidance to other projects is unchanged.

`agdev core catalog why <project>` lists what is bound to a project with the notes; `agdev core catalog
braindump show <path>` lists the projects a braindump is bound to. An archive unbinds, a rename
follows, a removal is refused while bound (*Archiving*, *Renaming*). An agent binds only what the
owner said, as its own `--author`.

### Every project of the plan (p2)

Some braindumps say what holds unless something else was said: *with no word on the style, follow
the standard style*. That sentence reaches only a project that is given the braindump. So a
braindump can be bound to **every project of the plan** at once:

```
agdev core catalog bind --all project_dev_styles --note "Unless a project has a binding of its own, the standard development style applies." --author iwaag
```

or the first choice of the project selector under *Bound to*, *every project of the plan*. It is one
commit that adds the item to `bound` of the plan itself (above `entries`); `agdev core catalog unbind --all
<braindump>` takes it out and leaves the projects' own bindings.

- **What a project is given**: its entry's own bindings, then each plan-wide binding whose braindump
  the entry does not bind itself. So there is one source per braindump and project, under the same
  key `project/bound/<path>`: a project with its own binding reads its own note ("The owner bound
  this braindump to <project> …"), every other project of the plan the plan's ("The owner bound this
  braindump to every project of plan <plan> …", and "This project has no binding of its own for
  it."). Moving a project between the two changes the source's text, not its identity.
- **No exclusion.** A project that is to be treated differently is bound itself, with a note that
  says what applies there.
- **A project outside the plan** is given nothing, as before.
- **One delivery** holds for the whole plan: a guidance record of a braindump bound to every project
  gives no project of the plan anything.
- **Where it shows.** `braindump show`: "bound to every project of the plan: “note”", then the
  projects with a binding of their own. `why <project>`: the inherited item is marked "from the
  plan". `status` and `plan show` list the plan-wide bindings first. On the page: the chip *bound →
  every project*; in the **Bound** column an inherited binding is muted and marked *plan*. On the
  catalog map: a project's own binding is an arrow, a plan-wide one a badge on the braindump.

### What a binding asks of the summoner (p2)

- **The follow-up.** A bind or an unbind that changed the plan asks for that braindump's review
  (*The follow-up*), as an edit does. The request names where the braindump is bound, with the
  notes, and says that those projects are already given it.
- **The review** of a bound braindump has a line `Bound to: …` and says, from the bound projects'
  runs since the binding, whether work followed it; where no such run exists it says *not checked*
  (pj-summoner `agent/upkeep.md`).
- **Guidance assessment.** A binding is the owner's own assignment. `agdev core catalog guidance show
  <path>` prints the bindings, and `agdev core catalog guidance assess` drops recipients and proposed
  recipients in a project a binding already gives the braindump to; its answer names them
  ("Not taken: …"). A question whose proposed recipients were all dropped is not kept, and an
  assessment left with no recipient and no question is recorded as `none` with the reason "given
  by the owner's binding".

## Surfaces

`<path>` is a braindump's identity, for example `summoning` or `agdev_philosophy/p3`.

| CLI | API | |
| --- | --- | --- |
| `agdev core catalog init [--title] [--plan <name>] --author <a>` | | create or attach |
| `agdev core catalog status` | `GET api/catalog` | repository, head, plan, braindumps (title, excerpt, review author and date, published) and their projects, the index, the archive folders (`archived`), the challenges by state, projects with their grounds, issues |
| `agdev core catalog braindump list` | (in `GET api/catalog`) | |
| `agdev core catalog braindump show <path>` | `GET api/catalog/braindumps/<path>` | text, review, history, projects, the projects it is bound to by a binding of their own (`boundTo`) and the binding to every project (`boundAll`), plans, `citedBy` |
| `agdev core conversation post … --cite <path>[@<commit>]`, `agdev core request … --cite`, `agdev core run create … --cite` | `cites` of `POST api/conversations/<id>/messages` and of `POST api/workspaces/<id>/runs` | cite a braindump (*Citing a braindump*) |
| `agdev core catalog braindump add <path> --file/--text --author` | `POST api/catalog/braindumps {id, text, author}` | 409 when it exists |
| `agdev core catalog braindump edit <path> --file/--text --author [--base <commit>]` | `PUT api/catalog/braindumps/<path> {text, author, base?}` | 409 when changed after `base` |
| `agdev core catalog braindump remove <path> --author [--force]` | `DELETE api/catalog/braindumps/<path> {author, force?}` | refused while a plan's `because` names it, unless forced; removes its review too |
| `agdev core catalog braindump archive (<path> \| --all) --author [--note <text>] [--dry-run]` | `POST api/catalog/braindumps/archive {path?, all?, author, note?, dryRun?}` | one commit: moved to `braindumps/archive/<date>/`, out of every `because`, listed in the folder's README; `--dry-run` prints the moves and each `because` that would change (*Archiving*) |
| `agdev core catalog braindump move <path> <new path> --author [--reuse-archived]` | `POST api/catalog/braindumps/move {from, to, author, reuseArchived?}` | p6 ex2: one commit, `because` rewritten; 409 `taken`, `archived-path` |
| `agdev core catalog guidance show [<path>]` | `GET api/catalog/guidance[/<path>]`; `guidance` (per braindump) in `GET api/catalog`, the record in `GET api/catalog/braindumps/<path>` | use_braindump_more p2: the operating guidance record(s), with `version` |
| `agdev core catalog guidance assess <path> --file <json> --base <commit> --version <n> --author [--run]` | `POST api/catalog/guidance/assess {path, base, version, assessment, author, run?}` | the review's reading: `{kind: guidance\|none, passage, recipients, question?, proposed?, reason?}`; 409 `stale` when the braindump or the record moved; 400 when the passage is not in the text or a recipient is not here |
| `agdev core catalog guidance set \| apply \| withdraw \| answer <path> --author` | `POST api/catalog/guidance/owner {path, op, version?, recipients?, answer?, author}` | the owner's corrections; an answer asks the review again |
| | `GET api/catalog` `followUp` | p6 ex2: per braindump `{state: waiting \| reading \| not-done, reason?, href?, run?, dueAt?}` and the index's; `openProposals` per braindump |
| `agdev core catalog braindump list --tag <tag>` | (in `GET api/catalog`: `tags`, `metadata`, `proposals`) | braindumps with that tag |
| `agdev core catalog tags show <path>` | (in `GET api/catalog/braindumps/<path>`: `tags`, `metadata`, `proposals`) | |
| `agdev core catalog tags set <path> (--tags \| --add \| --remove) --author [--base <commit>\|none]` | `PUT api/catalog/braindumps/<path>?tags=1 {tags?, add?, remove?, author, base?}` | one commit of `metadata.yaml` |
| `agdev core catalog tags propose <path> --file <json\|-> --author [--run] [--base]` | `POST api/catalog/tag-proposals {braindump, changes, author, run?, note?, base?}` | outside Git |
| `agdev core catalog tags proposals [<path>] [--all]` | `GET api/catalog/tag-proposals[?braindump=&all=1]` | open ones, with `stale` |
| `agdev core catalog tags accept <id> --tags add:a,remove:b --author` / `dismiss <id> --author` | `POST api/catalog/tag-proposals/<id> {accept \| dismiss, author}` | 409 `stale` |
| `agdev core catalog draft list \| where \| use <root>` | `GET api/catalog/drafts` | |
| `agdev core catalog draft new \| show <id> [--revision] \| save <id> --base \| remove <id>` | `POST api/catalog/drafts`, `GET\|PUT\|DELETE api/catalog/drafts/<id>` | 409 `stale` with the present revision |
| `agdev core catalog draft preview <id> [--path]` / `register <id> [--path] --base [--reuse-archived]` | `POST api/catalog/drafts/<id>/preview\|register` | 409 `taken`, `archived-path`, `stale`, `changed` (p6 ex2, a draft `of` a braindump); 502 `unknown` keeps the receipt; no path: the service names it |
| `agdev core catalog draft new --of <path> --of-base <commit>` | `POST api/catalog/drafts {text, of, ofBase, author}` | p6 ex2: a change of a registered braindump |
| | `POST api/catalog/drafts/<id>/put {text, base, author, path?, ofBase?, reuseArchived?}` | p6 ex2: the page's main button: save, then register |
| | `POST api/catalog/drafts/<id>/files?name=&base=&author=` (the file's bytes as the body) | attach_to_braindump p1: a new revision with the file staged; 413 `attachment-limit`, 409 `attachment-taken`, `stale` |
| | `GET\|HEAD api/catalog/drafts/<id>/files/<name>[?download=1]`, `DELETE … {base, author}` | the staged (or the braindump's) bytes for a preview; taking a file off is a new revision |
| | `GET\|HEAD api/catalog/attachments/<path>/<name>[?at=<commit>][&download=1]` | a braindump's attachment at the revision a page shows (the head without `at`); typed by name, never sniffed, sandboxed |
| `agdev core catalog ask request (<draft> --base \| --file \| --text)` / `list` / `show <draft> <ask>` | `POST api/catalog/ask {draft, base, author}`, `GET api/catalog/ask` | p7: queues `summoner/ask` on the local worker; 409 without a summoner |
| `agdev core catalog ask answer <draft> <ask> --answer --kind [--actions] [--rewrite]` / `fail` | | p7: the run's answer; 400 names each action that cannot be taken |
| `agdev core catalog ask do \| decline <draft> <ask> <n>` / `dismiss <draft> <ask>` | `POST api/catalog/ask/<draft>/<ask>/do\|decline\|dismiss {action, author}` | p7: `ok: false` with the reason when the writer refused |
| `agdev core catalog links show` / `request` | `GET api/catalog/links`, `POST api/catalog/links/request {author}` | p7: the suggestion, the braindumps without one; requests `summoner/ground` (one open request per head) |
| `agdev core catalog links suggest --file --head` | `POST api/catalog/links {suggestion, head, author, run?}` | p7: 400 names each link that cannot be taken |
| `agdev core catalog links agree \| decline (<n>… \| --all) --suggestion <id>` | `POST api/catalog/links/agree\|decline {suggestion, selection: [{n, kind: add\|drop}], author}` | p7: agree is one commit. ensure_notification p2: bound to the suggestion and the items shown, checked under the suggestion's lock; a replaced suggestion, a changed category or an item answered otherwise is refused (409, reload); the same answer again returns its first outcome |
| `agdev core catalog rules list` / `adopt` / `retire <id>` | `GET\|POST api/catalog/rules`, `POST api/catalog/rules/retire {id, author}` | p7 |
| `agdev core catalog publication check [--source <folder>]` / `add <path>` | `GET api/catalog/publication/check`, `POST api/catalog/publication/add {path, author}` | p7: exit 1 on a refusal; 409 `rule` |
| `agdev core catalog review show <path>` | `GET api/catalog/reviews/<path>` | the review, its history, whether the braindump changed after it |
| `agdev core catalog review put <path> --file/--text --author [--base <commit>]` | `PUT api/catalog/reviews/<path> {text, author, base?}` | 404 without the braindump; 409 when changed after `base` |
| `agdev core catalog review request [<path>] --author` | `POST api/catalog/reviews/request {path?, author}` | requests the summoner's `review`; 409 without a summoner |
| | | p6 ex1: a review, the index or advice asked again while the same one (same target and catalog head; for advice the same revision and question) is still open returns that run (`duplicate: true`) instead of a second one; the page shows "Asked: <run> (open)" in place of the button until the run ends |
| `agdev core catalog preference list` | `GET api/catalog/preferences` | every preference with its text, author and date |
| `agdev core catalog preference show <name>` | `GET api/catalog/preferences/<name>` | the text and its history |
| `agdev core catalog preference put <name> --file/--text --author [--base <commit>]` | `PUT api/catalog/preferences/<name> {text, author, base?}` | creates or replaces; one commit; 409 when changed after `base` |
| `agdev core catalog preference remove <name> --author` | `DELETE api/catalog/preferences/<name> {author}` | one commit |
| `agdev core catalog index show` | `GET api/catalog/index` | `challenges.md`, its author and date, what changed since |
| `agdev core catalog index put --file/--text --author [--base <commit>]` | `PUT api/catalog/index {text, author, base?}` | one commit; 409 when changed after `base` |
| `agdev core catalog index request --author` | `POST api/catalog/index/request {author}` | requests the summoner's `index` |
| `agdev core catalog publication status` | `GET api/catalog/publication` | the public paths the file list selects, grouped; the last public commit |
| `agdev core catalog publication facts <project \| mycatalog> [--runs] [--refresh]` | `GET api/catalog/publication/facts/<project>[?runs=1&refresh=1]` | improve_publish p3: per repository what is public, selected, local and pending, with grounds resolved; requests and holds |
| | `POST api/catalog/publication/keep-local {project, repository?, path, revision?, note?, author}` | a hold first, then the owning agent's `publication-edit`; `duplicate` for the same path |
| | `POST api/catalog/publication/propose {project, items, note?, revision?, author}` | the publisher's `publish` with the items; the same proposal while open is that run |
| | `POST api/catalog/publication/answer {workspace, workflow, run, question, mode, version, digest, event, approve?, decline?, author}` (an unbound question: `{…, text, author}`) | fixes/stall p3: one structured decision on the question's binding (`approve-all`, `decline-all`, or `select` with both lists naming every key), recorded as the installation's person's; 409 `stale-proposal`, `scope-answered` (with the winner), `scope-question-retired`, `scope-answer-invalid`, `scope-binding-legacy`, `scope-evidence-unavailable`; the same choice retried is that decision |
| | `GET api/catalog/publication/decision?ref=<project>/<workflow>/<run>#<q>[&workspace=]` | read only (the publication tool's lookup; `agdev core catalog publication decision`): run identity, question and event, binding, the immutable proposal, the decision (mode, partition, decider, authority, transmitter, seq, receipt) and whether it applies; refusals `lookup-*`, `scope-unbound`, `scope-binding-legacy`, `scope-question-retired`, `scope-undecided`, `scope-evidence-unavailable` |
| | `POST api/catalog/publication/withdraw {project, id, reason, author}` | ends a hold; a written `[[local]]` stays |
| `agdev core catalog rules share <id> never\|default` | `POST api/catalog/rules/share {id, share, author}` | one commit of `rules.yaml` |
| `agdev core catalog publication use <folder>` | | the folder the catalog is published from |
| `agdev core catalog why <project>` | `GET api/catalog/why/<project>` | entry, braindumps, what it is given by bindings with the notes (`bound`, each `from: entry` or `plan`), other plans |
| `agdev core catalog bind <project> <path> [--note <text>] --author [--base <commit>]` | `PUT api/catalog/bound/<project>/<path> {note?, author, base?}` | one commit of the installation's plan; binding again replaces the note; 404 for a project outside the plan or an unknown braindump; 409 when the plan changed after `base` (*Binding a braindump to a project*) |
| `agdev core catalog unbind <project> <path> --author [--base <commit>]` | `DELETE api/catalog/bound/<project>/<path> {author, base?}` | one commit; 404 when it is not bound |
| `agdev core catalog bind --all <path> [--note <text>] --author [--base <commit>]` | `PUT api/catalog/bound-all/<path> {note?, author, base?}` | every project of the plan (p2): one commit adding the item to the plan's own `bound`; a project's own binding of the same braindump stays and is the one given there |
| `agdev core catalog unbind --all <path> --author [--base <commit>]` | `DELETE api/catalog/bound-all/<path> {author, base?}` | one commit; 404 when the plan does not bind it to every project; the projects' own bindings stay |
| `agdev core catalog plan show <name>` | `GET api/catalog/plans/<name>` | |
| `agdev core catalog plan put <file> --author` | `PUT api/catalog/plans {text, author}` | validated against the repository; errors refuse |
| `agdev core catalog plan check <file>` | | validate without writing |
| `agdev core catalog plan use <name>` | | which plan describes this installation |
| `agdev core catalog migrate --author <a> [--dry-run]` | | the earlier layout, in one commit |

In JSON a braindump carries `id` (its path), `path` (the file), `title`,
`excerpt`, `updated`, `published`, `review` (`path`, `updated`, `published`,
or `null`), `changedAfterReview` and `cited` (how many citations). `GET api/catalog` carries no full text:
a braindump's `text` and its review's are in `GET
api/catalog/braindumps/<path>`.

`excerpt` is the text's first words after its title line; a first paragraph
that is only a note in emphasis (`_…_`, as on a reconstructed braindump) is
skipped when text follows it.

The browser shows the same data under **Catalog** on Home (`#/catalog`;
`#/mind` redirects), in the two modes of every screen (the Simple/Detail
toggle in the page head; Simple when nothing is stored). Both modes are the
same page: Detail adds to what Simple shows.

| Part | Simple | Detail adds |
| --- | --- | --- |
| Drafts (p6 ex1) | **Write a draft**; the drafts with state, tags, revision, who and when; the editor (saved as typed, its status, tags, **Ask for advice**, the advice with its revision, **Register…** with a preview, **Remove the draft**) | the draft folder, the draft's id |
| Writing (p6 ex2, p7) | the field with **Put it in the catalog** and **Ask**; the summoner's answer with its actions (**Do it** / **No**), **Dismiss**; *Unfinished*; *Asked* | the path, the kind and revision an answer read, its run |
| Links (p7, moved in clean_customization p2 ex1) | at the top of *Braindumps*: *N braindumps have no suggested links yet:* **Suggest links (N)**; under *Waiting for you*, one line per suggested link with its evidence, **OK** / **No**, and **OK to all N additions** | beside the request: the pending braindumps, the suggestion's commit, run and counts, the projects without a ground, **Suggest links again** |
| Rules (p7) | on a card: *Kept private by your rule*, **Add to the public list**, *No project serves this* | the adopted rules with their sources, *its source changed*, **Retire**, what the check says of the public list |
| Head | the catalog's title, **Write a draft** | the repository and head, the explanation, **Author of changes**, **Add a braindump directly** (one commit now, not a draft), the catalog's problems and issues (Simple says only how many there are) |
| Summary | four counts, each a way to its part: braindumps, entries of the index, open challenges, preferences; **Write the index** when there is none | |
| Braindumps | a grid of cards: title, two lines of excerpt, the grounded projects, one mark (reviewed, not reviewed, changed after its review). Folders are headings, after the braindumps that are in none. Tags as chips, and a row of the tags in use that filters the list. A card of a braindump bound to a project has the chip *bound → <project>* (*bound → every project* for a plan-wide binding); opened, it says **Bound to** with *every project of the plan* first, then each project and note (in Detail: **Bind** with *every project of the plan* or one project and a note, **Change the note**, **Unbind**). An opened card spans the grid: its tags with **Add tags**/**Edit tags** and the open tag proposals (a box per change, **Accept the ticked**, **Dismiss**), the text, the review, **Talk about this**, **Request work**. With no braindump: one sentence on what a braindump is, and **New braindump** | rows instead of cards; path, author, date, commit, the link to Gitea, published or internal, the cited count; **Edit**, **Archive** (its confirmation names the projects that lose this ground), **Remove**; the archive folders with their counts, linked to Gitea; the review's author and date, **Ask for a review**, **Edit review**; **Cited by** |
| Not yet real | one line per entry of the index (a list item that links to a braindump or a challenge): its kind as an icon, its title, the rest on one line. An entry opens to its full text with **Talk about this** and **Request work**. One line with **Refresh** when the catalog changed after the index. An index with no such entry is shown whole | the index's whole text as written, its file, author, date and commit; **Refresh the index**, **Ask for the reviews that are due** |
| Challenges | those neither resolved nor withdrawn: title and projects, each linking to its challenge page | the other states, id, trials, who and when, published or internal |
| Preferences | each as a title and its first line; opened: the text | every text whole, its name, author, date, commit, the link to Gitea; **New preference**, **Edit**, **Remove** |
| Projects and why they are here | | how many projects have a ground; the table, each project with its grounds ("no ground", "not in the plan") and, under **Bound**, the braindumps bound to it (the note in the chip's title; one inherited from the plan is muted and marked *plan*); **Check project status** reads whether each entry of the plan is applied here (`agdev core summon status`) when asked: *Not checked* before, *Checking project status…* during, the indicators and the time of the check after |
| Import a development style | | the card |

The standard page draws no map of braindumps and projects (removed in clean_customization p2 ex1).
An installation that wants one links its own page from the Catalog's top bar with
`[[display.catalog_links]]` ([install.md](../../docs/install.md), [site.md](site.md)); the catalog's
`view-examples/catalog-map/` is one such page.

The page is drawn in the order its parts can be read (smoother_wfe p3). The head and
*Reading the catalog list…* appear on entry, before the installation's identity is read (its links
are filled in when it arrives). The list is drawn when `api/catalog` answers, and a braindump can be
opened from then on; nothing else is waited for. The drafts and the writing field read their list
themselves (one shared request) and each says what it is still reading or what failed, with **Try
again**. **Refresh** keeps the list shown, says since when it is reading and when the list shown was
read; a refresh that fails keeps the list and says why. A redraw keeps the focused field, its caret
and the scroll position. Opening the page asks for no summon status.

`GET api/catalog` answers with `timing` (`totalMs`, `lockMs`, `syncMs`): how long the service took,
and of it the wait for the catalog's lock and the synchronization with Gitea; the rest is assembling
the view. Detail shows it beside the read time, Simple when the read took 3 s or more. A read of 2 s
or more is a line in the service's log (`slow catalog read at …`), and any request of 3 s or more is
one (`slow request at …`), so a wait that was seen can be found afterwards.

A title that is the braindump's path, or that repeats in its folder, is told
apart in Simple by the last segment of the path. Free text is rendered as
Markdown; HTML in a text is shown, not run. The name changes are made in is
remembered per browser; when an action needs it and it is not known, the page
asks for it where the action was started. Each project page has a "Why this
project exists" section. A project with no ground is shown as having none. It
is not hidden.

## Required and optional (ensure_notification p2)

The top card separates what the person is needed for — a publisher's question, an item an agent bound as required
with why — from optional proposals and facts (*Optional — no work waits on these*), which stay available to act on.
The navigation's count and `GET api/catalog/waiting` (`{count, required[], optional, complete, readers}`) are the
distinct required request IDs, the same as the Catalog subset of `GET api/person/requests`; a failed read keeps the
last count and marks it incomplete. `#/catalog?item=<ref>` opens the page at that exact item; a link to an item that
is no longer open says so and does nothing. Every answer names what was shown: the suggestion and the items with
their category (links), the suggestion (disclosure, licence), the reading (node and shared-workflow proposals).

