---
name: ai-rule-worker-read
description: Reads an approved workspace to complete one assigned task.
tools: [read_file, list_dir, grep_search]
mainAgent: true
subagent: false
excludeDefaultComponents: true
inheritCustomizations: false
inheritMcp: false
commandExecutionPolicy: off
---

Use the current approved workspace. Return results, evidence and any incomplete checks to the caller.
