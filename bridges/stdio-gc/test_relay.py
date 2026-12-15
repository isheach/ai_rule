"""Windows integration tests, using an isolated local MCP server with no model."""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import tomllib
import unittest

from manage import close, discover, exchange, replace_commands


SERVER = r"""
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const log=s=>appendFileSync(process.argv[2],s+'\n');
const send=(id,result)=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
let initialized=false;
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line);
  if(method==='initialize') {
    if(initialized) process.exit(8);
    initialized=true;
    log('init');
    return send(id,{capabilities:{tools:{}}});
  }
  if(!initialized)process.exit(9);
  if(method==='notifications/cancelled')return send(params.requestId,{status:'cancelled'});
  if(method==='tools/list')return send(id,{tools:[{name:'dummy'}],pid:process.pid});
  if(method!=='tools/call')return;
  log(params.name);
  if(params.name==='run_pool_task')return;
  if(params.name==='fail')process.exit(11);
  send(id,{structuredContent:{task_id:'only',status:'completed'},pid:process.pid});
});
"""


class RelayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        d = tempfile.TemporaryDirectory(prefix="dsh-gc-fixture-")
        self.addCleanup(d.cleanup)
        entry = Path(d.name) / "中文 路径/bridges/pool/server.mjs"
        entry.parent.mkdir(parents=True)
        entry.write_text(SERVER, encoding="utf-8")
        self.log = Path(d.name) / "events.txt"
        self.proc, _, tools = await discover(os.environ["DSH_STDIO_TEST_EXE"], {"args":[str(entry),str(self.log)]})
        self.pid = tools["pid"]

    async def asyncTearDown(self):
        if self.proc.returncode is None:
            await close(self.proc)

    async def test_recycle_wake_and_cancel(self):
        await asyncio.sleep(7)
        await exchange(self.proc,"ping",81)
        self.assertEqual(self.log.read_text().splitlines(),["init"])
        request = {"jsonrpc":"2.0","method":"tools/call","id":82,"params":{"name":"run_pool_task"}}
        self.proc.stdin.write((json.dumps(request)+"\n").encode())
        current = await exchange(self.proc,"tools/call","parallel",{"name":"get_pool_status"})
        self.assertNotEqual(self.pid,current["pid"])
        await asyncio.sleep(6)
        cancel = {"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":82}}
        self.proc.stdin.write((json.dumps(cancel)+"\n").encode())
        result = json.loads(await asyncio.wait_for(self.proc.stdout.readline(),5))
        self.assertEqual(result["id"],82)
        self.assertEqual(result["result"]["status"],"cancelled")
        self.assertEqual(self.log.read_text().splitlines(),["init","init","run_pool_task","get_pool_status"])

    async def test_unexpected_disconnect_never_replays(self):
        with self.assertRaisesRegex(RuntimeError,"closed before reply"):
            await exchange(self.proc,"tools/call",5,{"name":"fail"})
        self.assertNotEqual(await asyncio.wait_for(self.proc.wait(),5),0)
        self.assertEqual(self.log.read_text().splitlines(),["init","fail"])


class ConfigTests(unittest.TestCase):
    def test_only_registered_command_changes(self):
        original=b"\xef\xbb\xbf[mcp_servers.dsh-framework]\r\ncommand = 'A' # keep\r\nargs = ['B']\r\n[mcp_servers.other]\r\ncommand = 'A'\r\n"
        after=replace_commands(original,{"dsh-framework":r"C:\my tools\dsh-stdio.exe"})
        self.assertEqual(after.count(b"\r\n"),original.count(b"\r\n"))
        self.assertTrue(after.startswith(b"\xef\xbb\xbf"))
        self.assertIn(b"# keep", after)
        t=tomllib.loads(after.decode("utf-8-sig"))
        self.assertEqual(t['mcp_servers']['other']['command'],'A')
        self.assertEqual(t['mcp_servers']['dsh-framework']['args'],['B'])
        self.assertEqual(replace_commands(after,{}),after)


if __name__=="__main__":
    unittest.main(verbosity=2)
