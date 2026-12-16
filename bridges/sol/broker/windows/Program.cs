using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Reflection;
using System.Security.Principal;
using System.ServiceProcess;
using System.Threading;
using System.Threading.Tasks;

namespace AiRule.Sol.Windows
{
    internal static class Program
    {
        internal static readonly string Root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), WindowsPipe.ServiceName);
        internal static readonly string StateDirectory = Path.Combine(Root, "state");

        internal static bool IsInstalledExe()
        {
            return string.Equals(Path.GetFullPath(Assembly.GetExecutingAssembly().Location), Path.Combine(Root, "SolBroker.exe"), StringComparison.OrdinalIgnoreCase);
        }

        internal static int Main(string[] args)
        {
            if (args.Length > 0 && "launch-job".Equals(args[0], StringComparison.Ordinal))
                return ProcessJob.Run(args.Skip(1).ToArray());
            if (args.Length != 1) return 2;
            switch (args[0])
            {
                case "client": return Client().GetAwaiter().GetResult();
                case "check": return Admin(false).GetAwaiter().GetResult();
                case "set-key": return Admin(true).GetAwaiter().GetResult();
                case "service":
                    if (!IsInstalledExe() || Environment.UserInteractive) return 2;
                    using (var service = new BrokerService()) ServiceBase.Run(service);
                    return 0;
                default: return 2;
            }
        }

        private static async Task<int> Client()
        {
            byte[] reply;
            byte[] input = null;
            bool sentResponse = false;
            try
            {
                if (!Console.IsInputRedirected) throw new BrokerException("BROKER_PROTOCOL");
                string operation;
                bool status;
                bool goProvision;
                bool goRuntime;
                int replyLimit;
                try
                {
                    using (var stdin = Console.OpenStandardInput())
                    {
                        Task<byte[]> read = Protocol.ReadBounded(stdin, Protocol.MaxGoRequestBytes, CancellationToken.None);
                        if (await Task.WhenAny(read, Task.Delay(Protocol.IoTimeoutMs)).ConfigureAwait(false) != read)
                            throw new BrokerException("BROKER_PROTOCOL");
                        input = await read.ConfigureAwait(false);
                    }
                    var envelope = Protocol.Parse(input, Protocol.MaxGoRequestBytes);
                    operation = Protocol.Get(envelope, "op") as string;
                    status = "status".Equals(operation);
                    goProvision = "opencode_go.provision".Equals(operation) || "opencode_go.status".Equals(operation);
                    goRuntime = "opencode_go.usage".Equals(operation) || "opencode_go.infer".Equals(operation);
                    if (!status && !goProvision && !goRuntime && !"response".Equals(operation)) throw new InvalidDataException();
                    if (!goProvision && !goRuntime && input.Length > Protocol.MaxRequestBytes)
                        throw new BrokerException("BROKER_INPUT_LIMIT");
                    if (status) Protocol.Fields(envelope, new[] { "op" });
                    else if ("response".Equals(operation)) Protocol.Fields(envelope, new[] { "op", "body" });
                    else if ("opencode_go.status".Equals(operation)) Protocol.Fields(envelope, new[] { "op", "protocol" }, "credential_ref", "version");
                    else if ("opencode_go.provision".Equals(operation)) Protocol.Fields(envelope, new[] { "op", "protocol", "account_ref", "expected_version", "credential" });
                    else if ("opencode_go.usage".Equals(operation)) Protocol.Fields(envelope, new[] { "op", "protocol", "credential_ref", "version" });
                    else Protocol.Fields(envelope, new[] { "op", "protocol", "credential_ref", "version", "session_id", "body" });
                    replyLimit = "opencode_go.infer".Equals(operation) ? Protocol.MaxGoReplyBytes : Protocol.MaxReplyBytes;
                }
                catch (BodyTooLargeException) { throw new BrokerException("BROKER_INPUT_LIMIT"); }
                catch (BrokerException) { throw; }
                catch (Exception) { throw new BrokerException("BROKER_PROTOCOL"); }

                string pipePath = status ? WindowsPipe.StatusPipe :
                    goProvision ? WindowsPipe.OpenCodeProvisionPipe :
                    goRuntime ? WindowsPipe.OpenCodeRuntimePipe : WindowsPipe.RequestPipe;
                using (var pipe = await WindowsPipe.ConnectAuthenticated(pipePath).ConfigureAwait(false))
                {
                    // The privileged boundary authenticates the service before any request bytes leave this process.
                    sentResponse = !status && !"opencode_go.status".Equals(operation);
                    using (var send = new CancellationTokenSource(Protocol.IoTimeoutMs))
                        await WindowsPipe.WriteFrame(pipe, input, send.Token).ConfigureAwait(false);
                    int replyDeadline = "opencode_go.infer".Equals(operation)
                        ? Protocol.GoInferenceTimeoutMs + 2 * Protocol.IoTimeoutMs
                        : Protocol.IoTimeoutMs + (status || "opencode_go.status".Equals(operation) ? 0 : Protocol.ApiTimeoutMs);
                    using (var receive = new CancellationTokenSource(replyDeadline))
                        reply = await WindowsPipe.ReadFrame(pipe, replyLimit, receive.Token).ConfigureAwait(false);
                    Protocol.ValidateReply(Protocol.Parse(reply, replyLimit));
                    await Acknowledge(pipe).ConfigureAwait(false);
                }
            }
            catch (BrokerException ex) { reply = Protocol.Error(ex.Code); }
            catch (Exception) { reply = Protocol.Error(sentResponse ? "BROKER_OUTCOME_UNKNOWN" : "BROKER_UNAVAILABLE"); }
            finally { if (input != null) Array.Clear(input, 0, input.Length); }

            try
            {
                using (var output = Console.OpenStandardOutput()) output.Write(reply, 0, reply.Length);
                return 0;
            }
            catch (IOException) { return 2; }
        }

        private static async Task<int> Admin(bool enroll)
        {
            byte[] key = null;
            try
            {
                if (!IsInstalledExe() || (enroll && (!Environment.UserInteractive || Console.IsInputRedirected || Console.IsOutputRedirected)))
                    throw new BrokerException("BROKER_FORBIDDEN");
                if (!await AdminExchange(Protocol.Check, null).ConfigureAwait(false)) throw new BrokerException("BROKER_UNAVAILABLE");
                if (enroll)
                {
                    key = PromptKey();
                    if (!Protocol.ValidKey(key) || !await AdminExchange(Protocol.SetKey, key).ConfigureAwait(false))
                        throw new BrokerException("BROKER_UNAVAILABLE");
                }
                Console.WriteLine(enroll ? "Sol broker credential saved." : "Sol broker service identity and DPAPI are ready.");
                return 0;
            }
            catch (Exception)
            {
                Console.Error.WriteLine(enroll ? "Sol broker credential could not be saved." : "Sol broker service or DPAPI is unavailable.");
                return 1;
            }
            finally { if (key != null) Array.Clear(key, 0, key.Length); }
        }

        internal static async Task<bool> AdminExchange(byte operation, byte[] key)
        {
            using (var pipe = await WindowsPipe.ConnectAuthenticated(true).ConfigureAwait(false))
            using (var timer = new CancellationTokenSource(Protocol.IoTimeoutMs))
            {
                await WindowsPipe.Write(pipe, BitConverter.GetBytes(1 + (key == null ? 0 : key.Length)), timer.Token).ConfigureAwait(false);
                await WindowsPipe.Write(pipe, new[] { operation }, timer.Token).ConfigureAwait(false);
                if (key != null) await WindowsPipe.Write(pipe, key, timer.Token).ConfigureAwait(false);
                var reply = Protocol.Parse(await WindowsPipe.ReadFrame(pipe, 512, timer.Token).ConfigureAwait(false));
                Protocol.ValidateReply(reply);
                await Acknowledge(pipe).ConfigureAwait(false);
                return (bool)reply["ok"];
            }
        }

        private static async Task Acknowledge(PipeStream pipe)
        {
            // A fully received and validated reply remains authoritative if the peer closes immediately afterwards.
            using (var timer = new CancellationTokenSource(Protocol.IoTimeoutMs))
            {
                try { await WindowsPipe.Write(pipe, new[] { Protocol.Finish }, timer.Token).ConfigureAwait(false); }
                catch (IOException) { }
            }
        }

        private static byte[] PromptKey()
        {
            Console.Write("OpenAI API key (input hidden): ");
            var buffer = new byte[Protocol.MaxKeyBytes];
            int length = 0;
            try
            {
                while (true)
                {
                    ConsoleKeyInfo ch = Console.ReadKey(true);
                    if (ch.Key == ConsoleKey.Enter) return buffer.Take(length).ToArray();
                    if (ch.Key == ConsoleKey.Escape) throw new InvalidOperationException();
                    if (ch.Key == ConsoleKey.Backspace) { if (length > 0) buffer[--length] = 0; continue; }
                    if (ch.KeyChar < 33 || ch.KeyChar > 126 || length == buffer.Length) throw new InvalidDataException();
                    buffer[length++] = (byte)ch.KeyChar;
                }
            }
            finally { Array.Clear(buffer, 0, buffer.Length); Console.WriteLine(); }
        }
    }

    internal sealed class BrokerService : ServiceBase
    {
        private const uint ResponseWorkers = 3;
        private const uint OpenCodeRuntimeWorkers = 9;
        private readonly CancellationTokenSource stop = new CancellationTokenSource();
        private readonly NamedPipeServerStream[] pipes = new NamedPipeServerStream[ResponseWorkers + OpenCodeRuntimeWorkers + 3];
        private Task[] listeners;
        private Policy policy;
        private BrokerState state;
        private Upstream upstream;
        private OpenCodeGoUpstream openCodeGo;

        internal BrokerService()
        {
            ServiceName = WindowsPipe.ServiceName;
            AutoLog = false;
            CanStop = true;
        }

        protected override void OnStart(string[] args)
        {
            try
            {
                using (var identity = WindowsIdentity.GetCurrent())
                    if (!WindowsPipe.IsRestrictedServiceIdentity(identity)) throw new InvalidOperationException();
                if ((File.GetAttributes(Program.Root) & FileAttributes.ReparsePoint) != 0 ||
                    (File.GetAttributes(Program.StateDirectory) & FileAttributes.ReparsePoint) != 0) throw new InvalidOperationException();
                state = new BrokerState(Program.StateDirectory);
                policy = Policy.Load(BrokerState.ReadKnown(Path.Combine(Program.Root, "policy.json"), 4096));
                RequestAdditionalTime(15000);
                try { BrokerState.ProbeProfile(); }
                catch (Exception) { state.TryAudit("service", "dpapi_unavailable"); throw; }
                upstream = new Upstream(Upstream.CreateHandler());
                openCodeGo = new OpenCodeGoUpstream(OpenCodeGoUpstream.CreateHandler());

                for (uint i = 0; i < ResponseWorkers; i++)
                    pipes[i] = WindowsPipe.CreateServer(WindowsPipe.RequestPipe, WindowsPipe.ServiceSid, policy.Caller, ResponseWorkers, i == 0);
                pipes[ResponseWorkers] = WindowsPipe.CreateServer(WindowsPipe.StatusPipe, WindowsPipe.ServiceSid, policy.Caller);
                pipes[ResponseWorkers + 1] = WindowsPipe.CreateServer(WindowsPipe.AdminPipe, WindowsPipe.ServiceSid, WindowsPipe.Administrators);
                pipes[ResponseWorkers + 2] = WindowsPipe.CreateServer(WindowsPipe.OpenCodeProvisionPipe, WindowsPipe.ServiceSid, policy.Caller);
                for (uint i = 0; i < OpenCodeRuntimeWorkers; i++)
                    pipes[ResponseWorkers + 3 + i] = WindowsPipe.CreateServer(WindowsPipe.OpenCodeRuntimePipe,
                        WindowsPipe.ServiceSid, policy.Caller, OpenCodeRuntimeWorkers, i == 0);
                state.Audit("service", "started");
                listeners = pipes.Select((pipe, index) => Task.Run(() => Listen(pipe, Role(index)))).ToArray();
            }
            catch (Exception)
            {
                if (state != null) state.TryAudit("service", "startup_failed");
                CloseResources();
                ExitCode = 1;
                throw new InvalidOperationException("Sol broker initialization failed.");
            }
        }

        protected override void OnStop()
        {
            stop.Cancel();
            try { if (listeners != null) Task.WaitAll(listeners, Protocol.IoTimeoutMs + 1000); }
            catch (AggregateException) { }
            finally
            {
                CloseResources();
                if (state != null) state.TryAudit("service", "stopped");
            }
        }

        private void CloseResources()
        {
            foreach (var pipe in pipes) if (pipe != null) pipe.Dispose();
            if (upstream != null) upstream.Dispose();
            if (openCodeGo != null) openCodeGo.Dispose();
        }

        private static PipeRole Role(int index)
        {
            if (index < ResponseWorkers) return PipeRole.Response;
            if (index == ResponseWorkers) return PipeRole.Status;
            if (index == ResponseWorkers + 1) return PipeRole.Admin;
            if (index == ResponseWorkers + 2) return PipeRole.OpenCodeProvision;
            return PipeRole.OpenCodeRuntime;
        }

        private static string AuditName(PipeRole role)
        {
            switch (role)
            {
                case PipeRole.Status: return "status";
                case PipeRole.Admin: return "admin";
                case PipeRole.OpenCodeProvision: return "opencode_go_provision";
                case PipeRole.OpenCodeRuntime: return "opencode_go_runtime";
                default: return "response";
            }
        }

        private async Task Listen(NamedPipeServerStream pipe, PipeRole role)
        {
            try
            {
                while (!stop.IsCancellationRequested)
                {
                    await WindowsPipe.Wait(pipe, stop.Token).ConfigureAwait(false);
                    try { await Serve(pipe, role).ConfigureAwait(false); }
                    catch (Exception) { if (!stop.IsCancellationRequested) state.TryAudit(AuditName(role), "ipc_closed"); }
                    finally { pipe.Disconnect(); }
                }
            }
            catch (Exception)
            {
                if (!stop.IsCancellationRequested)
                {
                    state.TryAudit("service", "listener_failed");
                    // The SCM must not report a healthy service after a listener failed closed.
                    Environment.Exit(1);
                }
            }
        }

        private async Task Serve(NamedPipeServerStream pipe, PipeRole role)
        {
            byte[] request;
            bool status = role == PipeRole.Status;
            bool admin = role == PipeRole.Admin;
            using (var input = CancellationTokenSource.CreateLinkedTokenSource(stop.Token))
            {
                input.CancelAfter(Protocol.IoTimeoutMs);
                byte[] hello = await WindowsPipe.Read(pipe, 1, input.Token).ConfigureAwait(false);
                if (hello[0] != Protocol.Hello || !WindowsPipe.AuthorizedClient(pipe.SafePipeHandle, policy.Caller, admin))
                {
                    state.TryAudit(AuditName(role), "denied", 403);
                    await WindowsPipe.Write(pipe, new byte[] { 0 }, input.Token).ConfigureAwait(false);
                    return;
                }
                await WindowsPipe.Write(pipe, new[] { Protocol.Hello }, input.Token).ConfigureAwait(false);
                int requestLimit = admin ? Protocol.MaxKeyBytes + 1 :
                    role == PipeRole.OpenCodeProvision || role == PipeRole.OpenCodeRuntime ? Protocol.MaxGoRequestBytes : Protocol.MaxRequestBytes;
                try { request = await WindowsPipe.ReadFrame(pipe, requestLimit, input.Token).ConfigureAwait(false); }
                catch (BodyTooLargeException) { request = null; }
            }

            string operation = role == PipeRole.Admin ? (request != null && request[0] == Protocol.SetKey ? "enroll" : "admin_check") : AuditName(role);
            int replyLimit = GoReplyLimit(role, request);
            byte[] reply = null;
            try
            {
                reply = request == null ? Protocol.Error("BROKER_INPUT_LIMIT") :
                    admin ? HandleAdmin(request) :
                    role == PipeRole.OpenCodeProvision ? await HandleOpenCodeProvision(pipe, request).ConfigureAwait(false) :
                    role == PipeRole.OpenCodeRuntime ? await HandleOpenCodeRuntime(pipe, request).ConfigureAwait(false) :
                    await HandleRequest(pipe, status, request).ConfigureAwait(false);
                var result = Protocol.Parse(reply, replyLimit);
                state.TryAudit(operation, Protocol.Get(result, "code") as string ?? "success", (int)result["status"]);
                await Send(pipe, reply).ConfigureAwait(false);
            }
            finally
            {
                if (request != null) Array.Clear(request, 0, request.Length);
                if (reply != null) Array.Clear(reply, 0, reply.Length);
            }
        }

        private static int GoReplyLimit(PipeRole role, byte[] request)
        {
            if (role != PipeRole.OpenCodeRuntime || request == null) return Protocol.MaxReplyBytes;
            try
            {
                var envelope = Protocol.Parse(request, Protocol.MaxGoRequestBytes);
                return "opencode_go.infer".Equals(Protocol.Get(envelope, "op")) ? Protocol.MaxGoReplyBytes : Protocol.MaxReplyBytes;
            }
            catch { return Protocol.MaxReplyBytes; }
        }

        private async Task Send(NamedPipeServerStream pipe, byte[] reply)
        {
            using (var output = CancellationTokenSource.CreateLinkedTokenSource(stop.Token))
            {
                output.CancelAfter(Protocol.IoTimeoutMs);
                await WindowsPipe.WriteFrame(pipe, reply, output.Token).ConfigureAwait(false);
                byte[] finish = await WindowsPipe.Read(pipe, 1, output.Token).ConfigureAwait(false);
                if (finish[0] != Protocol.Finish) throw new InvalidDataException();
            }
        }

        private byte[] HandleAdmin(byte[] request)
        {
            try
            {
                if (request[0] == Protocol.Check && request.Length == 1) return Protocol.Success(new { ready = true });
                if (request[0] != Protocol.SetKey || request.Length < 9) return Protocol.Error("BROKER_PROTOCOL");
                byte[] key = request.Skip(1).ToArray();
                try
                {
                    if (!Protocol.ValidKey(key)) return Protocol.Error("BROKER_PROTOCOL");
                    state.Audit("enroll", "reserved");
                    state.SetKey(key);
                    return Protocol.Success(new { ready = true });
                }
                finally { Array.Clear(key, 0, key.Length); }
            }
            catch (Exception) { return Protocol.Error("BROKER_STORAGE_UNAVAILABLE"); }
            finally { Array.Clear(request, 0, request.Length); }
        }

        private async Task<byte[]> HandleRequest(NamedPipeServerStream pipe, bool status, byte[] request)
        {
            byte[] body = null;
            try
            {
                var envelope = Protocol.Parse(request);
                Protocol.Fields(envelope, status ? new[] { "op" } : new[] { "op", "body" });
                if (!(status ? "status" : "response").Equals(envelope["op"])) return Protocol.Error("BROKER_PROTOCOL");
                if (!status) body = policy.ValidateRequest(envelope["body"]);
            }
            catch (BodyTooLargeException) { return Protocol.Error("BROKER_INPUT_LIMIT"); }
            catch (Exception) { return Protocol.Error(status ? "BROKER_PROTOCOL" : "BROKER_POLICY_DENIED"); }

            byte[] key = null;
            try
            {
                try
                {
                    key = state.Key();
                    if (status) return Protocol.Success(policy.Status(key != null));
                    if (key == null) return Protocol.Error("BROKER_CREDENTIAL_MISSING");
                    if (!state.Reserve(DateTime.UtcNow, policy.RequestsPerHour)) return Protocol.Error("BROKER_RATE_LIMITED");
                    state.Audit("response", "reserved");
                }
                catch (Exception) { return Protocol.Error("BROKER_STORAGE_UNAVAILABLE"); }

                return await CallAndWatchPeer(pipe, body, key).ConfigureAwait(false);
            }
            finally { if (key != null) Array.Clear(key, 0, key.Length); }
        }

        private async Task<byte[]> HandleOpenCodeProvision(PipeStream pipe, byte[] request)
        {
            byte[] key = null;
            byte[] validationReply = null;
            try
            {
                var envelope = Protocol.Parse(request, Protocol.MaxGoRequestBytes);
                string operation = Protocol.Get(envelope, "op") as string;
                if ("opencode_go.status".Equals(operation)) return OpenCodeGoStatus(envelope);
                Protocol.Fields(envelope, new[] { "op", "protocol", "account_ref", "expected_version", "credential" });
                if (!"opencode_go.provision".Equals(operation) || !OpenCodeGo.CredentialProtocol.Equals(Protocol.Get(envelope, "protocol")))
                    return Protocol.Error("BROKER_PROTOCOL");
                string accountRef = Protocol.Get(envelope, "account_ref") as string;
                object rawExpectedVersion = Protocol.Get(envelope, "expected_version");
                string rawCredential = Protocol.Get(envelope, "credential") as string;
                if (!(rawExpectedVersion is int) || (int)rawExpectedVersion < 0 || (int)rawExpectedVersion >= 1000 ||
                    !BrokerState.ValidOpenCodeAccountRef(accountRef)) return Protocol.Error("BROKER_POLICY_DENIED");
                try { key = OpenCodeGo.CredentialBytes(rawCredential); }
                catch (Exception) { return Protocol.Error("OPENCODE_GO_CREDENTIAL_INVALID"); }

                int expectedVersion = (int)rawExpectedVersion;
                int existing = state.ExistingOpenCodeGoProvision(accountRef, expectedVersion, key);
                if (existing > 0) return OpenCodeGoProvisioned(accountRef, existing);

                validationReply = await CallOpenCodeGoAndWatchPeer(pipe,
                    cancellation => openCodeGo.ValidateCredential(key, cancellation)).ConfigureAwait(false);
                var validation = Protocol.Parse(validationReply);
                Protocol.ValidateReply(validation);
                if (!true.Equals(Protocol.Get(validation, "ok"))) return (byte[])validationReply.Clone();

                int version = state.ProvisionOpenCodeGoKey(accountRef, expectedVersion, key);
                state.TryAudit("opencode_go_provision", "validated_persisted", 200);
                return OpenCodeGoProvisioned(accountRef, version);
            }
            catch (BrokerException ex) { return Protocol.Error(ex.Code); }
            catch (BodyTooLargeException) { return Protocol.Error("BROKER_INPUT_LIMIT"); }
            catch (InvalidDataException) { return Protocol.Error("BROKER_POLICY_DENIED"); }
            catch (Exception) { return Protocol.Error("BROKER_STORAGE_UNAVAILABLE"); }
            finally
            {
                if (key != null) Array.Clear(key, 0, key.Length);
                if (validationReply != null) Array.Clear(validationReply, 0, validationReply.Length);
            }
        }

        private byte[] OpenCodeGoStatus(Dictionary<string, object> envelope)
        {
            byte[] key = null;
            try
            {
                Protocol.Fields(envelope, new[] { "op", "protocol" }, "credential_ref", "version");
                if (!"opencode_go.status".Equals(Protocol.Get(envelope, "op")) ||
                    !OpenCodeGo.CredentialProtocol.Equals(Protocol.Get(envelope, "protocol"))) return Protocol.Error("BROKER_PROTOCOL");
                bool hasReference = envelope.ContainsKey("credential_ref");
                bool hasVersion = envelope.ContainsKey("version");
                if (hasReference != hasVersion) return Protocol.Error("BROKER_POLICY_DENIED");
                if (!hasReference)
                    return Protocol.SuccessGo(new Dictionary<string, object>(StringComparer.Ordinal) {
                        { "ready", true }, { "credential_provisioning", true }, { "provider", "opencode-go" }, { "inline_images", true },
                        { "model", OpenCodeGo.Model }, { "inference_protocol", OpenCodeGo.ChatProtocol },
                        { "usage_protocol", OpenCodeGo.UsageProtocol }
                    });
                string reference = Protocol.Get(envelope, "credential_ref") as string;
                object rawVersion = Protocol.Get(envelope, "version");
                if (!(rawVersion is int) || !BrokerState.ValidOpenCodeAccountRef(reference) || (int)rawVersion < 1 || (int)rawVersion > 1000)
                    return Protocol.Error("BROKER_POLICY_DENIED");
                OpenCodeGo.ValidateAccountVersion(reference, (int)rawVersion);
                key = state.OpenCodeGoKey(reference, (int)rawVersion);
                return Protocol.SuccessGo(new Dictionary<string, object>(StringComparer.Ordinal) {
                    { "ready", key != null }, { "credential_provisioning", true }, { "provider", "opencode-go" }, { "inline_images", true },
                    { "model", OpenCodeGo.Model }, { "inference_protocol", OpenCodeGo.ChatProtocol },
                    { "usage_protocol", OpenCodeGo.UsageProtocol }, { "credential_ref", reference }, { "version", rawVersion }
                });
            }
            catch (BrokerException ex) { return Protocol.Error(ex.Code); }
            catch (InvalidDataException) { return Protocol.Error("BROKER_POLICY_DENIED"); }
            catch (Exception) { return Protocol.Error("BROKER_STORAGE_UNAVAILABLE"); }
            finally { if (key != null) Array.Clear(key, 0, key.Length); }
        }

        private static byte[] OpenCodeGoProvisioned(string accountRef, int version)
        {
            return Protocol.SuccessGo(new Dictionary<string, object>(StringComparer.Ordinal) {
                { "ready", true }, { "provider", "opencode-go" }, { "inline_images", true }, { "model", OpenCodeGo.Model },
                { "protocol", OpenCodeGo.CredentialProtocol }, { "credential_ref", accountRef }, { "version", version }
            });
        }

        private async Task<byte[]> HandleOpenCodeRuntime(PipeStream pipe, byte[] request)
        {
            byte[] key = null;
            byte[] body = null;
            try
            {
                var envelope = Protocol.Parse(request, Protocol.MaxGoRequestBytes);
                string operation = Protocol.Get(envelope, "op") as string;
                if ("opencode_go.usage".Equals(operation))
                {
                    Protocol.Fields(envelope, new[] { "op", "protocol", "credential_ref", "version" });
                    if (!OpenCodeGo.UsageProtocol.Equals(Protocol.Get(envelope, "protocol"))) return Protocol.Error("BROKER_PROTOCOL");
                }
                else if ("opencode_go.infer".Equals(operation))
                {
                    Protocol.Fields(envelope, new[] { "op", "protocol", "credential_ref", "version", "session_id", "body" });
                    if (!OpenCodeGo.ChatProtocol.Equals(Protocol.Get(envelope, "protocol"))) return Protocol.Error("BROKER_PROTOCOL");
                }
                else return Protocol.Error("BROKER_PROTOCOL");

                string reference = Protocol.Get(envelope, "credential_ref") as string;
                object rawVersion = Protocol.Get(envelope, "version");
                if (!(rawVersion is int) || !BrokerState.ValidOpenCodeAccountRef(reference) || (int)rawVersion < 1 || (int)rawVersion > 1000)
                    return Protocol.Error("BROKER_POLICY_DENIED");
                int version = (int)rawVersion;
                OpenCodeGo.ValidateAccountVersion(reference, version);
                key = state.OpenCodeGoKey(reference, version);
                if (key == null) return Protocol.Error("OPENCODE_GO_CREDENTIAL_MISSING");

                if ("opencode_go.usage".Equals(operation))
                {
                    state.TryAudit("opencode_go_usage", "reserved");
                    return await CallOpenCodeGoAndWatchPeer(pipe,
                        cancellation => openCodeGo.Usage(key, cancellation)).ConfigureAwait(false);
                }

                string sessionId = Protocol.Get(envelope, "session_id") as string;
                try { body = OpenCodeGo.ValidateChatRequest(Protocol.Get(envelope, "body"), key, sessionId); }
                catch (BodyTooLargeException) { return Protocol.Error("BROKER_INPUT_LIMIT"); }
                catch (Exception) { return Protocol.Error("BROKER_POLICY_DENIED"); }
                state.TryAudit("opencode_go_inference", "reserved");
                return await CallOpenCodeGoAndWatchPeer(pipe,
                    cancellation => openCodeGo.Infer(body, key, sessionId, cancellation)).ConfigureAwait(false);
            }
            catch (BrokerException ex) { return Protocol.Error(ex.Code); }
            catch (BodyTooLargeException) { return Protocol.Error("BROKER_INPUT_LIMIT"); }
            catch (InvalidDataException) { return Protocol.Error("BROKER_POLICY_DENIED"); }
            catch (Exception) { return Protocol.Error("BROKER_STORAGE_UNAVAILABLE"); }
            finally
            {
                if (key != null) Array.Clear(key, 0, key.Length);
                if (body != null) Array.Clear(body, 0, body.Length);
            }
        }

        private async Task<byte[]> CallAndWatchPeer(PipeStream pipe, byte[] body, byte[] key)
        {
            // A disconnect can interrupt an in-flight API call. The reserved budget still counts the call.
            using (var watch = CancellationTokenSource.CreateLinkedTokenSource(stop.Token))
            using (var call = CancellationTokenSource.CreateLinkedTokenSource(stop.Token))
            {
                Task<byte[]> peer = WindowsPipe.Read(pipe, 1, watch.Token);
                Task<byte[]> pending = upstream.Request(policy, body, key, call.Token);
                if (await Task.WhenAny(peer, pending).ConfigureAwait(false) == peer) call.Cancel();
                watch.Cancel();
                try { await peer.ConfigureAwait(false); }
                catch (IOException) { }
                catch (OperationCanceledException) { }
                return await pending.ConfigureAwait(false);
            }
        }

        private async Task<byte[]> CallOpenCodeGoAndWatchPeer(PipeStream pipe, Func<CancellationToken, Task<byte[]>> action)
        {
            // Usage validation is read-only. Inference may be billable, so on disconnect
            // the remote result remains unknown and is never retried by the broker.
            using (var watch = CancellationTokenSource.CreateLinkedTokenSource(stop.Token))
            using (var call = CancellationTokenSource.CreateLinkedTokenSource(stop.Token))
            {
                Task<byte[]> peer = WindowsPipe.Read(pipe, 1, watch.Token);
                Task<byte[]> pending = action(call.Token);
                if (await Task.WhenAny(peer, pending).ConfigureAwait(false) == peer) call.Cancel();
                watch.Cancel();
                try { await peer.ConfigureAwait(false); }
                catch (IOException) { }
                catch (OperationCanceledException) { }
                return await pending.ConfigureAwait(false);
            }
        }
    }

    internal enum PipeRole { Response, Status, Admin, OpenCodeProvision, OpenCodeRuntime }
}
