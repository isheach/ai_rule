using System;
using System.Diagnostics;
using System.Threading;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading.Tasks;

internal static partial class VisionWorker
{
    private const string Profile = "AiRuleDshVisionLogin-47831-v1";
#if !DSH_VISION_INSTALLED
    private const string NativeHash = "C6B97F2ED1745EBCA73357EF7299E16F65F03DC36E60A7E1A6C26121E0D6E954";
#endif
    private const uint SuspendedWithPrivatePipes = 0x08080404;
    private static readonly Encoding Utf8 = new UTF8Encoding(false);

    [StructLayout(LayoutKind.Sequential)] private struct Capability { public IntPtr Sid; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential)] private struct SecurityCapabilities { public IntPtr Profile, List; public uint Count, Reserved; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int Size;
        public string Reserved, Desktop, Title;
        public int X, Y, Width, Height, XCount, YCount, Fill, Flags;
        public short Show, ReservedBytes;
        public IntPtr ReservedBuffer, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] private struct StartupInfoEx { public StartupInfo Info; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessInfo { public IntPtr Process, Thread; public int Pid, Tid; }
    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct JobExtendedLimits
    {
        public JobLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)] private static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr capabilities, uint count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)] private static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("advapi32.dll")] private static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool ConvertStringSidToSid(string value, out IntPtr sid);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr data, int size, out int needed);
    [DllImport("advapi32.dll")] private static extern bool EqualSid(IntPtr left, IntPtr right);
    [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll")] private static extern bool TerminateProcess(IntPtr process, uint exit);
    [DllImport("kernel32.dll")] private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobExtendedLimits info, int bytes);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
        bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInfo process);

    private static string Yes(bool value) { return value ? "true" : "false"; }
    private static string Quote(string value) { return "\"" + value + "\""; }
    private static int CurrentPid() { using (var p = Process.GetCurrentProcess()) return p.Id; }
    private static void Check(bool ok, string phase) { if (!ok) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), phase); }

    private static void VerifyToken(IntPtr process, IntPtr sid)
    {
        IntPtr token;
        Check(OpenProcessToken(process, 8, out token), "read-token");
        try
        {
            int size;
            GetTokenInformation(token, 31, IntPtr.Zero, 0, out size);
            Check(size > IntPtr.Size, "token-size");
            IntPtr result = Marshal.AllocHGlobal(size);
            try
            {
                Check(GetTokenInformation(token, 31, result, size, out size), "read-AppContainer-sid");
                if (Marshal.ReadIntPtr(result) == IntPtr.Zero || !EqualSid(sid, Marshal.ReadIntPtr(result))) throw new IOException("wrong-AppContainer-sid");
            }
            finally { Marshal.FreeHGlobal(result); }
        }
        finally { CloseHandle(token); }
    }

    private static string EnvironmentFor(string data)
    {
        string win = Environment.GetEnvironmentVariable("SystemRoot");
        string local = Path.Combine(data, "local"), roaming = Path.Combine(data, "roaming"), temp = Path.Combine(data, "temp");
        foreach (string folder in new[] { local, roaming, temp }) Directory.CreateDirectory(folder);
        string explicitProxy;
        int localPort;
        if (Int32.TryParse(Environment.GetEnvironmentVariable("DSH_VISION_VERIFIED_LOCAL_PORT"), out localPort) && localPort > 0 && localPort <= 65535)
        {
            string loopback = "http://127.0.0.1:" + localPort.ToString(CultureInfo.InvariantCulture);
            explicitProxy = "HTTPS_PROXY=" + loopback + "\0HTTP_PROXY=" + loopback + "\0";
        }
        else if(String.IsNullOrEmpty(Environment.GetEnvironmentVariable("DSH_VISION_VERIFIED_LOCAL_PORT"))) explicitProxy="";
        else throw new IOException("Invalid loopback proxy");
        return "AGY_CLI_DISABLE_AUTO_UPDATE=true\0APPDATA=" + roaming + "\0HOME="+data+"\0" + explicitProxy + "LOCALAPPDATA=" + local + "\0NO_PROXY=localhost,127.0.0.1\0PATH=" + Path.Combine(win, "System32") + "\0SystemRoot=" + win +
            "\0TEMP=" + temp + "\0TMP=" + temp + "\0USERPROFILE=" + data + "\0WINDIR=" + win + "\0\0";
    }


    const string Policy="{\"agentMode\":\"plan\",\"toolPermission\":\"strict\",\"allowNonWorkspaceAccess\":false,\"enableTerminalSandbox\":true,\"permissions\":{\"allow\":[],\"ask\":[],\"deny\":[\"read_file(*)\",\"write_file(*)\",\"read_url(*)\",\"execute_url(*)\",\"download_url(*)\",\"command(*)\",\"unsandboxed(*)\",\"mcp(*)\"]}}";
    const string Agent="---\nname: dsh-vision-proof\ndescription: Inspect only supplied content in a single read-only request.\ntools: [ask_question]\nmainAgent: true\nsubagent: false\nexcludeDefaultComponents: true\ninheritCustomizations: false\ninheritMcp: false\ncommandExecutionPolicy: off\n---\nRespond only to the supplied request. Do not delegate. Do not ask questions.\n";

    // Exclusive, bounded work on dedicated AGY data. No login bytes are copied.
    // An atomic rename or a .new marker is the only proof we own a scratch item.
    static string[] Items(string data, string cli)
    {
        var paths=new System.Collections.Generic.List<string>();
        foreach(var leaf in new[]{"annotations","brain","builtin","cache","conversations","conversation_summaries.db","conversation_summaries.db-wal",
            "conversation_summaries.db-shm","log","cli.log","crashes","jetski_state.pbtxt","settings.json","scratch","artifacts","sessions",
            "implicit","jetbox_summaries_proto.pb","history","conversation_summaries.db-journal"})
            paths.Add(Path.Combine(cli,leaf));
        foreach(var leaf in new[]{"workspace","temp","local","roaming","AppData",@".gemini\config"})
            paths.Add(Path.Combine(data,leaf));
        return paths.ToArray();
    }
    static bool Exists(string p) { return File.Exists(p)||Directory.Exists(p); }
    static void Regular(string p) {
        if((File.GetAttributes(p)&FileAttributes.ReparsePoint)!=0)throw new IOException("Rejected link");
    }
    static void Move(string p,string q) {
        Regular(p);
        if(Directory.Exists(p))Directory.Move(p,q);else File.Move(p,q);
    }
    static void RemoveOwned(string root,string p)
    {
        if(!Path.GetFullPath(p).StartsWith(root+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase))throw new IOException("Scope");
        if(!Exists(p))return;
        Regular(p);
        if(Directory.Exists(p)){
            foreach(string file in Directory.GetFileSystemEntries(p))RemoveOwned(root,file);
            Directory.Delete(p);
        }else File.Delete(p);
    }
    static void Restore(string stash,string data,string[] paths)
    {
        if(!Directory.Exists(stash))return;
        Regular(stash);
        for(int n=paths.Length-1;n>=0;n--){
            var saved=Path.Combine(stash,n.ToString(CultureInfo.InvariantCulture));
            string fresh=saved+".new";
            if(Exists(saved)){
                if(Exists(fresh))throw new IOException("Ambiguous recovery");
                Regular(saved);RemoveOwned(data,paths[n]);Move(saved,paths[n]);
            }else if(File.Exists(fresh)){
                Regular(fresh);RemoveOwned(data,paths[n]);File.Delete(fresh);
            }
        }
        Directory.Delete(stash);
    }
    const string Artist="---\nname: dsh-vision-proof\ndescription: Create a single image with the built-in image generator.\ntools: [generate_image]\nmainAgent: true\nsubagent: false\nexcludeDefaultComponents: true\ninheritCustomizations: false\ninheritMcp: false\ncommandExecutionPolicy: off\n---\nGenerate exactly one image using generate_image. Use the default artifact directory. Do not delegate, read unrelated files, or use other tools. Return a short completion message.\n";
    static void Prepare(string stash,string[] paths,string data,string cwd,string cli,bool render)
    {
        Directory.CreateDirectory(stash);Regular(stash);
        for(int i=0;i<paths.Length;i++){
            string saved=Path.Combine(stash,i.ToString(CultureInfo.InvariantCulture));
            if(Exists(paths[i]))Move(paths[i],saved);
            else using(File.Create(saved+".new")){}
        }
        var agents=Directory.CreateDirectory(Path.Combine(cwd,".agents","agents"));
        var cfg=Directory.CreateDirectory(Path.Combine(data,".gemini","config"));
        File.WriteAllText(Path.Combine(cfg.FullName,"mcp_config.json"),"{\"mcpServers\":{}}",Utf8);
        File.WriteAllText(Path.Combine(cli,"settings.json"),Policy,Utf8);
        File.WriteAllText(Path.Combine(agents.FullName,"dsh-vision-proof.md"),render?Artist:Agent,Utf8);
    }
    static int Run(string mode){
        string root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),".ai-rule-framework-recovery","vision-login-47831");
        string data=Path.Combine(root,"data"),bin=Path.Combine(root,"client"),gemini=Path.Combine(data,".gemini"),
                cli=Path.Combine(gemini,"antigravity-cli"),cwd=Path.Combine(data,"workspace"),exe=Path.Combine(bin,"agy.exe"),
                stash=Path.Combine(root,"vision-job-v1");
        foreach(string p in new[]{Path.GetDirectoryName(root),root,bin,exe,data,gemini,cli})Regular(p);
        using(var guard=new Mutex(false,@"Local\AiRuleDshVisionSignIn47831")){
            bool got=false;try{got=guard.WaitOne(0);}catch(AbandonedMutexException){got=true;}
            if(!got)return 74;
            IntPtr sid=IntPtr.Zero;
            string[] paths=Items(data,cli);
            try {
                Restore(stash,data,paths);
                if(mode=="recover")return 0;
                var tokenFile=Path.Combine(cli,"antigravity-oauth-token");
                if(File.Exists(tokenFile))Regular(tokenFile);
                if((mode=="acp"||mode=="generate") && (!Console.IsInputRedirected||!Console.IsOutputRedirected||!Console.IsErrorRedirected))return 72;
                if(DeriveAppContainerSidFromAppContainerName(Profile,out sid)!=0||sid==IntPtr.Zero)return 71;
                using(var held=File.OpenRead(exe))
                using(var sha=SHA256.Create()){
                    if(BitConverter.ToString(sha.ComputeHash(held)).Replace("-","")!=NativeHash)return 73;
                    try {
                        Prepare(stash,paths,data,cwd,cli,mode=="generate");
                        using(var policy=File.OpenRead(Path.Combine(cli,"settings.json")))
                        using(var agent=File.OpenRead(Path.Combine(cwd,".agents","agents","dsh-vision-proof.md")))
                        using(var noMcp=File.OpenRead(Path.Combine(gemini,"config","mcp_config.json"))){
                            return StartAcp(exe,data,gemini,cwd,sid,mode);
                        }
                    } finally {Restore(stash,data,paths);}
                }
            } finally {if(sid!=IntPtr.Zero)FreeSid(sid);guard.ReleaseMutex();}
        }
    }
    static int Main(string[] args){
        try {
            if(args.Length==1 && args[0]=="provision"){
                IntPtr sid=IntPtr.Zero;
                int rc=CreateAppContainerProfile(Profile,Profile,"Isolated DSH image review",IntPtr.Zero,0,out sid);
                if(rc==unchecked((int)0x800700B7))rc=DeriveAppContainerSidFromAppContainerName(Profile,out sid);
                if(rc!=0 || sid==IntPtr.Zero)return 71;
                try {Console.WriteLine(new SecurityIdentifier(sid).Value);} finally {FreeSid(sid);}
                return 0;
            }
            if(args.Length>1 || (args.Length==1 && args[0]!="check" && args[0]!="recover" && args[0]!="login" && args[0]!="generate"))return 70;
            return Run(args.Length==0?"acp":args[0]);
        }catch(System.ComponentModel.Win32Exception e){Console.Error.WriteLine("Windows status "+e.NativeErrorCode);return 77;}
        catch(Exception e){Console.Error.WriteLine(e.GetType().Name);return 77;}
    }
    private static int StartAcp(string exe, string data, string gemini, string cwd, IntPtr sid, string mode)
    {
        bool usage=mode=="check",login=mode=="login";
        string args = " acp --stdio --disable-telemetry --include-default-customizations=false --sandbox --log-file NUL" +
            " --gemini-dir " + Quote(gemini) + " --app-data-dir antigravity-cli --agent dsh-vision-proof";
        if(usage) args=" usage --json";
        if(login) args=" login --no-browser";
        using(var input=new AnonymousPipeServerStream(PipeDirection.Out,HandleInheritability.Inheritable))
        using(var output=new AnonymousPipeServerStream(PipeDirection.In,HandleInheritability.Inheritable))
        using(var err=new AnonymousPipeServerStream(PipeDirection.In,HandleInheritability.Inheritable))
        {
            IntPtr internet=IntPtr.Zero, size=IntPtr.Zero, job=IntPtr.Zero;
            Check(ConvertStringSidToSid("S-1-15-3-1",out internet),"network");
            InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref size);
            IntPtr list=Marshal.AllocHGlobal(size), cap=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Capability))),
                conf=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SecurityCapabilities))),
                handles=Marshal.AllocHGlobal(IntPtr.Size*3), env=Marshal.StringToHGlobalUni(EnvironmentFor(data));
            bool init=false;
            try {
                init=InitializeProcThreadAttributeList(list,2,0,ref size);Check(init,"init");
                Marshal.StructureToPtr(new Capability { Sid=internet, Attributes=4 },cap,false);
                Marshal.StructureToPtr(new SecurityCapabilities {Profile=sid,List=cap,Count=1},conf,false);
                Check(UpdateProcThreadAttribute(list,0,new IntPtr(0x00020009),conf,new IntPtr(Marshal.SizeOf(typeof(SecurityCapabilities))),IntPtr.Zero,IntPtr.Zero),"sid");
                IntPtr i=input.ClientSafePipeHandle.DangerousGetHandle(),o=output.ClientSafePipeHandle.DangerousGetHandle(),e=err.ClientSafePipeHandle.DangerousGetHandle();
                Marshal.WriteIntPtr(handles,i);Marshal.WriteIntPtr(handles,IntPtr.Size,o);Marshal.WriteIntPtr(handles,2*IntPtr.Size,e);
                Check(UpdateProcThreadAttribute(list,0,new IntPtr(0x00020002),handles,new IntPtr(IntPtr.Size*3),IntPtr.Zero,IntPtr.Zero),"pipes");
                job=CreateJobObject(IntPtr.Zero,null);Check(job!=IntPtr.Zero,"job");
                var limit=new JobExtendedLimits {Basic=new JobLimits { Flags=0x2008, ActiveProcesses=1 }};
                Check(SetInformationJobObject(job,9,ref limit,Marshal.SizeOf(typeof(JobExtendedLimits))),"policy");
                var si=new StartupInfoEx {Info=new StartupInfo{Size=Marshal.SizeOf(typeof(StartupInfoEx)),Flags=0x100,Input=i,Output=o,Error=e},Attributes=list};
                ProcessInfo p;
                Check(CreateProcess(exe,new StringBuilder(Quote(exe)+args),IntPtr.Zero,IntPtr.Zero,true,SuspendedWithPrivatePipes,env,cwd,ref si,out p),"create");
                try {
                    VerifyToken(p.Process,sid);
                    Check(AssignProcessToJobObject(job,p.Process),"containment");
                    input.DisposeLocalCopyOfClientHandle();output.DisposeLocalCopyOfClientHandle();err.DisposeLocalCopyOfClientHandle();
                    Console.Error.WriteLine("VERIFIED_APPCONTAINER_JOB_ONE_STRICT_SETTINGS");
                    Task.Run(()=>{try{if(!usage)Console.OpenStandardInput().CopyTo(input);} catch(IOException){} finally{input.Close();}});
                    bool gotUsage=false;
                    var writer=Task.Run(()=>{try{if(usage){using(var r=new StreamReader(output))gotUsage=r.ReadToEnd().TrimStart().StartsWith("{");}else output.CopyTo(Console.OpenStandardOutput());}catch(IOException){}});
                    var drain=Task.Run(()=>{try{
                        if(usage) {
                            using(var sr=new StreamReader(err)){
                                string diag=sr.ReadToEnd().ToLowerInvariant();
                                if(diag.Contains("not logged")||diag.Contains("not signed")||diag.Contains("login")||diag.Contains("sign in")||diag.Contains("oauth")||diag.Contains("authenticat"))Console.Error.WriteLine("LOGIN_NEEDED");
                                else if(diag.Contains("denied")||diag.Contains("permission"))Console.Error.WriteLine("ACCESS_DENIED");
                                else if(diag.Length>0)Console.Error.WriteLine("USAGE_UNAVAILABLE");
                            }
                        }else err.CopyTo(login?Console.OpenStandardError():Stream.Null);
                    }catch(IOException){}});
                    Check(ResumeThread(p.Thread)!=uint.MaxValue,"resume");
                    if(WaitForSingleObject(p.Process,usage?35000u:login?600000u:630000u)!=0){TerminateProcess(p.Process,75);return 75;}
                    writer.Wait(2000);drain.Wait(1000);
                    uint status;Check(GetExitCodeProcess(p.Process,out status),"exit");
                    return usage && (status!=0 || !gotUsage) ? 82 : (int)status;
                }catch{TerminateProcess(p.Process,76);throw;}
                finally{CloseHandle(p.Thread);CloseHandle(p.Process);}
            }finally{
                if(job!=IntPtr.Zero)CloseHandle(job);
                if(init)DeleteProcThreadAttributeList(list);
                Marshal.FreeHGlobal(list);Marshal.FreeHGlobal(cap);Marshal.FreeHGlobal(conf);Marshal.FreeHGlobal(handles);Marshal.FreeHGlobal(env);LocalFree(internet);
            }
        }
    }
}
