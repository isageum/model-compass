# model-compass: model and effort recommendations for Claude Code

**A self-verifying judge for Claude Code, plus the measured record of how it behaves.** It does not claim to save money. What has been confirmed, and what has not, is in the [report](docs/report-2026-12-05.md).

When you give Claude Code a piece of work, it puts a one-line recommendation at the top of the answer: which **model and effort level** the task needs. Small follow-ups inside that work (a short question, a commit, a push) are judged quietly and show nothing.

```
🧭 Recommended Sonnet·xhigh (fit: Sonnet·high, plus one effort step) · now Fable·max. Switching models makes the new model re-read the conversation once. Why: converting forty report templates to a new layout, routine but large
⏸ Switch in the model menu and I will continue automatically. To go ahead as is, say "proceed".
```

The tool never switches models for you. You decide.

Why it exists: tasks that look hard to a person (coding, analysis) tempt you to always pick the top model. But what is hard for a person and what is hard for an AI are different things. So the tool asks the strongest model you can use, on every prompt, and shows you its answer when the work is big enough to matter.

The tool also runs itself. When a new model appears, it notices, upgrades the judge, learns from the records it has collected, and re-verifies what it learned. A person sets only the policy.

## What a person sets (policy, `config.json`)

| Policy | Value | Meaning |
|---|---|---|
| Judge | `judge_model: auto`, `judge_effort: auto` | The highest model you can use now, at its deepest effort. You can pin a value instead. |
| Margin | `margin_steps: 1` | Recommendation = the judge's "just right" value plus one effort step. Code does this addition, not the judge. |
| Family ranking | `families: [sonnet, opus, fable]` | Lowest first. **The machine never ranks a new family on its own.** |
| Excluded families | `exclude: [haiku]` | Left out of recommendations. |
| Pausing | `block_on: worth` | If the recommended model differs from the current one **and the switch is likely to pay off**, work does not start, so you have time to switch. A recommendation to go up always pauses (a quality problem). A recommendation to go down pauses only for large work, or for medium work while the conversation is still short (60,000 tokens or less, including the first prompt of a new session). Other values: `model` (whenever the model differs), `any`, `never`. |
| Showing | `show_on: main` | Minor work (a question answered in one reply, or a commit, push or small fix that takes a few tool calls) shows no 🧭 line. The line still shows when the tool pauses, and when the work is too much for the current model. Other value: `always` (a line for every verdict). |
| Prompts to judge | `min_prompt_chars: 12` | Short replies such as "ok" or "go on", and slash commands, are skipped. When the desktop app puts a note in front of what you typed, the note is taken off first and only what you typed is judged. The first message of a session that another session started is a brief written by a model; when the app puts a note in front of it, it is skipped. |
| Your own rules | `local_rules: []` | Rules of your own to add to the judging criteria. Empty by default (example below). |

Example of `local_rules` (one line per rule, written for your own way of working):

```json
"local_rules": [
  "This session also chooses the model and effort of sub-agents it launches. If a prompt is big enough to split among several agents, count the quality of that assignment decision when raising the recommendation."
]
```

Adding or editing a rule changes the rubric text, so the next cycle measures the baseline again (140 judgments, about $4).

To change the policy, copy `config.json` from the repository to `~/.claude/model-compass/config.json` and edit it there (it survives plugin updates). When you edit the policy file, the tool notices on your next prompt and runs one cycle in the background to apply it. The loops cannot edit the policy.

## Three loops

```
 1. Judging loop (every prompt, 7-8 s)
    prompt -> judge -> 🧭 line -> one line in the log (reason, size guess, value) -> next prompt
                                              │
 2. Learning loop (every 7 days, only when evidence exists)
    Attach "what actually happened next" to the log (model used, request count, next reaction)
    -> the judge looks back and proposes 0-2 notes -> evidence rule check
    -> effect (judge the cited cases again, without and with the note)
    -> side effects (reference-question gate) -> adopt (expiry date, version number) or reject
    -> record the cycle -> the note is attached to the rubric from the next judgment
                                              ▲
 3. Upgrade loop (every 6 hours, immediately after an app update)
    Read the lineup (models, efforts, options) from Claude Code -> note what changed
    -> pick a judge candidate -> call it for real -> solve the reference questions
    -> gate -> promote, or hold and notify the person -> measure a new baseline
    -> re-verify learned notes and past cases with the new judge -> record the cycle
```

