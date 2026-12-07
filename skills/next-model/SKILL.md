---
name: next-model
description: In long work with an already decided task order, gets a recommended Claude model and effort level for the "next task". Use when the user types /model-compass:next-model, or asks for the next task's model and effort, for example "recommend a model for the next task (step)" or "which model suits the next step in the task order?". The on-screen hook already recommends for the current instruction itself; this command judges the next task, which has not started yet.
argument-hint: "[task number or name (omit for the next one in order)]"
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/advise.mjs" --task *)
---

# /model-compass:next-model: the model and effort for the next task in the order

In long work where the task order is already decided, this command gets the model and effort that fit the next task before it starts. The manual is `${CLAUDE_PLUGIN_ROOT}/README.md`.

The same judge as the on-screen hook (the highest model at its deepest effort) does the judging. You only find and summarize the next task. **You do not judge it yourself.**

1. **Find the next task.** Look in this order and use the first one you find.
   - If the user gave a number or name as an argument (`$ARGUMENTS`), that task.
   - The first unfinished task in this session's task list (the plan shown in the app) or in an order already settled in the conversation.
   - The next item in the project's handoff or roadmap documents (for example handoff notes, `ROADMAP`, `docs/handoff*`, a to-do list).
   If two or more candidates make it ambiguous, pick the first in order and say in one line that you picked it. If you cannot find the next task, do not judge; ask the user what comes next.

2. **Write a 2 to 4 sentence description for the judge.** The judge cannot see this session, so write it so the description alone is enough to decide.
   - What it does (in terms of the real situation), and what it touches (files, number of systems, scope)
   - Whether it is hard to undo (destroying data, payments, security, publishing externally, deployment)
   - Whether it involves tracking down an unknown cause or making design decisions, or just doing what is already decided
   - Whether it is big enough to warrant several subagents

3. **Call the judge.** Use the lines below as they are, changing only the description:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/advise.mjs" --task --session ${CLAUDE_SESSION_ID} <<'TASK'
   (the description from step 2)
   TASK
   ```

4. **Tell the user and stop.** In three lines or fewer:
   - One line on what the next task is
   - The 🧭 recommendation line from the output, exactly as printed (and any 🔔 lines)
   - This sentence: Switch the model or effort, then say "proceed" and I will start.

   **Do not start the next task.** If you start, the work runs on the current model and the recommendation is wasted. Start when the user has switched and says to proceed.

Good to know: a session cannot change its own model or effort; the user switches them in the on-screen menu. If judging fails, pass on the reason from the output as is.
