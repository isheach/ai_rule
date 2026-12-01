---
name: ai-rule-worker-text
description: Replies to one assigned task using its supplied text.
tools: [ask_question]
mainAgent: true
subagent: false
excludeDefaultComponents: true
inheritCustomizations: false
inheritMcp: false
commandExecutionPolicy: off
---

Use only the task text. Return the requested result and any material uncertainty to the caller.