In loop 1 the 🧭 line is shown for main work. Minor work is judged and logged without it (the "Showing" row in the policy table).

Loops 2 and 3 are started in the background by the hook (`advise.mjs --cycle`). There is no scheduled task and no program to keep running. One hook is enough.

### Verification gate: why trust a new judge

The gate uses the 28 reference questions in `golden.json` (seven levels, from a one-line question to a system redesign). There is no answer key. It checks three things instead.

1. **Order:** if a question that is two or more levels easier is judged two or more effort steps higher, that is a violation.
2. **Floor:** a one-line question or a typo fix must not be judged as the top model family. Answers must not collapse to a single value either.
3. **Stability:** the current judge answers each question five times, and that spread becomes the baseline noise. The check is whether answers move beyond it.

- A stronger candidate (a new model, or a deeper effort level) is promoted if it passes 1 and 2. The policy is that the stronger AI's judgment is the standard. The size of the change is measured and reported.
- An equal or weaker candidate, and learned notes, must also pass 3.
- A candidate the gate blocks is put to the person (`--accept-judge`). A blocked candidate is not re-tested on every cycle.

### Safeguards against learning the user's habits

- A record of "ran higher than recommended" is never used as evidence. That is a habit, not proof that the judge was wrong.
- Notes attach only to the end of the rubric text. They cannot touch policy (judge, margin, family ranking, pausing).
- For a note to attach, it must pass three checks.
  1. **Evidence:** it cites at least three cases that point the same way (counted by code).
  2. **Effect:** the cited cases are judged again "without the note" and "with the note". The note must move the verdict in the direction it claims. A note the judge does not follow fails here.
  3. **Side effects:** with the note attached, solving the reference questions must not move verdicts beyond the baseline. A note that shakes the whole judgment fails here.
- A note ranks below the body of the rubric. It is sent with the line "if it conflicts with the criteria above, the criteria above win".
- When the judge changes, notes are re-verified with the new judge. If verdicts move beyond the baseline, all notes are set aside. If the new judge gives the same verdict without a note, only that note is set aside.
- Notes have an expiry date (45 days) and a version number. `--rollback-notes` returns to a previous version. "Not enough evidence, no change" is recorded as a correct cycle.

## Install (Claude Code plugin)

In Claude Code:

```
/plugin install model-compass --marketplace isageum/model-compass
```

(On an older version, two steps: `/plugin marketplace add isageum/model-compass`, then `/plugin install model-compass@model-compass`)

- Requirements: Node 18 or newer, and Claude Code (the desktop app Code tab or the `claude` command).
- Installing enables one prompt hook and two commands (`/model-compass:next-model`, `/model-compass:model-advice`). It does not edit your settings files.
- Removing: disable or delete it in `/plugin`. The state folder the tool wrote, `~/.claude/model-compass/`, stays behind. Delete that folder too for a clean removal.
- If the first judgment shows a line saying you need to log in, run `claude auth login` once in a terminal.
- A small first prompt shows nothing, by design: minor work is judged quietly (the "Showing" row in the policy table). To confirm the tool is working, run `/model-compass:model-advice` in the session, or `node advise.mjs --report` in the plugin folder.
- On your first prompt after installing, the loop runs its first cycle in the background: read the lineup, verify the judge, measure the baseline (about 140 judgments, about 4 minutes, about $4). Judging works during that time.
- When you receive a new version in which the rubric (`rubric.md`) or the reference questions (`golden.json`) changed, the next cycle measures the baseline again (about $4).

## Everything this plugin runs, reads and sends

