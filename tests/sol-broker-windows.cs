using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;

namespace AiRule.Sol.Windows
{
    internal static class NativeTests
    {
        private const string Caller = "S-1-5-21-1200-1300-1400-1500";
        private const string Synthetic = "offline-broker-synthetic-value";
        private static readonly string Body = @"{""model"":""gpt-6.2-sol"",""store"":false,""reasoning"":{""effort"":""max""},
            ""include"":[""reasoning.encrypted_content""],""input"":[{""role"":""developer"",""content"":""test phrase""},
            {""type"":""reasoning"",""id"":""rs_mock"",""summary"":[],""content"":null,""encrypted_content"":""ciphertext""},
            {""type"":""message"",""id"":""msg_mock"",""status"":""completed"",""role"":""assistant"",""phase"":""commentary"",
            ""content"":[{""type"":""output_text"",""text"":""text"",""annotations"":[],""logprobs"":[]}]},
            {""type"":""function_call"",""name"":""delegate_work"",""id"":""fc_mock"",""call_id"":""call_mock"",""arguments"":""{}"",""status"":""completed""},
            {""type"":""function_call_output"",""call_id"":""call_mock"",""output"":""{}""}],
            ""tools"":[{""type"":""function"",""name"":""delegate_work"",""strict"":true,""description"":""Example"",""parameters"":{
            ""type"":""object"",""properties"":{""plan"":{""type"":""string"",""description"":""Example plan""}},""required"":[""plan""],""additionalProperties"":false}}],
            ""tool_choice"":""required"",""parallel_tool_calls"":false,""max_output_tokens"":16000}";

        internal static int Main(string[] args)
        {
#if OPENCODE_PHYSICAL
            if (args.Length == 1 && args[0] == "probe-go-route")
            {
                // Explicit transport smoke test. No account, authorization or task.
                var endpoint = new Uri("https://opencode.ai/inference/go/v1/usage");
                var other = ServicePointManager.FindServicePoint(new Uri("https://www.google.com/"), null);
                var original = other.BindIPEndPointDelegate;
                using (var client = new HttpClient(OpenCodeGoUpstream.CreateHandler()))
                {
                    client.Timeout = TimeSpan.FromSeconds(10);
                    OpenCodeGoUpstream.ConfigureGoRoute(endpoint);
                    var point = ServicePointManager.FindServicePoint(endpoint, null);
                    var binding = point.BindIPEndPointDelegate;
                    IPEndPoint bound = null;
                    point.BindIPEndPointDelegate = (sp, remote, retry) => bound = binding(sp, remote, retry);
                    using (var result = client.GetAsync(endpoint).GetAwaiter().GetResult())
                    {
                        Check(bound != null && original == other.BindIPEndPointDelegate, "Go source not selected or unrelated destination changed");
                        Console.WriteLine("source={0} status={1} unrelatedRouteUnchanged=true", bound.Address, (int)result.StatusCode);
                        return result.StatusCode == HttpStatusCode.Unauthorized ? 0 : 1;
                    }
                }
            }
#endif
            if (args.Length == 1 && args[0] == "ci-enroll")
            {
                if (Environment.GetEnvironmentVariable("GITHUB_ACTIONS") != "true") return 2;
                return Program.AdminExchange(Protocol.SetKey, Protocol.Utf8.GetBytes(Synthetic)).GetAwaiter().GetResult() ? 0 : 1;
            }
            if (args.Length == 1 && args[0] == "ci-deny-state")
            {
                try { File.ReadAllBytes(Path.Combine(Program.StateDirectory, "credential.dpapi")); return 1; }
                catch (UnauthorizedAccessException) { return 0; }
            }
            if (args.Length == 2 && args[0] == "ci-deny-decrypt")
            {
                try { BrokerState.Unprotect(File.ReadAllBytes(args[1])); return 1; }
                catch (System.Security.Cryptography.CryptographicException) { return 0; }
            }
            if (args.Length == 2 && args[0] == "ci-probe-status")
                return ProbeStatus(new SecurityIdentifier(args[1])).GetAwaiter().GetResult();
            if (args.Length == 1 && args[0] == "offline-long-inference")
            {
                using (var handler = new DelayedGoTransport(185000))
                using (var transport = new OpenCodeGoUpstream(handler))
                {
                    const string session = "39eb3f4a-17e1-4095-a71f-24986c1c6b61";
                    byte[] key = Protocol.Utf8.GetBytes("oc_sk_offline-only-long-test");
                    byte[] body = OpenCodeGo.ValidateChatRequest(Parse(Console.In.ReadToEnd()), key, session);
                    byte[] reply = transport.Infer(body, key, session, CancellationToken.None).GetAwaiter().GetResult();
                    Console.WriteLine(Protocol.Utf8.GetString(reply));
                    return handler.Calls == 1 && true.Equals(Protocol.Parse(reply)["ok"]) ? 0 : 1;
                }
            }
            if (args.Length != 2 || args[0] != "unit") return 2;
            try
            {
                TestPolicy();
                TestGoRouting();
                TestTerraPolicy();
                TestLunaPolicy(args[1]);
                TestLegacyLunaMonitor();
                TestQuota(args[1]);
                TestUpstream().GetAwaiter().GetResult();
                TestOpenCodeGo(args[1]).GetAwaiter().GetResult();
                TestRate(args[1]);
                TestPipes().GetAwaiter().GetResult();
                TestJobReceipt(args[1]);
                Console.WriteLine("Windows broker offline policy, quota, OpenCode Go, transport, rate, native pipe and job receipt tests passed.");
                return 0;
            }
            catch (Exception ex) { Console.Error.WriteLine(ex); return 1; }
        }

        private static void Check(bool value, string message)
        {
            if (!value) throw new InvalidOperationException(message);
        }

        private static void TestGoRouting()
        {
            Check(OpenCodeGoUpstream.PhysicalAdapter(132, NetworkInterfaceType.Wireless80211), "Physical WLAN missing");
            Check(OpenCodeGoUpstream.PhysicalAdapter(4, NetworkInterfaceType.Ethernet), "Physical LAN missing");
            Check(!OpenCodeGoUpstream.PhysicalAdapter(1, NetworkInterfaceType.Ethernet), "Virtual Ethernet accepted");
            Check(!OpenCodeGoUpstream.PhysicalAdapter(4, NetworkInterfaceType.Tunnel), "Tunnel accepted");
            var ips = new[] { IPAddress.IPv6Loopback, IPAddress.Parse("192.0.2.5") };
            Check(OpenCodeGoUpstream.ChooseSource(ips, AddressFamily.InterNetwork, 0).Address.Equals(ips[1]), "Wrong address family");
            try { OpenCodeGoUpstream.ChooseSource(ips, AddressFamily.InterNetwork, 1); throw new Exception("Unexpected bind fallback"); }
            catch (SocketException) { }
            try { OpenCodeGoUpstream.ConfigureGoRoute(new Uri("https://www.google.com/")); throw new Exception("Unexpected non-Go binding"); }
            catch (ArgumentException) { }
        }

