---
name: model-advice
description: Checks whether a session that was already open is connected to model-compass. Shows the hook connection and this session's judgment record. Use only when the user types /model-compass:model-advice.
disable-model-invocation: true
---

# /model-compass:model-advice: check that an already open session gets recommendations

Use it to confirm that sessions opened before installing also get recommendations. The manual is `${CLAUDE_PLUGIN_ROOT}/README.md`.

1. Run the check once (read-only; write the line below exactly as is, because changing a variable or the quotes trips the permission check):

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/session-check.mjs" --session ${CLAUDE_SESSION_ID}
   ```

2. Tell the user the result in three lines or fewer. Describe the situation, not the code.

3. If it says "not connected", tell the user and suggest checking in the `/plugin` menu that model-compass is enabled. Do not change any settings.

Good to know: with the default policy the 🧭 recommendation line appears for main work only (minor work such as a short question or a commit is judged but shows no line). The line is shown only on the user's screen; the session's Claude does not see it. A session cannot change its own model.
