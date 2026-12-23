"""Windows-only ConPTY bridge for the SEA tests. No external Python modules."""
import ctypes as c
from ctypes import wintypes as w
import os
import shutil
import sys
import threading
import time

k = c.WinDLL("kernel32", use_last_error=True)
P, H, D, W = c.c_void_p, w.HANDLE, w.DWORD, w.WORD

def api(name, result, *args):
    fn = getattr(k, name)
    fn.restype, fn.argtypes = result, args
    return fn

def check(result):
    if not result:
        raise c.WinError(c.get_last_error())
    return result

if sys.argv[1] == "probe":
    modes = []
    for fd in (-10, -11):
        mode = D()
        check(api("GetConsoleMode", w.BOOL, H, P)(api("GetStdHandle", H, D)(fd), c.byref(mode)))
        modes.append(mode.value)
    cursor = (D*2)()
    check(api("GetConsoleCursorInfo",w.BOOL,H,P)(k.GetStdHandle(-11),cursor))
    print("MODE", k.GetConsoleCP(), k.GetConsoleOutputCP(), *modes, "cursor", int(bool(cursor[1])))
    sys.exit()

class Startup(c.Structure):
    _fields_ = [("cb",D),("reserved",P),("desktop",P),("title",P),
                ("values",D*8),("show",W),("size",W),("data",P),
                ("stdin",H),("stdout",H),("stderr",H),("attrs",P)]

class Process(c.Structure):
    _fields_ = [("process",H),("thread",H),("pid",D),("tid",D)]

close = api("CloseHandle", w.BOOL, H)
def pipe():
    r, w = H(), H()
    check(k.CreatePipe(c.byref(r), c.byref(w), None, 0))
    return r, w

def run():
    shell, binary = sys.argv[1:]
    os.environ.update(AUDIT_BIN=binary, AUDIT_PY=sys.executable, AUDIT_SCRIPT=os.path.abspath(__file__))
    if shell == "cmd":
        line = 'cmd.exe /d /q /v:on /c chcp 936 >nul & "%AUDIT_PY%" -B "%AUDIT_SCRIPT%" probe & "%AUDIT_BIN%" & echo CLI-RETURN=!errorlevel! & "%AUDIT_PY%" -B "%AUDIT_SCRIPT%" probe'
    else:
        line = 'pwsh.exe -NoProfile -NonInteractive -Command "chcp.com 936 > $null; & $env:AUDIT_PY -B $env:AUDIT_SCRIPT probe; & $env:AUDIT_BIN; echo CLI-RETURN=$LASTEXITCODE; & $env:AUDIT_PY -B $env:AUDIT_SCRIPT probe"'
    exe = shutil.which(shell+".exe")
    assert exe, shell
    ri, wi = pipe()
    ro, wo = pipe()
    pc = H()
    hr = api("CreatePseudoConsole", c.c_long, D, H, H, D, P)(112 | 36<<16, ri, wo, 0, c.byref(pc))
    if hr:
        raise OSError("CreatePseudoConsole failed: %x" % hr)
    close(ri)
    close(wo)
    init = api("InitializeProcThreadAttributeList", w.BOOL, P,D,D,P)
    size = c.c_size_t()
    init(None,1,0,c.byref(size))
    buf = c.create_string_buffer(size.value)
    check(init(buf,1,0,c.byref(size)))
    check(api("UpdateProcThreadAttribute",w.BOOL,P,D,c.c_size_t,P,c.c_size_t,P,P)(
        buf,0,0x20016,pc,c.sizeof(H),None,None))
    si = Startup(cb=c.sizeof(Startup),attrs=c.addressof(buf))
    pi = Process()
    job = check(api("CreateJobObjectW",H,P,P)(None,None))
    std = {fd: api("GetStdHandle",H,D)(fd) for fd in (-10,-11,-12)}
    # A redirected parent's pipes can otherwise bypass the console completely.
    try:
        for fd in std:
            check(api("SetStdHandle",w.BOOL,D,H)(fd,None))
        check(api("CreateProcessW",w.BOOL,w.LPCWSTR,w.LPWSTR,P,P,w.BOOL,D,P,w.LPCWSTR,P,P)(
            exe,c.create_unicode_buffer(line),None,None,False,0x80004,None,None,c.byref(si),c.byref(pi)))
    finally:
        for fd, handle in std.items():
            check(api("SetStdHandle",w.BOOL,D,H)(fd,handle))
    api("DeleteProcThreadAttributeList",None,P)(buf)
    wait = api("WaitForSingleObject",D,H,D)
    terminate = api("TerminateJobObject",w.BOOL,H,D)
    read_file = api("ReadFile",w.BOOL,H,P,D,P,P)
    write_file = api("WriteFile",w.BOOL,H,P,D,P,P)
    def transfer(read, write):
        data = c.create_string_buffer(65536)
        count = D()
        while read_file(read,data,len(data),c.byref(count),None) and count.value:
            if not write_file(write,data,count,c.byref(count),None):
                break
    get = api("GetStdHandle",H,D)
    output = threading.Thread(target=transfer,args=(ro,get(-11)),daemon=True)
    output.start()
    try:
        # KILL_ON_JOB_CLOSE protects against a failed test killing the bridge.
        limits = (D * 36)()
        limits[4] = 0x2000
        check(api("SetInformationJobObject",w.BOOL,H,D,P,D)(job,9,limits,c.sizeof(limits)))
        check(api("AssignProcessToJobObject",w.BOOL,H,H)(job,pi.process))
        threading.Thread(target=transfer,args=(get(-10),wi),daemon=True).start()
        api("ResumeThread",D,H)(pi.thread)
        if wait(pi.process,120000)!=0:
            raise TimeoutError("Interactive shell failed to exit")
        # JOBOBJECT_BASIC_ACCOUNTING_INFORMATION ends with four DWORD counters.
        info = (D*12)()
        query = api("QueryInformationJobObject",w.BOOL,H,D,P,D,P)
        started = time.monotonic()
        check(query(job,1,info,c.sizeof(info),None))
        at_exit = info[10]
        # A process handle can signal just before the job counters settle.
        while info[10] and time.monotonic() - started < 2:
            time.sleep(.05)
            check(query(job,1,info,c.sizeof(info),None))
        print("job: total=%d active=%d at_exit=%d drain_ms=%d" % (
            info[9],info[10],at_exit,round((time.monotonic()-started)*1000)),file=sys.stderr,flush=True)
        if info[10]:
            raise RuntimeError("Orphaned process in the console job")
    finally:
        terminate(job,1)
        for handle in (job, pi.thread, pi.process, wi):
            close(handle)
        api("ClosePseudoConsole",None,H)(pc)
        output.join(5)
        close(ro)

run()