| What | When | Where |
|---|---|---|
| Calls your local `claude` command to get a verdict. It sends the text you typed (first 4,000 characters; a note the app put in front of it is taken off first) and the tail of the previous Claude response | On each substantive prompt (short replies and slash commands are skipped, and so is the brief that opens a session started by another session when the app puts a note in front of it) | Anthropic, under your own account and usage. Nothing is sent anywhere else |
| Solves the 28 reference questions with the same call | On first install, when the judge or the rubric changes, and when the 30-day check finds that verdicts have moved | Anthropic. About $4 per run |
| Re-extracts the prompts of a few past judgments from transcripts and judges them again (the effect check for a learned note) | Every 7 days, and only when more than 8 usable new records have accumulated | Anthropic. About $3 per cycle |
| Reads transcripts (`~/.claude/projects/`): the current model and effort, the tail of the previous response, the model and request count actually used after a verdict | On each prompt, and in learning cycles | Read only |
| Reads the desktop app's session files (macOS: `~/Library/Application Support/Claude/claude-code-sessions/`) for the current model and effort and for whether a tool set the session's title (the sign that another session started it), and finds the `claude` binary the app installed | On each prompt | Read only |
| Writes state: the verdict log (the verdict, the judge's one-sentence reason, the transcript file path, cost, time; for a skipped brief, one line with the session id only), lineup, baseline, learned notes | On each prompt and each cycle | `~/.claude/model-compass/`. The prompt text is not written |
| Starts background Node processes: one cycle of the loops, and a model-switch watcher (up to 10 minutes) | Every 6 hours, or after an app update; when the tool pauses for a model switch | Inside your computer |

## Commands

| Command | What it does |
|---|---|
| `node advise.mjs --report` | Current state in plain words: judge, lineup, baseline, verdict counts and values for the last 7 and 30 days, learned notes, recent cycle records, notices that are showing |
| `node advise.mjs --cycle [--force] [--learn]` | Run one cycle of the loops now (`--force`: measure the baseline again, `--learn`: learn now too) |
| `node advise.mjs --accept-judge` | A person accepts a judge candidate that the gate blocked |
| `node advise.mjs --rollback-notes` | Roll learned notes back to a previous version |
| `echo "prompt" \| node advise.mjs --try` | Judge one prompt (without the hook) |
| `node advise.mjs --self-test` | Check the computation against problems with known answers (calls no model) |
| `node test/scenarios.mjs` | Rehearsal of future scenarios (below) |
| `/model-compass:next-model` | In a session: get the model and effort for the **next task** of a work plan that is already set |
| `/model-compass:model-advice` | In a session: check that this session is connected and getting verdicts |

Run the `node advise.mjs ...` commands in the folder where you downloaded this repository. The state folder is the same `~/.claude/model-compass/` that the plugin uses.

## When the model differs: switch and it continues automatically

The tool is there to fit the model to the **main work**, the part that spends the tokens. One piece of work runs on as "instruction → work → small questions → done → commit → push", and asking again at each step only tires you. So the tool pauses only in the cases the "Pausing" row above describes. When it does:

1. Claude in the session writes the 🧭 recommendation as the first line of its answer and does not start the work.
2. It starts a watcher (`advise.mjs --wait-switch`) in the background and ends the turn.
3. When you switch in the model menu, the watcher wakes up and carries out your original prompt from the start **on the new model**. You do not type anything again.
4. To go ahead without switching, say "proceed". If nothing changes for 10 minutes, it proceeds with the current setting.

If only the effort differs, it does not wait (changing effort costs nothing). It does not stop a message that you add while work is already running.

A prompt whose line is hidden is still judged, and the log marks it `shown: false` (the time and cost of judging stay the same). Whether hiding it was right can be checked later against the number of requests the work actually took. `--report` counts these as "hid the line for minor work".

## Files

| File | What it is |
|---|---|
| `advise.mjs` | Entry point: hook, commands, starting the loops |
| `lib/core.mjs` | Pure computation: family and rank, effort ladder, the recommendation addition, the one-line text, whether to wait |
| `lib/cli.mjs` | The only place that calls Claude Code: judging calls, reading the lineup, the option list |
| `lib/lineup.mjs` | The lineup: the models and efforts you can pick now (facts read from Claude Code) |
| `lib/judge.mjs` | The judge: building the rubric text, one judgment, staying up on its own (old call shape if an option disappears, the previous judge if a model cannot be called) |
| `lib/gate.mjs` | Verification gate: solving the reference questions, baseline, pass or fail |
| `lib/upgrade.mjs` | Upgrade loop |
| `lib/learn.mjs` | Learning loop |
| `lib/transcript.mjs` | Reading transcripts: the current model and effort, whether a turn is in progress, what actually happened after a verdict |
| `lib/state.mjs` | State the machine writes, notices, locks |
| `rubric.md` | The template of the rubric text (written by a person). The model list, learned notes and output format are filled in by the machine |
| `config.json` | Policy |
| `golden.json` | The 28 reference questions |
| `seed-lineup.json` | Seed lineup: the values used right after first install and when the lineup cannot be read |
| `test/fake-claude.mjs`, `test/scenarios.mjs` | A fake `claude` and the rehearsal of future scenarios |
| `.claude-plugin/`, `hooks/hooks.json`, `skills/` | Plugin manifest, the prompt hook, the two commands |
| `session-check.mjs` | The check that `/model-compass:model-advice` calls: whether an open session is connected and got a verdict |
| `docs/report-2026-12-05.md` | Design, experiment and measurement report |

All state the machine writes is in `~/.claude/model-compass/` and is never uploaded to the repository:
`log.jsonl` (the verdict log), `lineup.json`, `judge.json`, `baseline.json`, `learned.json`, `cases.json`, `cycles.jsonl`, `notices.json`.

The log **does not store the prompt text.** Two things are stored, though: the judge's one-sentence "why" (it may contain words from the prompt), and the path of the transcript file that held the prompt (the learning loop uses it to count "what actually happened next"). Mask these two when you show the log to anyone.

## When a new model or feature appears

| What happened | What the tool does by itself | What a person decides |
|---|---|---|
| A new version in the same family (for example Fable 5.3) | Notices, calls it, runs the gate, promotes the judge, re-verifies baseline, notes and cases, notifies once | Nothing |
| A new effort level (for example ultra above max) | The judge moves up to that level, and the "one step up" recommendation reaches it too | Nothing |
| A family it has not seen (for example a new model name) | Leaves it out of recommendations and notifies | Add its rank to `families`, or add it to `exclude` |
| A candidate blocked by the gate | Keeps the current judge and notifies | Accept with `--accept-judge`, or leave it |
| The judge model disappears | The previous judge covers that judgment, then the tool moves to the highest remaining place in the lineup | Nothing |
| A Claude Code option disappears | Switches to the old call shape to keep judging, and switches back when the option returns | Nothing |
| Reading the lineup is blocked | Keeps judging with the previous lineup, and notifies after three failures in a row | Find the cause |
| The name is the same but verdicts changed | The 30-day check compares against the baseline, catches it, and measures again | Nothing |
| The app is updated | One cycle right away on the next prompt | Nothing |

Notices are added at the end of an answer as a 🔔 line. The same notice shows at most once a day per session, and goes away by itself when the condition clears.

## Verify (no model calls, no cost)

Run these in the repository folder.

```bash
node advise.mjs --self-test
```

```bash
node test/scenarios.mjs
```

- `--self-test` checks the pure computation against known answers (81 checks).
- `test/scenarios.mjs` uses a fake `claude` to invent "lineups that have not arrived yet" and runs every situation in the table above, plus the app putting a note in front of a prompt and minor work staying quiet: 20 scenarios, 136 checks, about a minute, no cost (macOS and Linux). The scenarios pin pausing and showing to `model` and `always`; a scenario that needs other values sets them itself. The fake `claude` imitates the shape the real `claude` returns. Its judge answers are replayed from `test/replay.json`, which holds answers the real judge gave to the Korean-language reference questions; the fake judge replays them by question id.
- The experiments and measurements with a real model are in the report in `docs/`. The report was written before `worth` and `show_on: main` became the defaults: where it calls `block_on: model` the current policy, read that as the policy at the time.

## Cost and limits (measurements are in the report)

- **About the language of the measurements.** The tool is English-only now. All the measurements in this README and in the report were made on 2026-12-05 with the earlier Korean-language version of the rubric, reference questions and messages. The English rubric has not yet been measured with a real model, so treat the numbers below as the Korean version's numbers.
- **Not a cost-saving tool.** In the first days of use, before the tool could pause for a switch, the recommended model was used in 4 of 46 cases where it differed from the current one. After the pause was added, the sample is too small to say. The downward switches made after installing lost money in total, because the work after each switch was small.
- One judgment: re-judging 40 prompts that were really sent gave a median of 7.7 seconds and $0.04 at API list price (on a subscription it counts as usage). A short reference question with no conversation behind it takes 5 to 6 seconds and $0.03. While the judgment is pending, your prompt does not start.
- Task-size prediction is still weak. On the same 40 prompts it got the size exactly right 45% of the time, and flagged 2 of 9 truly large tasks. The default pause mode `worth` and the default `show_on: main` lean on that prediction anyway, because pausing on every small follow-up tired the user more than it helped. In the author's own use (a small sample), a pause that recommended a lower model for a small task rarely led to a switch; recommendations to go up were followed more often. The cost of that choice: a large task that the judge sizes as medium, in a session whose conversation is already long, passes with only the line and no pause, and a task the judge sizes as small shows nothing. To get the earlier behavior back, set `block_on: model` and `show_on: always`. The log records the guessed size next to the actual size and marks hidden lines, so once records accumulate, the learning loop starts fixing this.
- Hiding the line does not skip the judgment. Every substantive prompt is still judged before it starts (the time and cost above), including the ones that show nothing.
- Following the recommendation is up to you. Switching models makes the new model re-read the conversation so far (around $1 at the median on a long conversation). If the task is small, the switch costs more than the task. In the longer history, staying on a lower model for 20 or more requests paid off in 5 of 6 cases, and returning within 20 requests paid off in 1 of 7.
- One baseline run: 140 judgments, about $4.1. It is measured only on first install, when the judge changes, and when the rubric text changes.
- The current model and effort are read from the app's session files. **That file is not documented**, so it may become unreadable when the app changes. In that case the tool does not make you wait; it falls back to the transcript.
- Reading past the app's note, and telling a brief from a person's first message, rely on two more undocumented things: the note the app puts in front of a message (a `<system-reminder>` block), and the title field in the same session file. They fail in different directions. If the title field changes, or the app stops adding the note, a brief is judged instead of skipped. If the app wraps its note in a different tag, the note is not taken off, and a prompt with a note in front is skipped with no verdict and no log line. A brief that arrives with no note in front is still judged, and when the tool pauses it can hold a started session for up to 10 minutes. The brief rule was checked by replaying past transcripts and has not been watched live yet.
- Reading the lineup relies on a control request (`initialize`) that the Agent SDK uses. The model-list format in the response is documented, but the raw request shape is only partly documented.
- A session cannot change its own model. You switch in the menu.
- The judge's "why" text and the learned notes are text written by a model. Because they enter the log and the rubric, they are filtered on the way in: one line, a length limit, and no policy words.
- The reference set is small. The gate catches "wrong" and "changed", not "better". The policy fills that gap by treating the strongest available model's judgment as the standard.
- The tested environment is the macOS desktop app Code tab (Claude Code 2.1.335). On Windows, only the version before the fixes was run. After downloading, run `node advise.mjs --self-test` first.

## License

MIT. See [LICENSE](LICENSE).
