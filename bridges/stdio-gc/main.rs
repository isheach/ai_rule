//! One stdio connection belongs to one Codex client. Only the expensive Node
//! process is disposable. Do not share environments, authority or task state.
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    env,
    ffi::OsString,
    io::{self, BufRead, BufReader, Read, Write},
    os::windows::process::CommandExt,
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender},
    thread,
    time::{Duration, Instant},
};

const NODE: &str = env!("DSH_NODE_EXE");
const DISCOVERY_IDLE: Duration = Duration::from_secs(5);
const TOOL_IDLE: Duration = Duration::from_secs(120);
const CREATE_NO_WINDOW: u32 = 0x08000000;
type Result<T> = io::Result<T>;
fn invalid() -> io::Error {
    io::Error::other("unexpected MCP framing")
}

enum Message {
    Client(Vec<u8>),
    Server(u64, Vec<u8>),
    End,
    Stopped(u64),
}

fn read_line(input: &mut impl BufRead, max: u64) -> Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    let n = input.take(max + 1).read_until(b'\n', &mut line)?;
    if n == 0 {
        return Ok(None);
    }
    if n as u64 > max || line.last() != Some(&b'\n') {
        return Err(invalid());
    }
    Ok(Some(line))
}

fn client_reader(tx: SyncSender<Message>) {
    let mut input = io::stdin().lock();
    while let Ok(Some(line)) = read_line(&mut input, 512000) {
        if !line.iter().all(u8::is_ascii_whitespace) && tx.send(Message::Client(line)).is_err() {
            return;
        }
    }
    let _ = tx.send(Message::End);
}

fn node(args: &[OsString]) -> Command {
    let mut c = Command::new(NODE);
    c.args(args).creation_flags(CREATE_NO_WINDOW);
    c
}

