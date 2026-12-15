using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Web.Script.Serialization;

internal static class FakeAgySession
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    private static string Argument(string[] args, string flag)
    {
        int index = Array.IndexOf(args, flag);
        return index >= 0 && index + 1 < args.Length ? args[index + 1] : null;
    }

    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--version")
        {
            Console.WriteLine("1.5.21");
            return 0;
        }
        string previous = Argument(args, "--conversation");
        string session = previous ?? Guid.NewGuid().ToString();
        string model = Argument(args, "--model");
        if (model == "gemini-fixture-rejected")
        {
            Console.Error.WriteLine("Unknown model: " + model);
            return 2;
        }
        string agent = Argument(args, "--agent");
        string settings = Argument(args, "--settings");
        if (String.IsNullOrEmpty(model) || agent != "ai-rule-worker-text" || String.IsNullOrEmpty(settings)) return 3;
        if ((string)Json.Deserialize<Dictionary<string, object>>(settings)["toolPermission"] != "strict") return 3;
        Console.WriteLine(Json.Serialize(new { @event = "init", conversation_id = session, init = new {
            cwd = Environment.CurrentDirectory, agent = agent, model = model,
            tools = new[] { "ask_question", "newly_listed_native_tool" }, permission_mode = "strict"
        } }));
        Console.Out.Flush();

        var input = Json.Deserialize<Dictionary<string, object>>(Console.In.ReadToEnd());
        string prompt = (string)((Dictionary<string, object>)input["message"])["content"];
        Console.Error.WriteLine("Optional tooling: approval required for edits.");
        if (prompt == "fixture:hold")
        {
            string release = model + ".release";
            for (int attempt = 0; attempt < 400 && !File.Exists(release); attempt++) Thread.Sleep(25);
            if (!File.Exists(release)) return 3;
        }
        Console.WriteLine(Json.Serialize(new { @event = "result", result = new {
            status = "SUCCESS", response = "fixture " + prompt, conversation_id = session,
            num_turns = previous == null ? 1 : 2, duration_seconds = previous == null ? .75 : 1.75,
            usage = new { input_tokens = previous == null ? 8 : 15, output_tokens = previous == null ? 2 : 5, cache_read_tokens = previous == null ? 1 : 10 }
        } }));
        return 0;
    }
}