        private static void TestJobReceipt(string directory)
        {
            string receipt = Path.Combine(directory, "job-closed-" + Guid.NewGuid().ToString("D") + ".txt");
            IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
            Check(job != IntPtr.Zero, "Could not create an isolated test job object.");
            try
            {
                ProcessJob.RecordStoppedJob(IntPtr.Zero, receipt, "3");
                Check(!File.Exists(receipt), "An invalid job handle was accepted as stop evidence.");
                ProcessJob.RecordStoppedJob(job, receipt, "0");
                Check(!File.Exists(receipt), "An invalid run epoch was accepted as stop evidence.");
                ProcessJob.RecordStoppedJob(job, receipt, "3");
                Check(File.ReadAllText(receipt) == "AI_RULE_DSH_JOB_EMPTY_v1:3\n", "The empty native job did not yield matching stop evidence.");
                ProcessJob.RecordStoppedJob(job, receipt, "4");
                Check(File.ReadAllText(receipt) == "AI_RULE_DSH_JOB_EMPTY_v1:3\n", "The original job stop evidence was overwritten.");
            }
            finally { CloseHandle(job); File.Delete(receipt); }
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        private static void Reject(Action action, string message)
        {
            try { action(); }
            catch (InvalidDataException) { return; }
            catch (System.Xml.XmlException) { return; }
            catch (BodyTooLargeException) { return; }
            throw new InvalidOperationException(message);
        }

        private static Dictionary<string, object> Parse(string json) { return Protocol.Parse(Protocol.Utf8.GetBytes(json)); }

        private static Policy TestRoute()
        {
            return Policy.Load(Protocol.Encode(new { caller_sid = Caller, model = "gpt-6.2-sol", reasoning_effort = "max",
                project = "proj_example", organization = "org-example" }));
        }

        private static Policy TestTerraRoute(string effort = "max")
        {
            return Policy.Load(Protocol.Encode(new { caller_sid = Caller, model = "gpt-6.2-sol", reasoning_effort = effort,
                allow_terra_api = true, project = "proj_example", organization = "org-example" }));
        }

        private static Policy LoadPolicy(string effort, string terraField, string lunaField = null, string monitorField = null)
        {
            string json = "{\"caller_sid\":\"" + Caller + "\",\"model\":\"gpt-6.2-sol\",\"reasoning_effort\":\"" + effort + "\"" +
                (terraField == null ? "" : ",\"allow_terra_api\":" + terraField) +
                (lunaField == null ? "" : ",\"allow_luna_api\":" + lunaField) +
                (monitorField == null ? "" : ",\"allow_luna_monitor\":" + monitorField) + "}";
            return Policy.Load(Protocol.Utf8.GetBytes(json));
        }

        private static Policy LoadQuotaPolicy(string quotaField)
        {
            string json = "{\"caller_sid\":\"" + Caller + "\",\"model\":\"gpt-6.2-sol\",\"reasoning_effort\":\"max\"," +
                "\"allow_terra_api\":true,\"requests_per_hour\":" + quotaField + "}";
            return Policy.Load(Protocol.Utf8.GetBytes(json));
        }

        private static string TerraBody()
        {
            return Body.Replace("\"model\":\"gpt-6.2-sol\"", "\"model\":\"" + Policy.TerraModel + "\"")
                .Replace("\"name\":\"delegate_work\"", "\"name\":\"terra_action\"");
        }

        private static string LunaBody()
        {
            return Body.Replace("\"model\":\"gpt-6.2-sol\"", "\"model\":\"" + Policy.LunaModel + "\"");
        }

        private static Dictionary<string, object> MonitorBody()
        {
            var body = Parse(LunaBody());
            body["max_output_tokens"] = 1024;
            body["input"] = new object[] {
                new { role = "developer", content = Policy.MonitorInstruction },
                new { role = "user", content = "{\"running\":1,\"completed\":2,\"failed\":0,\"total\":4,\"elapsed_seconds\":94,\"heartbeat_age_seconds\":1}" }
            };
            body["tools"] = new object[] { new { type = "function", name = "report_experiment_status", strict = true,
                description = "Report the experiment state.", parameters = new { type = "object", required = new[] { "state" },
                    additionalProperties = false, properties = new { state = new { type = "string",
                        @enum = new[] { "idle", "running", "completed", "failed", "attention" } } } } } };
            return Protocol.Parse(Protocol.Encode(body));
        }

        private static void TestLegacyLunaMonitor()
        {
            var monitor = LoadPolicy("max", "true", null, "true");
            var status = Protocol.Parse(Protocol.Encode(monitor.Status(true)));
            Check(status["luna_monitor_enabled"].Equals(true) && !status.ContainsKey("luna_enabled") && !status.ContainsKey("sol_tools") &&
                status["luna_model"].Equals(Policy.LunaModel) && status["luna_reasoning_effort"].Equals("max") &&
                Protocol.Array(status["luna_tools"]).SequenceEqual(new object[] { "report_experiment_status" }) &&
                Protocol.Array(status["terra_tools"]).SequenceEqual(new object[] { "confirm_terra_api", "terra_action", "finish_terra" }),
                "A legacy monitor policy must retain the installed status contract.");
            Check(monitor.ValidateRequest(MonitorBody()).Length > 0, "Valid counters must reach the old monitor policy.");
            Check(monitor.ValidateRequest(Parse(Body)).Length > 0 && monitor.ValidateRequest(Parse(TerraBody())).Length > 0,
                "The existing Sol and Terra requests must remain valid with the legacy monitor enabled.");
            Reject(() => monitor.ValidateRequest(Parse(Body.Replace("delegate_work", "delegate_peer"))), "Legacy Sol keeps its original tool policy.");
            Reject(() => monitor.ValidateRequest(Parse(TerraBody().Replace("terra_action", "delegate_work"))), "Legacy Terra keeps its original tool policy.");
            Reject(() => monitor.ValidateRequest(Parse(LunaBody())), "The monitor flag must not authorize the Luna coordination peer.");
            Reject(() => LoadPolicy("max", "true", "true").ValidateRequest(MonitorBody()), "The peer flag must not authorize the monitor.");
            Reject(() => LoadPolicy("max", "true", null, "false").ValidateRequest(MonitorBody()), "Explicit false must disable monitor requests.");
            Reject(() => LoadPolicy("max", "true", "true", "true"), "The two Luna roles require distinct policies.");
            Reject(() => LoadPolicy("max", "false", null, "true"), "The existing monitor requires the protected Terra project.");
            Reject(() => LoadPolicy("max", "true", null, "\"true\""), "The monitor flag must be boolean.");
            var tooManyTokens = MonitorBody();
            tooManyTokens["max_output_tokens"] = 2049;
            Reject(() => monitor.ValidateRequest(tooManyTokens), "Monitor requests retain their original token ceiling.");
            var incompleteCounters = MonitorBody();
            Protocol.Object(Protocol.Array(incompleteCounters["input"])[1])["content"] = "{\"running\":1}";
            Reject(() => monitor.ValidateRequest(incompleteCounters), "Monitor requests require all six counters.");
        }

        private static void CheckLegacyStatus(Policy policy, string label)
        {
            var status = Protocol.Parse(Protocol.Encode(policy.Status(true)));
            Check(status.Count == 7 && status["ready"].Equals(true) && status["model"].Equals("gpt-6.2-sol") &&
                status["reasoning_effort"].Equals("max") && status["requests_per_hour"].Equals(Protocol.CallsPerHour) &&
                status["max_input_bytes"].Equals(Protocol.MaxInputBytes) &&
                status["max_output_tokens"].Equals(Protocol.MaxOutputTokens) && status["api_timeout_ms"].Equals(Protocol.ApiTimeoutMs) &&
                status.Keys.All(key => !key.StartsWith("terra_", StringComparison.Ordinal)),
                label + " must retain the exact legacy status fields and values, including the default quota.");
        }

        private static void TestTerraPolicy()
        {
            CheckLegacyStatus(LoadPolicy("max", null), "A policy without allow_terra_api");
            CheckLegacyStatus(LoadPolicy("max", "false"), "A policy with allow_terra_api=false");
            foreach (string invalid in new[] { "\"true\"", "1", "null", "{}" })
            {
                string field = invalid;
                Reject(() => LoadPolicy("max", field), "Only a boolean allow_terra_api may be accepted.");
            }
            Reject(() => Policy.Load(Protocol.Encode(new { caller_sid = Caller, model = Policy.TerraModel,
                reasoning_effort = "max", allow_terra_api = true })), "The Terra model cannot also be the configured Sol model.");

            var legacy = LoadPolicy("max", null);
            var disabled = LoadPolicy("max", "false");
            Reject(() => legacy.ValidateRequest(Parse(TerraBody())), "A missing allow_terra_api must not authorize Terra.");
            Reject(() => disabled.ValidateRequest(Parse(TerraBody())), "An explicit false must not authorize Terra.");

            var terra = TestTerraRoute();
            Check(terra.TerraEnabled, "Explicit true must enable the Terra role.");
            Check(terra.ValidateRequest(Parse(TerraBody())).Length > 0, "The Terra role must accept its fixed model, effort and tools.");
            Check(terra.ValidateRequest(Parse(Body)).Length > 0, "Enabling Terra must not change the Sol route.");
            foreach (string name in new[] { "confirm_terra_api", "terra_action", "finish_terra", "delegate_work", "finish_coordination" })
                Check(terra.ValidateRequest(Parse(TerraBody().Replace("terra_action", name))).Length > 0, "Each Terra tool name must be accepted.");
            foreach (string name in new[] { "confirm_sol_api", "delegate_work", "finish_coordination" })
                Check(TestRoute().ValidateRequest(Parse(Body.Replace("delegate_work", name))).Length > 0, "Each original Sol tool name must remain accepted.");

            Reject(() => TestRoute().ValidateRequest(Parse(TerraBody())), "Sol must reject the Terra model and tools.");
            Reject(() => terra.ValidateRequest(Parse(TerraBody().Replace("terra_action", "delegate_peer"))), "Terra must reject recursive peer calls.");
            Reject(() => TestRoute().ValidateRequest(Parse(Body.Replace("delegate_work", "terra_action"))), "Sol must reject Terra names in tools and history.");
            Reject(() => terra.ValidateRequest(Parse(Body.Replace("gpt-6.2-sol", Policy.TerraModel).Replace("delegate_work", "confirm_sol_api"))),
                "Terra must reject a Sol-specific tool even with the Terra model.");

            var unknownToolBody = Parse(TerraBody());
            var unknownTool = Protocol.Object(Protocol.Parse(Protocol.Encode(((object[])Parse(TerraBody())["tools"])[0])));
            unknownTool["name"] = "unknown_action";
            ((object[])unknownToolBody["tools"])[0] = unknownTool;
            Reject(() => terra.ValidateRequest(unknownToolBody), "Terra must reject an unknown tool name.");
            var unknownInputBody = Parse(TerraBody());
            Protocol.Object(Protocol.Array(unknownInputBody["input"])[3])["name"] = "unknown_action";
            Reject(() => terra.ValidateRequest(unknownInputBody), "Terra history must reject an unknown function name.");

            var mixed = Parse(TerraBody());
            var solTool = Protocol.Object(Protocol.Array(Parse(Body.Replace("delegate_work", "confirm_sol_api"))["tools"])[0]);
            var mixedTools = new List<object>((object[])mixed["tools"]) { solTool };
            mixed["tools"] = mixedTools.ToArray();
            Reject(() => terra.ValidateRequest(mixed), "Terra must reject a mixed Sol/Terra tool list.");

            var inputCross = Parse(Body);
            Protocol.Object(Protocol.Array(inputCross["input"])[3])["name"] = "terra_action";
            Reject(() => TestRoute().ValidateRequest(inputCross), "Sol history must reject a Terra function name even with Sol tools.");
            var terraInputCross = Parse(TerraBody());
            Protocol.Object(Protocol.Array(terraInputCross["input"])[3])["name"] = "delegate_peer";
            Reject(() => terra.ValidateRequest(terraInputCross), "Terra history must reject a Sol function name even with Terra tools.");

            var strict = TerraBody().Replace("\"strict\":true", "\"strict\":false");
            Reject(() => terra.ValidateRequest(Parse(strict)), "Terra tools must remain strict.");
            Reject(() => terra.ValidateRequest(Parse(TerraBody().Replace("\"function\"", "\"web_search\""))), "Terra must reject built-in tools.");
            Reject(() => terra.ValidateRequest(Parse(TerraBody().Replace("\"type\":\"message\"", "\"type\":\"input_file\""))), "Terra must reject unsupported input item types.");
            Reject(() => terra.ValidateRequest(Parse(TerraBody().Replace("\"store\":false", "\"store\":true"))), "Terra must keep provider storage disabled.");
            Reject(() => terra.ValidateRequest(Parse(TerraBody().Replace("\"store\":false", "\"store\":false,\"allow_terra_api\":true"))), "A request must not grant itself Terra.");
            Reject(() => terra.ValidateRequest(Parse(TerraBody().Replace("test phrase", new string('x', Protocol.MaxInputBytes)))), "Terra input bytes must be bounded.");
            Reject(() => terra.ValidateRequest(Parse(TerraBody().Replace("\"max\"", "\"high\""))), "Terra reasoning effort must stay max.");

            var flexible = TestTerraRoute("high");
            Check(flexible.ValidateRequest(Parse(Body.Replace("\"max\"", "\"high\""))).Length > 0, "Sol must keep its configured effort.");
            Check(flexible.ValidateRequest(Parse(TerraBody())).Length > 0, "Terra must ignore the configured Sol effort and use max.");
            Reject(() => flexible.ValidateRequest(Parse(TerraBody().Replace("\"max\"", "\"high\""))), "Terra must reject the configured Sol effort.");

            var status = Protocol.Parse(Protocol.Encode(terra.Status(false)));
            Check(status["ready"].Equals(false) && status["model"].Equals("gpt-6.2-sol") && status["reasoning_effort"].Equals("max") &&
                status["requests_per_hour"].Equals(Protocol.CallsPerHour) &&
                status["max_input_bytes"].Equals(Protocol.MaxInputBytes) && status["max_output_tokens"].Equals(Protocol.MaxOutputTokens) &&
                status["api_timeout_ms"].Equals(Protocol.ApiTimeoutMs), "Terra status must retain the legacy fields and values, including the effective quota.");
            Check(status["terra_enabled"].Equals(true) && status["terra_model"].Equals(Policy.TerraModel) &&
                status["terra_reasoning_effort"].Equals(Policy.TerraEffort) &&
                Protocol.Array(status["terra_tools"]).Cast<string>().SequenceEqual(
                    new[] { "confirm_terra_api", "terra_action", "finish_terra", "delegate_work", "finish_coordination" }),
                "Explicit opt-in must expose deterministic Terra capability fields.");
            Check(!status.ContainsKey("terra_ready") && !status.ContainsKey("terra_available"), "Status must not claim runtime Terra availability.");
        }

        private static void TestLunaPolicy(string directory)
        {
            var legacy = LoadPolicy("max", null);
            var disabled = LoadPolicy("max", null, "false");
            CheckLegacyStatus(disabled, "A policy with allow_luna_api=false");
            Reject(() => legacy.ValidateRequest(Parse(LunaBody())), "A legacy policy must not authorize Luna.");
            Reject(() => disabled.ValidateRequest(Parse(LunaBody())), "Explicit false must not authorize Luna.");
            foreach (string invalid in new[] { "\"true\"", "1", "null", "{}" })
                Reject(() => LoadPolicy("max", null, invalid), "Only a boolean allow_luna_api may be accepted.");
            Reject(() => Policy.Load(Protocol.Encode(new { caller_sid = Caller, model = Policy.LunaModel,
                reasoning_effort = "max", allow_luna_api = true })), "Luna cannot also be the configured Sol model.");

            var lunaOnly = LoadPolicy("max", null, "true");
            var lunaOnlyStatus = Protocol.Parse(Protocol.Encode(lunaOnly.Status(true)));
            Check(!lunaOnlyStatus.ContainsKey("terra_enabled"), "Enabling Luna must keep absent Terra authorization absent.");
            Reject(() => lunaOnly.ValidateRequest(Parse(TerraBody())), "Enabling Luna must not authorize Terra.");

            var policy = LoadPolicy("high", "true", "true");
            Check(policy.TerraEnabled && policy.LunaEnabled, "Both API peers can share one Sol broker policy.");
            string[] lunaTools = { "confirm_luna_api", "delegate_work", "finish_coordination" };
            foreach (string name in lunaTools)
                Check(policy.ValidateRequest(Parse(LunaBody().Replace("delegate_work", name))).Length > 0,
                    "Luna must accept its confirmation, shared execution and finish tools.");
            foreach (string name in new[] { "delegate_peer", "confirm_sol_api", "confirm_terra_api", "terra_action", "finish_terra" })
                Reject(() => policy.ValidateRequest(Parse(LunaBody().Replace("delegate_work", name))), "Luna must reject cross-role and recursive peer tools.");
            Reject(() => policy.ValidateRequest(Parse(LunaBody().Replace("\"max\"", "\"high\""))),
                "Luna must keep its fixed effort when Sol uses another effort.");
            Reject(() => policy.ValidateRequest(Parse(LunaBody().Replace("\"store\":false", "\"store\":true"))),
                "Luna must keep provider storage disabled.");
            Reject(() => policy.ValidateRequest(Parse(TerraBody().Replace("terra_action", "confirm_luna_api"))),
                "Terra must reject Luna-specific tools.");
            string solBody = Body.Replace("\"max\"", "\"high\"").Replace("delegate_work", "delegate_peer");
            Check(policy.ValidateRequest(Parse(solBody)).Length > 0, "Sol may delegate to a peer.");
            Reject(() => policy.ValidateRequest(Parse(solBody.Replace("delegate_peer", "confirm_luna_api"))),
                "Sol must reject Luna-specific tools.");
            var recursiveHistory = Parse(LunaBody());
            Protocol.Object(Protocol.Array(recursiveHistory["input"])[3])["name"] = "delegate_peer";
            Reject(() => policy.ValidateRequest(recursiveHistory), "Luna history must reject recursive peer calls.");

            var status = Protocol.Parse(Protocol.Encode(policy.Status(false)));
            Check(status["ready"].Equals(false) && status["luna_enabled"].Equals(true) &&
                status["luna_model"].Equals(Policy.LunaModel) && status["luna_reasoning_effort"].Equals(Policy.LunaEffort) &&
                Protocol.Array(status["luna_tools"]).Cast<string>().SequenceEqual(lunaTools) &&
                Protocol.Array(status["sol_tools"]).Cast<string>().Contains("delegate_peer") && status["terra_enabled"].Equals(true),
                "Status must advertise all configured tools without claiming credential readiness.");

            string quotaDirectory = Path.Combine(directory, "sol-terra-luna-quota");
            Directory.CreateDirectory(quotaDirectory);
            try
            {
                var state = new BrokerState(quotaDirectory);
                var clock = new DateTime(2026, 11, 21, 0, 0, 0, DateTimeKind.Utc);
                string[] requests = { solBody, TerraBody(), LunaBody() };
                for (int index = 0; index < policy.RequestsPerHour; index++)
                {
                    policy.ValidateRequest(Parse(requests[index % requests.Length]));
                    Check(state.Reserve(clock, policy.RequestsPerHour), "Every role-validated call must draw from the shared quota.");
                }
                foreach (string request in requests)
                {
                    policy.ValidateRequest(Parse(request));
                    Check(!new BrokerState(quotaDirectory).Reserve(clock, policy.RequestsPerHour),
                        "All three models must remain capped by the same persisted quota after restart.");
                }
            }
            finally { Directory.Delete(quotaDirectory, true); }
        }

        private static void TestQuota(string directory)
        {
            var legacyPolicy = LoadPolicy("max", "false");
            Check(legacyPolicy.RequestsPerHour == Protocol.CallsPerHour && legacyPolicy.RequestsPerHour == 24,
                "A policy without requests_per_hour must retain the historical finite 24/hour fallback.");
            var previousPolicy = LoadQuotaPolicy("96");
            Check(previousPolicy.RequestsPerHour == 96, "An explicit 96/hour policy must retain that machine limit.");
            var upgradedPolicy = LoadQuotaPolicy("100");
            Check(upgradedPolicy.RequestsPerHour == 100, "An explicit 100/hour policy must load as the effective target.");
            var higherPolicy = LoadQuotaPolicy("250");
            var higherStatus = Protocol.Parse(Protocol.Encode(higherPolicy.Status(true)));
            Check(higherPolicy.RequestsPerHour == 250 && higherStatus["requests_per_hour"].Equals(250),
                "An explicit higher machine limit must be preserved rather than clamped to 100.");
            var status = Protocol.Parse(Protocol.Encode(upgradedPolicy.Status(true)));
            Check(status["requests_per_hour"].Equals(100) && status["terra_enabled"].Equals(true),
                "Read-only status must expose the effective quota without changing Terra capability.");
            foreach (string invalid in new[] { "0", "-1", "1001", "100.5", "\"100\"", "null", "true" })
            {
                string field = invalid;
                Reject(() => LoadQuotaPolicy(field), "The quota must be a positive bounded integer and never a string, boolean or fraction.");
            }

            string legacyDirectory = Path.Combine(directory, "quota-legacy");
            Directory.CreateDirectory(legacyDirectory);
            try
            {
                var clock = new DateTime(2026, 11, 22, 12, 0, 0, DateTimeKind.Utc);
                var legacy = new BrokerState(legacyDirectory);
                for (int index = 0; index < 24; index++)
                    Check(legacy.Reserve(clock, legacyPolicy.RequestsPerHour), "Each legacy synthetic call must be admitted under 24/hour.");
                Check(!new BrokerState(legacyDirectory).Reserve(clock, legacyPolicy.RequestsPerHour),
                    "The 25th synthetic call must be rejected under the historical 24/hour fallback.");
                Check(new FileInfo(Path.Combine(legacyDirectory, "rate.bin")).Length == 24 * sizeof(long),
                    "The legacy rolling record must persist 24 admissions.");
                Check(!new BrokerState(legacyDirectory).Reserve(clock.AddMinutes(59), legacyPolicy.RequestsPerHour),
                    "A restart before the rolling hour expires must not reset the legacy limit.");
                Check(new BrokerState(legacyDirectory).Reserve(clock.AddHours(1), legacyPolicy.RequestsPerHour),
                    "A full rolling hour must release the legacy admissions.");
            }
            finally { Directory.Delete(legacyDirectory, true); }

            string quotaDirectory = Path.Combine(directory, "quota-upgrade");
            Directory.CreateDirectory(quotaDirectory);
            try
            {
                var clock = new DateTime(2026, 11, 22, 12, 0, 0, DateTimeKind.Utc);
                var before = new BrokerState(quotaDirectory);
                for (int index = 0; index < 96; index++)
                    Check(before.Reserve(clock, previousPolicy.RequestsPerHour), "Each pre-upgrade synthetic call must be admitted under 96/hour.");
                Check(!new BrokerState(quotaDirectory).Reserve(clock, previousPolicy.RequestsPerHour),
                    "The 97th synthetic call must be denied before the explicit 96->100 upgrade.");
                Check(new FileInfo(Path.Combine(quotaDirectory, "rate.bin")).Length == 96 * sizeof(long),
                    "The 96 pre-upgrade rolling records must be persisted without reset.");

                // The same directory and rate.bin are used after the protected executable/policy replacement.
                for (int ordinal = 97; ordinal <= 100; ordinal++)
                {
                    string message = ordinal == 99 ? "The 99th synthetic call must be accepted at the new 100/hour limit." :
                        ordinal == 100 ? "The 100th synthetic call must be accepted at the new 100/hour limit." :
                        "Every synthetic call through the 100th slot must be accepted after the explicit 96->100 upgrade.";
                    Check(new BrokerState(quotaDirectory).Reserve(clock, upgradedPolicy.RequestsPerHour), message);
                }
                Check(!new BrokerState(quotaDirectory).Reserve(clock, upgradedPolicy.RequestsPerHour),
                    "The 101st synthetic call must be denied at the new 100/hour limit.");
                Check(new FileInfo(Path.Combine(quotaDirectory, "rate.bin")).Length == 100 * sizeof(long),
                    "All 96 previous and 4 post-upgrade admissions must remain in the rolling record.");
                Check(!new BrokerState(quotaDirectory).Reserve(clock, upgradedPolicy.RequestsPerHour),
                    "A restart must retain all 100 persisted rolling admissions.");
                Check(new BrokerState(quotaDirectory).Reserve(clock.AddHours(1), upgradedPolicy.RequestsPerHour),
                    "A full rolling hour must release the earlier admissions without touching the file manually.");
            }
            finally { Directory.Delete(quotaDirectory, true); }
        }

        private static void TestPolicy()
        {
            var policy = TestRoute();
            byte[] valid = policy.ValidateRequest(Parse(Body));
            Check(valid.Length <= Protocol.MaxInputBytes, "A normal stateless replay must be accepted.");
            string unicode = new string('\u4e2d', 60000);
            var roundTrip = Protocol.Parse(policy.ValidateRequest(Parse(Body.Replace("test phrase", unicode))));
            Check(Protocol.Object(Protocol.Array(roundTrip["input"])[0])["content"].Equals(unicode), "Unicode content must round-trip at scale.");
            Reject(() => Parse("{\"op\":\"status\",\"op\":\"response\"}"), "Ambiguous duplicate JSON fields must be rejected.");
            Reject(() => Parse("{\"op\":\"status\"}{\"op\":\"status\"}"), "Multiple JSON values must be rejected.");
            Reject(() => Parse("{\"__type\":\"hidden\",\"op\":\"status\"}"), "Deserializer metadata must be rejected.");
            Reject(() => policy.ValidateRequest(Parse(Body.Replace("6.2-sol", "6.2-astra"))), "A different model must be rejected.");
            Reject(() => policy.ValidateRequest(Parse(Body.Replace("\"max\"", "\"low\""))), "Different reasoning effort must be rejected.");
            Reject(() => policy.ValidateRequest(Parse(Body.Replace("16000", "64001"))), "Output tokens must be bounded.");
            Reject(() => policy.ValidateRequest(Parse(Body.Replace("16000", "1"))), "The Responses minimum must be enforced.");
            Reject(() => policy.ValidateRequest(Parse(Body.Replace("\"store\":false", "\"store\":true"))), "Provider storage must be disabled.");
            Reject(() => policy.ValidateRequest(Parse(Body.Replace("\"store\":false", "\"store\":false,\"background\":true"))), "Unknown fields must be rejected.");
            Reject(() => policy.ValidateRequest(Parse(Body.Replace("\"function\"", "\"web_search\""))), "Built-in tools must be rejected.");
            Reject(() => policy.ValidateRequest(Parse(Body.Replace("\"output_text\"", "\"input_file\""))), "Files and externally sourced inputs must be rejected.");
            Reject(() => policy.ValidateRequest(Parse(Body.Replace("test phrase", new string('x', Protocol.MaxInputBytes)))), "Input bytes must be bounded.");
            Reject(() => Protocol.ValidateReply(Parse("{\"ok\":false,\"status\":502,\"code\":\"rawException\"}")), "Only fixed error codes are accepted.");
            Reject(() => Protocol.ValidateReply(Parse("{\"ok\":false,\"status\":502,\"code\":\"UPSTREAM_UNKNOWN\",\"request_id\":\"unexpected\"}")), "Only fixed request ID shapes are accepted.");
        }

        private static async Task TestUpstream()
        {
            var policy = TestRoute();
            using (var real = Upstream.CreateHandler())
                Check(!real.AllowAutoRedirect && !real.UseProxy && !real.UseCookies && !real.UseDefaultCredentials, "The installed transport must disable intermediary forwarding.");
            var handler = new StubTransport();
            byte[] body = policy.ValidateRequest(Parse(Body));
            byte[] key = Protocol.Utf8.GetBytes(Synthetic);
            using (var upstream = new Upstream(handler))
            {
                handler.Reply = () => Reply(HttpStatusCode.OK, "{\"model\":\"gpt-6.2-sol\",\"output\":[],\"raw\":\"unprojected\"}", "req_test123");
                byte[] reply = await upstream.Request(policy, body, key, CancellationToken.None);
                var ok = Protocol.Parse(reply);
                Check(ok["request_id"].Equals("req_test123") && !Protocol.Object(ok["body"]).ContainsKey("raw"), "Only projected response fields and a valid request ID cross the boundary.");
                handler.Reply = () => Reply(HttpStatusCode.TemporaryRedirect, Synthetic, "untrusted value");
                var denied = Protocol.Parse(await upstream.Request(policy, body, key, CancellationToken.None));
                Check(denied["code"].Equals("UPSTREAM_HTTP") && denied["status"].Equals(307) && denied.Count == 3, "Upstream errors must retain status only.");
                handler.Reply = () => Reply(HttpStatusCode.OK, "{\"output\":[\"" + Synthetic + "\"]}", "req_test123");
                reply = await upstream.Request(policy, body, key, CancellationToken.None);
                Check(!Protocol.Utf8.GetString(reply).Contains(Synthetic) && Protocol.Parse(reply)["code"].Equals("UPSTREAM_UNKNOWN"), "Even an echoed key must be withheld.");
                handler.Reply = () => Reply(HttpStatusCode.OK, "{\"output\":\"" + new string('x', Protocol.MaxResponseBytes) + "\"}", null);
                Check(Protocol.Parse(await upstream.Request(policy, body, key, CancellationToken.None))["code"].Equals("UPSTREAM_UNKNOWN"), "An oversized response must be withheld.");
                handler.Reply = () => { throw new IOException(Synthetic); };
                reply = await upstream.Request(policy, body, key, CancellationToken.None);
                Check(!Protocol.Utf8.GetString(reply).Contains(Synthetic) && Protocol.Parse(reply)["code"].Equals("UPSTREAM_UNKNOWN"), "Transport exceptions must be represented without raw text.");
                Check(Protocol.Parse(await upstream.Request(policy, body, key, new CancellationToken(true)))["code"].Equals("UPSTREAM_UNSENT"), "A pre-send stop must have a distinct safe code.");
            }
            Check(handler.Calls == 5, "Every permitted request should send exactly one HTTP exchange in this test.");
        }

        private static async Task TestOpenCodeGo(string directory)
        {
            const string account = "ocg_offline-profile";
            const string keyText = "oc_sk_offline-opencode-fixture";
            const string otherKey = "oc_sk_offline-opencode-rotated";
            const string session = "fdc1a45f-002a-4c39-a420-55102313ccac";
            const string meter = "{\"status\":\"ok\",\"percent\":37,\"resetsAt\":\"2026-11-30T14:00:00Z\"}";
            string usage = "{\"usage\":{\"rolling\":" + meter + ",\"weekly\":" + meter + ",\"monthly\":" + meter + "}}";
            const string chat = "{\"model\":\"deepseek-v4.1-flash\",\"messages\":[{\"role\":\"user\",\"content\":\"test phrase\"}]," +
                "\"stream\":true,\"stream_options\":{\"include_usage\":true},\"reasoning_effort\":\"max\",\"thinking\":{\"type\":\"enabled\"}}";
            byte[] key = OpenCodeGo.CredentialBytes(keyText);
            byte[] second = OpenCodeGo.CredentialBytes(otherKey);
            byte[] payload = OpenCodeGo.ValidateChatRequest(Parse(chat), key, session);
            const string png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
            string visual = chat.Replace("\"test phrase\"", "[{\"type\":\"text\",\"text\":\"test phrase\"},{\"type\":\"image_url\",\"image_url\":{\"url\":\"" + png + "\"}}]");
            Check(System.Text.Encoding.UTF8.GetString(OpenCodeGo.ValidateChatRequest(Parse(visual),key,session)).Contains(png), "Go must forward inline pixels.");
            foreach(var bad in new[] { "file:///tmp/a.png", "https://example.invalid/a.png", png.Replace("png","jpeg"), "data:image/png;base64,AAAA" })
                Reject(() => OpenCodeGo.ValidateChatRequest(Parse(visual.Replace(png,bad)), key, session), "Only well-formed inline images are supported.");
            Reject(() => OpenCodeGo.ValidateChatRequest(Parse(visual.Replace("\"user\"","\"system\"")), key, session), "System frames cannot import images.");
            Reject(() => OpenCodeGo.ValidateChatRequest(Parse(chat.Replace("deepseek-v4.1-flash", "another-model")), key, session), "Go must enforce its fixed model.");
            Reject(() => OpenCodeGo.ValidateChatRequest(Parse(chat.Replace("test phrase", keyText)), key, session), "Go must reject its credential in a model prompt.");
            string credentials = Path.Combine(directory, "opencode-go-test");
            Directory.CreateDirectory(credentials);
            try
            {
                var state = new BrokerState(credentials);
                Check(state.ProvisionOpenCodeGoKey(account, 0, key) == 1, "An initial key must claim version one.");
                Check(state.ProvisionOpenCodeGoKey(account, 0, key) == 1, "Repeated provisioning must keep the immutable version.");
                Check(state.ProvisionOpenCodeGoKey(account, 1, second) == 2, "Rotation must create a new version.");
                Check(new BrokerState(credentials).OpenCodeGoKey(account, 1).SequenceEqual(key), "An old binding must keep its original value.");
                Check(new BrokerState(credentials).OpenCodeGoKey(account, 2).SequenceEqual(second), "A new binding must open its pinned version.");
                var latin = System.Text.Encoding.GetEncoding(28591);
                Check(Directory.GetFiles(credentials).Length == 2 && Directory.GetFiles(credentials).All(file =>
                    !latin.GetString(File.ReadAllBytes(file)).Contains(keyText) && !latin.GetString(File.ReadAllBytes(file)).Contains(otherKey)),
                    "Credential files must contain only encrypted bytes.");
            }
            finally { Directory.Delete(credentials, true); }

            var handler = new GoTransport { Inspect = request =>
            {
                Check(request.Headers.Authorization.Parameter == keyText, "The upstream alone receives the bearer key.");
                if (request.Method == HttpMethod.Get)
                    Check(request.RequestUri.AbsoluteUri == "https://opencode.ai/inference/go/v1/usage", "Usage must target the fixed read-only path.");
                else
                    Check(request.RequestUri.AbsoluteUri == "https://opencode.ai/inference/go/openai/v1/chat/completions" &&
                        request.Headers.GetValues("x-opencode-session").Single() == session, "Inference must keep the official path and stable session.");
            } };
            using (var transport = new OpenCodeGoUpstream(handler))
            {
                handler.Reply = () => Reply(HttpStatusCode.OK, usage, null);
                var meters = Protocol.Parse(await transport.Usage(key, CancellationToken.None));
                Check(meters["ok"].Equals(true) && Protocol.Object(Protocol.Object(meters["body"])["usage"]).Count == 3,
                    "A verified usage check must expose the real windows only.");
                handler.Reply = () => GoStream("data: {\"usage\":{\"prompt_tokens\":10}}\n\ndata: [DONE]\n\n");
                var result = Protocol.Parse(await transport.Infer(payload, key, session, CancellationToken.None));
                Check(result["ok"].Equals(true) && result["content_type"].Equals("text/event-stream"), "A terminal SSE envelope must reach the worker.");
                handler.Reply = () => GoStream("data: {\"value\":\"" + keyText + "\"}\n\ndata: [DONE]\n\n");
                var denied = await transport.Infer(payload, key, session, CancellationToken.None);
                Check(Protocol.Parse(denied)["ok"].Equals(false) && !Protocol.Utf8.GetString(denied).Contains(keyText), "An echoed key must be withheld.");
                handler.Reply = () => Reply(HttpStatusCode.BadGateway, "ignored upstream body", null);
                var upstream502 = Protocol.Parse(await transport.Infer(payload, key, session, CancellationToken.None));
                Protocol.ValidateReply(upstream502);
                Check(upstream502["code"].Equals("OPENCODE_GO_UPSTREAM_HTTP") && upstream502["status"].Equals(502),
                    "A real upstream HTTP 502 must retain its origin.");
                handler.Reply = () => GoStream("data: {\"choices\":[]}\n\n");
                var incomplete = Protocol.Parse(await transport.Infer(payload, key, session, CancellationToken.None));
                Check(incomplete["code"].Equals("OPENCODE_GO_RESPONSE_INVALID"), "Incomplete text must not be a successful response.");
            }
            using (var handlerDelay = new DelayedGoTransport(400))
            using (var transport = new OpenCodeGoUpstream(handlerDelay, 50))
            {
                var timed = Protocol.Parse(await RunDelayedGo(transport, CancellationToken.None));
                Protocol.ValidateReply(timed);
                Check(timed["code"].Equals("OPENCODE_GO_LOCAL_TIMEOUT") && timed["status"].Equals(504) && handlerDelay.Calls == 1,
                    "A local timeout must have a distinct status and must not resubmit inference.");
                using (var cancelled = new CancellationTokenSource())
                {
                    cancelled.Cancel();
                    var result = Protocol.Parse(await RunDelayedGo(transport, cancelled.Token));
                    Check(result["code"].Equals("OPENCODE_GO_UPSTREAM_UNAVAILABLE") && handlerDelay.Calls == 1,
                        "A caller cancellation before send must stay distinct from a local timeout.");
                }
            }
        }

        private static Task<byte[]> RunDelayedGo(OpenCodeGoUpstream upstream, CancellationToken cancellation)
        {
            return upstream.Infer(Protocol.Utf8.GetBytes("{\"model\":\"deepseek-v4.1-flash\"}"),
                Protocol.Utf8.GetBytes("oc_sk_offline-only-long-test"), "39eb3f4a-17e1-4095-a71f-24986c1c6b61", cancellation);
        }

        private sealed class DelayedGoTransport : HttpMessageHandler
        {
            private readonly int delayMs;
            internal int Calls;
            internal DelayedGoTransport(int delayMs) { this.delayMs = delayMs; }
            protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation)
            {
                Calls++;
                await Task.Delay(delayMs, cancellation).ConfigureAwait(false);
                return GoStream("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"LONG-OK\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n");
            }
        }

        private static HttpResponseMessage GoStream(string content)
        {
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(content, Protocol.Utf8, "text/event-stream") };
        }