struct Worker {
    process: Child,
    input: ChildStdin,
}
impl Worker {
    fn start(
        args: &[OsString],
        tx: &SyncSender<Message>,
        hello: Option<&[u8]>,
        generation: u64,
    ) -> Result<Self> {
        let mut process = node(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut input = process.stdin.take().ok_or_else(invalid)?;
        let mut output = BufReader::new(process.stdout.take().ok_or_else(invalid)?);
        // On wake, replay only a confirmed initialization. No task or tool
        // arguments are retained or retried, even if a worker dies mid-call.
        if let Some(init) = hello {
            let request: Value = serde_json::from_slice(init)?;
            input.write_all(init)?;
            let response = read_line(&mut output, 1024 * 1024)?.ok_or_else(invalid)?;
            let reply: Value = serde_json::from_slice(&response)?;
            if reply.get("id") != request.get("id") || !reply["result"]["capabilities"].is_object()
            {
                return Err(invalid());
            }
            input.write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")?;
        }
        let send = tx.clone();
        thread::spawn(move || {
            while let Ok(Some(line)) = read_line(&mut output, 64 * 1024 * 1024) {
                if send.send(Message::Server(generation, line)).is_err() {
                    return;
                }
            }
            let _ = send.send(Message::Stopped(generation));
        });
        Ok(Self { process, input })
    }
    fn close(mut self) -> Result<()> {
        // Let the registered bridge's own EOF handler settle and exit.
        drop(self.input);
        self.process.wait()?;
        Ok(())
    }
}

enum Request {
    Init(Vec<u8>),
    Other,
    Start,
    Observe,
}

#[derive(Default)]
struct Activity {
    hello: Option<Vec<u8>>,
    pending: HashMap<String, Request>,
    owned: HashSet<String>,
    uncertain: bool,
    used: bool,
}
fn rpc_id(v: &Value) -> Option<String> {
    v.get("id")
        .filter(|id| id.is_number() || id.is_string())
        .map(Value::to_string)
}
impl Activity {
    fn idle_after(&self) -> Option<Duration> {
        if self.hello.is_none()
            || self.uncertain
            || !self.owned.is_empty()
            || !self.pending.is_empty()
        {
            return None;
        }
        Some(if self.used { TOOL_IDLE } else { DISCOVERY_IDLE })
    }
    fn request(&mut self, v: &Value, line: &[u8]) {
        let Some(id) = rpc_id(v) else {
            if v.get("id").is_some() || v["method"] == "tools/call" {
                self.uncertain = true;
            }
            return;
        };
        let request = match v["method"].as_str() {
            Some("initialize") => Request::Init(line.to_vec()),
            Some("tools/call") => {
                self.used = true;
                match v["params"]["name"].as_str().unwrap_or("") {
                    "start_pool_task"
                    | "run_pool_task"
                    | "start_sol_coordination"
                    | "run_sol_coordination"
                    | "start_dsh_task"
                    | "run_dsh_task" => Request::Start,
                    "get_pool_task"
                    | "wait_pool_task"
                    | "cancel_pool_task"
                    | "get_dsh_task"
                    | "wait_dsh_task"
                    | "cancel_dsh_task"
                    | "get_sol_coordination"
                    | "wait_sol_coordination"
                    | "cancel_sol_coordination" => Request::Observe,
                    _ => Request::Other,
                }
            }
            _ => Request::Other,
        };
        if self.pending.insert(id, request).is_some() {
            self.uncertain = true;
        }
    }
    fn response(&mut self, reply: &Value) {
        if reply.get("method").is_some() {
            return;
        }
        let Some(id) = rpc_id(reply) else {
            return;
        };
        let Some(request) = self.pending.remove(&id) else {
            return;
        };
        match request {
            Request::Init(hello) => {
                if reply["result"]["capabilities"].is_object() {
                    self.hello = Some(hello);
                }
            }
            Request::Other => (),
            Request::Start | Request::Observe => {
                let result = &reply["result"];
                let structured = &result["structuredContent"];
                let text = result["content"][0]["text"]
                    .as_str()
                    .and_then(|v| serde_json::from_str::<Value>(v).ok());
                let task = if structured["task_id"].is_string() {
                    structured
                } else {
                    text.as_ref().unwrap_or(structured)
                };
                let Some(key) = task["task_id"].as_str() else {
                    if matches!(request, Request::Start)
                        && structured["error"]["admission_state"] != "not_accepted"
                        && task["admission_state"] != "not_accepted"
                    {
                        self.uncertain = true;
                    }
                    return;
                };
                match task["status"].as_str() {
                    Some(
                        "completed" | "failed" | "cancelled" | "timed_out" | "schedule_stopped"
                        | "refused" | "not_accepted",
                    ) => {
                        self.owned.remove(key);
                    }
                    _ if matches!(request, Request::Start) => {
                        self.owned.insert(key.to_owned());
                    }
                    _ => (),
                }
            }
        }
    }
}

fn serve(args: &[OsString]) -> Result<()> {
    let (tx, rx): (SyncSender<Message>, Receiver<Message>) = sync_channel(16);
    let sender = tx.clone();
    thread::spawn(move || client_reader(sender));
    let mut activity = Activity::default();
    let mut worker: Option<Worker> = None;
    let mut generation = 0;
    let mut last = Instant::now();
    let mut stdout = io::stdout().lock();
    loop {
        let event = match worker.as_ref().and_then(|_| activity.idle_after()) {
            None => rx.recv().map_err(|_| invalid())?,
            Some(delay) => match rx.recv_timeout(delay.saturating_sub(last.elapsed())) {
                Ok(event) => event,
                Err(RecvTimeoutError::Disconnected) => return Err(invalid()),
                Err(RecvTimeoutError::Timeout) => {
                    if let Some(w) = worker.take() {
                        w.close()?;
                    }
                    // Requests can queue during shutdown. Generation tags
                    // prevent a late EOF from closing the replacement worker.
                    activity.used = false;
                    continue;
                }
            },
        };
        match event {
            Message::End => {
                drop(rx);
                if let Some(w) = worker.take() {
                    w.close()?;
                }
                return Ok(());
            }
            Message::Stopped(n) => {
                if n == generation && worker.is_some() {
                    return Err(io::Error::other("MCP worker disconnected"));
                }
            }
            Message::Client(line) => {
                let v: Value = serde_json::from_slice(&line)?;
                if activity.hello.is_some()
                    && v["jsonrpc"] == "2.0"
                    && v["method"] == "ping"
                    && rpc_id(&v).is_some()
                {
                    writeln!(
                        stdout,
                        "{}",
                        json!({"jsonrpc":"2.0","id":v["id"],"result":{}})
                    )?;
                    stdout.flush()?;
                    continue;
                }
                if worker.is_none() {
                    generation += 1;
                    worker = Some(Worker::start(
                        args,
                        &tx,
                        activity.hello.as_deref(),
                        generation,
                    )?);
                }
                activity.request(&v, &line);
                worker.as_mut().unwrap().input.write_all(&line)?;
            }
            Message::Server(n, line) => {
                if n != generation || worker.is_none() {
                    continue;
                }
                match serde_json::from_slice(&line) {
                    Ok(value) => activity.response(&value),
                    Err(_) => activity.uncertain = true,
                }
                stdout.write_all(&line)?;
                stdout.flush()?;
            }
        }
        last = Instant::now();
    }
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let entry = Path::new(args.first().ok_or_else(invalid)?);
    if !entry.is_absolute() || !entry.is_file() || !Path::new(NODE).is_absolute() {
        return Err(invalid());
    }
    if [
        "bridges/pool/cli.mjs",
        "bridges/sol/cli.mjs",
        "bridges/provider/vision-cli.mjs",
    ]
    .iter()
    .any(|s| entry.ends_with(s))
    {
        std::process::exit(node(&args).status()?.code().unwrap_or(1));
    }
    if ![
        "bridges/pool/server.mjs",
        "bridges/dsh/server.mjs",
        "bridges/sol/server.mjs",
    ]
    .iter()
    .any(|s| entry.ends_with(s))
    {
        return Err(invalid());
    }
    serve(&args)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn hello() -> Activity {
        let mut a = Activity::default();
        assert_eq!(a.idle_after(), None);
        let v = json!({"id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18"}});
        a.request(&v, &serde_json::to_vec(&v).unwrap());
        assert_eq!(a.idle_after(), None);
        a.response(&json!({"id":0,"result":{"capabilities":{"tools":{}}}}));
        assert_eq!(a.idle_after(), Some(DISCOVERY_IDLE));
        a
    }
    fn tool(a: &mut Activity, id: usize, name: &str) {
        let v = json!({"id":id,"method":"tools/call","params":{"name":name}});
        a.request(&v, b"never replay this");
        assert_eq!(a.idle_after(), None);
    }
    #[test]
    fn overlap_and_notifications() {
        let mut a = hello();
        tool(&mut a, 1, "get_pool_status");
        tool(&mut a, 2, "get_pool_route");
        a.response(&json!({"id":2,"result":{}}));
        a.request(
            &json!({"method":"notifications/cancelled","params":{"requestId":1}}),
            b"",
        );
        a.response(&json!({"id":"1","result":{}}));
        assert_eq!(a.idle_after(), None);
        a.response(&json!({"id":1,"result":{}}));
        assert_eq!(a.idle_after(), Some(TOOL_IDLE));
        assert!(serde_json::from_slice::<Value>(a.hello.as_ref().unwrap()).is_ok());
    }
    #[test]
    fn accepted_jobs_survive_until_their_own_terminal_receipts() {
        let mut a = hello();
        for (i, name) in [
            "start_dsh_task",
            "start_pool_task",
            "start_sol_coordination",
        ]
        .iter()
        .enumerate()
        {
            tool(&mut a, i, name);
            let body = json!({"status":"running","task_id":format!("job-{i}")});
            a.response(
                &json!({"id":i,"result":{"content":[{"type":"text","text":body.to_string()}]}}),
            );
        }
        assert_eq!(a.owned.len(), 3);
        for (i, s) in [
            (4, "completed"),
            (0, "unknown_after_disconnect"),
            (0, "failed"),
            (1, "timed_out"),
            (2, "completed"),
        ] {
            tool(&mut a, 9, "wait_pool_task");
            a.response(&json!({"id":9,"result":{"structuredContent":{"task_id":format!("job-{i}"),"status":s}}}));
            assert_eq!(a.idle_after(), if i == 2 { Some(TOOL_IDLE) } else { None });
        }
    }
    #[test]
    fn ambiguous_start_holds_connection() {
        let mut a = hello();
        tool(&mut a, 1, "run_pool_task");
        a.response(&json!({"id":1,"result":{"isError":true,"structuredContent":{"error":{"admission_state":"not_accepted"}}}}));
        assert_eq!(a.idle_after(), Some(TOOL_IDLE));
        tool(&mut a, 2, "start_sol_coordination");
        a.response(&json!({"id":2,"error":{"code":-32603}}));
        assert_eq!(a.idle_after(), None);
    }
    #[test]
    fn duplicate_id_is_never_collected() {
        let mut a = hello();
        tool(&mut a, 4, "get_pool_status");
        tool(&mut a, 4, "get_sol_coordination");
        a.response(&json!({"id":4,"result":{}}));
        assert_eq!(a.idle_after(), None);
    }
}
