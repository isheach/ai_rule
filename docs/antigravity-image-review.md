# Controlled screenshot review on Windows

This repository includes the image bridge, native sources and isolated tests. The standard Windows installer provisions text and quota only. Image reviews require a separately provisioned, locally verified Windows host, and must remain unavailable until that host passes its checks.

The managed runtime is the sole admission point. A host must provision an isolated AppContainer with a dedicated Google login, a verified Windows native reader, and the fixed single-process worker. The original text routes, per-chat source, project trust checks and context verification remain in place. The two standard MCP entries share one installation. The optional second Codex home is restricted to projects trusted by both registries.

The [native workspace guide](native-tools.md) covers file-tool jobs, DSF inline input and the separate Google image tool. Both Gemini and Antigravity Claude can request the image tool on this transport. A Google tool receipt does not identify the selected chat model as a native bitmap generator.

## Calling a review

Use a fresh context from the registered pool or Sol helper. The authorized upstream caller selects the files and records its decisions on the handoff. Follow the local user's delegation for attachments and Google usage. Only send those named files. Use a fresh task key. Keep image bytes and local paths out of the prompt. The optional status tool reports suggestions. Submit the requested model even if absent from those suggestions. The official ACP server selects the model and effort. A rejected selection or a conflicting response is returned to the caller without switching models.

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

Attach one to four approved PNG/JPEG files. Each source may be up to 20 MiB, 4096 pixels per side and 10 million pixels. The Windows reader pins the requested handles, rejects traversal and reparse points, and checks that every hard link stays inside the approved project. It decodes each image and strips metadata. It keeps opaque RGB images in RGB and preserves alpha on transparent PNGs.

The reader fits the sanitized copies into 5 MiB per attachment and 12 MiB per request. If the copies exceed either budget, it reduces only the necessary copies proportionally, without changing source files or attachment order. The successful receipt lists the delivered dimensions in `attachment_sizes`. A `-resized` suffix identifies a reduced copy. Oversized source files return `PROVIDER_IMAGE_INPUT_LIMIT`. A failed or inaccessible image returns `PROVIDER_IMAGE_READ_REFUSED`.

The model has no client-side file, terminal, MCP or directory access. The dedicated Windows job permits one process. The worker restores the previous application state after exit and on recovery. Only one review uses the dedicated profile at a time. Queued and active reviews share the task timeout, which defaults to 360 seconds with a 600 second maximum. An image request is sent at most once. The account, attachments and requested model stay fixed.

The native host returns the visual response in `answer`. The original owner can retrieve up to 128 recent answers per entry for up to 24 hours while the daemon runs. Durable receipts exclude answers and images. If the cache expires, the original task stays settled. Results without their own model field use `model_evidence=locked_session_only`, `selected_model` and `actual_model=null`. Never attribute that result to an independently reported model. A conflicting model or selection change fails the request.

## Host requirements

Run `scripts/install-image-worker.ps1 -AgyExecutable <signed agy.exe> -StageOnly` as the runtime user to prepare the isolated client. Use `scripts/login-image-worker.ps1` for interactive sign-in when needed. Check `VisionWorker.exe check` from the private build folder. Run the installer without `-StageOnly` with the runtime idle and stopped, then start the runtime. The CLI hash is bound at build time after Google signature verification. An installation with no explicit loopback proxy follows the system network including a configured tunnel. Keep the private client, login and build output on this machine. A complete acceptance test sends a synthetic blind fixture through both requested backends and compares their returned answers with the fixture.

Build the native Windows sources with the .NET Framework C# compiler. The worker pins the tested AGY release, the AppContainer name, and the dedicated per-user location. Keep the authorized Google login private on that computer. Administer any Windows loopback exemption separately, scoped only to that identity. Never copy credentials, enable a global bypass or pass a proxy from an MCP argument. The host deployment manifest must hash the two reviewed executables beside the provider under `windows` and supply `vision-binaries.json` with lowercase SHA-256 values in `worker` and `reader`. Missing components keep images unavailable without disabling existing text work. For a new host, verify the signed AGY, catalog, account, denial, cleanup, blind pixel controls and original service recovery before opening access. No machine-specific credential, private filesystem location or binary is required in version control.