        private sealed class GoTransport : HttpMessageHandler
        {
            internal Action<HttpRequestMessage> Inspect;
            internal Func<HttpResponseMessage> Reply;
            protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation)
            {
                Inspect(request);
                return Task.FromResult(Reply());
            }
        }

        private static HttpResponseMessage Reply(HttpStatusCode status, string content, string requestId)
        {
            var message = new HttpResponseMessage(status) { Content = new StringContent(content) };
            if (requestId != null) message.Headers.Add("x-request-id", requestId);
            return message;
        }

        private sealed class StubTransport : HttpMessageHandler
        {
            internal Func<HttpResponseMessage> Reply;
            internal int Calls;
            protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation)
            {
                Check(request.RequestUri.AbsoluteUri == "https://api.openai.com/v1/responses" && request.Method == HttpMethod.Post, "The route must be fixed.");
                Check(request.Headers.Authorization.Scheme == "Bearer" && request.Headers.Authorization.Parameter == Synthetic, "The broker must authenticate only its upstream POST.");
                Check(request.Headers.GetValues("OpenAI-Project").Single() == "proj_example" &&
                    request.Headers.GetValues("OpenAI-Organization").Single() == "org-example", "The administrator's routing headers must be applied.");
                Calls++;
                return Task.FromResult(Reply());
            }
        }

        private static void TestRate(string directory)
        {
            var clock = new DateTime(2026, 11, 20, 0, 0, 0, DateTimeKind.Utc);
            var state = new BrokerState(directory);
            int admitted = 0;
            Parallel.For(0, Protocol.CallsPerHour + 6, _ => { if (state.Reserve(clock, Protocol.CallsPerHour)) Interlocked.Increment(ref admitted); });
            Check(admitted == Protocol.CallsPerHour, "Parallel callers must share one admission quota.");
            Check(!new BrokerState(directory).Reserve(clock.AddMinutes(59), Protocol.CallsPerHour), "A restart must retain outstanding quota.");
            Check(new BrokerState(directory).Reserve(clock.AddHours(1), Protocol.CallsPerHour), "A full hour must release earlier admission slots.");
            Reject(() => state.Reserve(clock, 0), "A non-positive quota must fail closed.");
            Reject(() => state.Reserve(clock, Protocol.MaxCallsPerHour + 1), "A quota above the finite upper bound must fail closed.");
            File.WriteAllBytes(Path.Combine(directory, "rate.bin"), new byte[] { 1 });
            Reject(() => state.Reserve(clock, Protocol.CallsPerHour), "A corrupt admission state must fail closed.");
        }

        private static async Task TestPipes()
        {
            string pipeName = @"\\.\pipe\AiRuleSolBroker.OfflineTest." + Guid.NewGuid().ToString("N");
            using (var identity = WindowsIdentity.GetCurrent())
            using (var server = WindowsPipe.CreateServer(pipeName, identity.User, TestAccessSid(identity)))
            using (var lifetime = new CancellationTokenSource(5000))
            {
                try
                {
                    using (WindowsPipe.CreateServer(pipeName, identity.User, TestAccessSid(identity))) { }
                    throw new InvalidOperationException("The first instance must be exclusive.");
                }
                catch (BrokerException) { }

                Task accepted = WindowsPipe.Wait(server, lifetime.Token);
                using (var client = WindowsPipe.Connect(pipeName))
                {
                    await accepted;
                    Check(WindowsPipe.OwnedBy(client.SafePipeHandle, identity.User), "The pipe owner must be checked through the real handle.");
                    Check(!WindowsPipe.IsBrokerServer(client.SafePipeHandle), "A pipe outside SCM must never authenticate as the service.");
                    await WindowsPipe.Write(client, new[] { Protocol.Hello }, lifetime.Token);
                    Check((await WindowsPipe.Read(server, 1, lifetime.Token))[0] == Protocol.Hello, "The pipe handshake failed.");
                    bool elevated = identity.Groups.Any(group => group.Equals(WindowsPipe.Administrators));
                    Check(WindowsPipe.AuthorizedClient(server.SafePipeHandle, identity.User, false) == !elevated, "Authorization must use the connected token and elevation.");
                    Check(!WindowsPipe.AuthorizedClient(server.SafePipeHandle, new SecurityIdentifier(Caller), false), "An incorrect caller SID must be rejected.");

                    using (var timeout = new CancellationTokenSource(100))
                    {
                        Task<byte[]> stalled = WindowsPipe.Read(server, 1, timeout.Token);
                        Check(await Task.WhenAny(stalled, Task.Delay(2000)) == stalled, "The native read deadline must cancel pending I/O.");
                        Check(stalled.IsFaulted || stalled.IsCanceled, "A stalled pipe must not return bytes.");
                    }
                    await WindowsPipe.WriteFrame(client, new byte[] { 11, 22, 33 }, lifetime.Token);
                    Check((await WindowsPipe.ReadFrame(server, 16, lifetime.Token)).SequenceEqual(new byte[] { 11, 22, 33 }), "A timed-out pipe read must leave the instance reusable.");
                }
                server.Disconnect();
                Task next = WindowsPipe.Wait(server, lifetime.Token);
                using (WindowsPipe.Connect(pipeName)) await next;
                server.Disconnect();
                using (var timeout = new CancellationTokenSource(100))
                {
                    Task wait = WindowsPipe.Wait(server, timeout.Token);
                    Check(await Task.WhenAny(wait, Task.Delay(2000)) == wait && (wait.IsFaulted || wait.IsCanceled), "The connection wait must be cancellable while stopping.");
                }
            }
        }

        private static SecurityIdentifier TestAccessSid(WindowsIdentity identity)
        {
            // Local development may itself be inside a Windows AppContainer. Its package SID
            // needs an ACE on this ephemeral fixture. The installed broker uses the ordinary caller SID.
            int length;
            GetTokenInformation(identity.Token, 31, IntPtr.Zero, 0, out length);
            if (length <= 0) return identity.User;
            IntPtr info = Marshal.AllocHGlobal(length);
            try
            {
                if (!GetTokenInformation(identity.Token, 31, info, length, out length)) return identity.User;
                IntPtr sid = Marshal.ReadIntPtr(info);
                return sid == IntPtr.Zero ? identity.User : new SecurityIdentifier(sid);
            }
            finally { Marshal.FreeHGlobal(info); }
        }

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(IntPtr token, int type, IntPtr info, int size, out int needed);

        private static async Task<int> ProbeStatus(SecurityIdentifier expected)
        {
            using (var identity = WindowsIdentity.GetCurrent())
                Console.WriteLine(expected.Equals(identity.User) ? "caller-sid-match" : "caller-sid-mismatch");
            try
            {
                using (var pipe = WindowsPipe.Connect(WindowsPipe.StatusPipe))
                using (var timer = new CancellationTokenSource(Protocol.IoTimeoutMs))
                {
                    Console.WriteLine("pipe-open");
                    Console.WriteLine(WindowsPipe.OwnedBy(pipe.SafePipeHandle, WindowsPipe.ServiceSid) ? "pipe-owner-match" : "pipe-owner-mismatch");
                    bool authentic = WindowsPipe.IsBrokerServer(pipe.SafePipeHandle);
                    Console.WriteLine(authentic ? "scm-match" : "scm-mismatch");
                    if (!authentic) return 1;
                    await WindowsPipe.Write(pipe, new[] { Protocol.Hello }, timer.Token);
                    bool grant = (await WindowsPipe.Read(pipe, 1, timer.Token))[0] == Protocol.Hello;
                    Console.WriteLine(grant ? "pipe-granted" : "pipe-denied");
                }
            }
            catch (BrokerException ex) { Console.WriteLine(ex.Code); return 1; }
            catch (Exception) { Console.WriteLine("pipe-io-failed"); return 1; }
            return 0;
        }
    }
}
