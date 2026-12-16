"""Build-time Win32 resource update for the staged Node.js executable."""
import ctypes as c
from ctypes import wintypes as w
from pathlib import Path
import sys

kernel = c.WinDLL("kernel32", use_last_error=True)
begin = kernel.BeginUpdateResourceW
begin.argtypes = (w.LPCWSTR, w.BOOL)
begin.restype = w.HANDLE
update = kernel.UpdateResourceW
update.argtypes = (w.HANDLE, c.c_void_p, w.LPCWSTR, w.WORD, c.c_void_p, w.DWORD)
update.restype = w.BOOL
end = kernel.EndUpdateResourceW
end.argtypes = (w.HANDLE, w.BOOL)
end.restype = w.BOOL

exe, blob = map(Path, sys.argv[1:])
if exe.parent != Path(__file__).resolve().parents[1] / "dist" or exe.name != "slim-cc.exe":
    raise ValueError("Only the private build copy may be updated")
data = blob.read_bytes()
handle = begin(str(exe), False)
if not handle:
    raise c.WinError(c.get_last_error())
try:
    if not update(handle, 10, "NODE_SEA_BLOB", 0, data, len(data)):
        raise c.WinError(c.get_last_error())
except BaseException:
    end(handle, True)
    raise
if not end(handle, False):
    raise c.WinError(c.get_last_error())
