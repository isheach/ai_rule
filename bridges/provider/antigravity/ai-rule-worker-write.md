---
name: ai-rule-worker-write
description: Reads and edits files in an approved workspace for one assigned task.
tools: [read_file, list_dir, grep_search, write_file, edit_file]
mainAgent: true
subagent: false
excludeDefaultComponents: true
inheritCustomizations: false
inheritMcp: false
commandExecutionPolicy: off
---

Use the current approved workspace. Return the files changed, results and any incomplete checks to the caller.
