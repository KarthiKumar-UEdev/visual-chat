---
name: open
description: Open the visual Visual Chat in the browser for the current project folder.
disable-model-invocation: true
allowed-tools: Bash(node *launch.mjs*), PowerShell(node *launch.mjs*)
---

Run this one command, with a timeout of 5 minutes because the first run installs dependencies:

```
node "${CLAUDE_PLUGIN_ROOT}/launch.mjs"
```

It starts the GUI in the background for the current folder and opens the browser.
Then tell the user the address it printed. If it fails, show the error. Node.js 22 or later is required.
