# Controlled screenshot review on Windows

This repository includes the image bridge, native sources and isolated tests. The standard Windows installer provisions text and quota only. Image reviews require a separately provisioned, locally verified Windows host, and must remain unavailable until that host passes its checks.

The managed runtime is the sole admission point. A host must provision an isolated AppContainer with a dedicated Google login, a verified Windows native reader, and the fixed single-process worker. The original text routes, per-chat source, project trust checks and context verification remain in place. The two standard MCP entries share one installation. The optional second Codex home is restricted to projects trusted by both registries.

## Calling a review

Use the registered pool or Sol helper to issue a fresh context for the current chat. Check `get_image_review_status` using that context. Existing workers stay with their owners. Request a fresh image session with a unique nonsecret key, explicit consent to send exactly the named images, and an explicit Google usage decision. Usage may follow a machine-level delegation recorded in the effective local AGENTS; image consent is always per task and per named file. Work only from the trusted project directory. Never place the contents of an image, absolute screenshot paths or secrets in the prompt.

Image consent and usage consent are separate gates. `acceptImageAttachments:true` covers only the named attachments for this task; it never widens the image set or authorizes other content. The task and images must still be allowed to leave the machine. Where the effective local AGENTS delegates the Google usage decision to Sol, Sol may pass `acceptAntigravityUsage:true` without asking again for usage; otherwise the user must authorize that task. Neither flag defaults to true. `Antigravity Claude` here is a direct Antigravity backend, not an API `providerChildren` peer.

For a verified subscription Sol worker, the input to `run_pool_task` has this shape.

```json
{
  "context": "<fresh reference>",
  "cwd": "<authorized directory for this chat>",
  "backend": "Antigravity Claude",
  "model": "claude-opus-5-5-high",
  "capability": "text-only",
  "permissionMode": "read-only",
  "imageAttachments": [{"relativePath":"review/ui.png"}],
  "acceptImageAttachments": true,
  "acceptAntigravityUsage": true,
  "prompt": "Review the spacing, button placement and visual hierarchy.",
  "idempotencyKey": "<new safe key>"
}
```

Use the original dispatch path and caller permissions. A user-selected direct root can specify its authorized `dispatchVia` value. A pending Sol handoff must not silently become a direct call. The Sol entry takes `goal` and `acceptance` in place of `prompt` and requires an authorized direct path or an authenticated Sol caller. This is a direct Google review. It never purchases an extra OpenAI coordination request. The other backend is `Gemini`. Use an exact registered identifier or the current chat’s allowed Gemini settings. Use `start_*`, `get_*`, `wait_*` and `cancel_*` with the original key and owner as needed. After an interruption query the original key, including when delivery is uncertain.

A chat with an older cached tool list can use `node <installed bridges/provider/vision-cli.mjs> pool status --config <registered pool config>`. Choose `sol` and the original Sol config for that entry. For `run`, `start`, `get`, `wait` or `cancel`, pass one JSON object via stdin, omitting `context`. The helper derives it from the current host and calls the installed server. It never accepts a caller-specified chat ID. Do not log stdin.

## Privacy and validation

Only one to four PNG/JPEG attachments under the approved directory are allowed. Limits are 5 MiB per file, 12 MiB total, 4096 pixels per side and 10 million pixels per image. The native reader checks handles, denies traversal, links and reparse points, decodes and re-encodes the bytes, and strips metadata. The model has no client-side file, terminal, MCP or directory access. The dedicated Windows job permits one process. The worker restores the previous application state after exit and on recovery. Only one review uses the dedicated profile at a time. Queued and active reviews share the task timeout, capped at 150 seconds. No automatic retry, account change, text fallback or alternate model.

A successful response includes a verdict and an allowlisted set of findings with image index, screen area, issue, priority and proposed action. Present these in the user’s language. Raw OCR, provider prose and images are excluded from receipts. A response without its own model field uses `model_evidence=locked_session_only`, `selected_model` and `actual_model=null`. Never attribute that result to an independently reported model. A conflicting model or a selection change fails the request. Google may restrict third-party availability by client.

## Host requirements

Build the native Windows sources with the .NET Framework C# compiler. The worker pins the tested AGY release, the AppContainer name, and the dedicated per-user location. Keep the authorized Google login private on that computer. Administer any Windows loopback exemption separately, scoped only to that identity. Never copy credentials, enable a global bypass or pass a proxy from an MCP argument. The host deployment manifest must hash the two reviewed executables beside the provider under `windows` and supply `vision-binaries.json` with lowercase SHA-256 values in `worker` and `reader`. Missing components keep images unavailable without disabling existing text work. For a new host, verify the signed AGY, catalog, account, denial, cleanup, blind pixel controls and original service recovery before opening access. No machine-specific credential, private filesystem location or binary is required in version control.
