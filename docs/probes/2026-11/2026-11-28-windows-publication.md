# Windows checkout publication feasibility

Date: 2026-11-28. At audit base `0b59aba` the strict guarantees in findings 4 and 6 were not established. The owner subsequently approved the narrower process-recovery contract in the 2026-11-28 amendment; no stronger guarantee is inferred. The tested Windows Node executable reports v26.12.1 and libuv 1.52.1. The package supports Node 20 and newer. The ordinary Codex CLI 0.166.0 native reader and installer grant path remain gated.

## Conditional replacement and exclusion

- Node documents `fs.renameSync(oldPath, newPath)` with two paths and no expected target identity, bytes or revision. The matching Node v26.12.1 vendored libuv source calls `MoveFileExW` with `MOVEFILE_REPLACE_EXISTING` alone. The Win32 APIs `MoveFileExW`, `ReplaceFileW` and `FILE_RENAME_INFORMATION` expose replacement based on the destination name and existence. A byte or file-identity precondition is absent. [Node file system API](https://nodejs.org/api/fs.html#fsrenamesyncoldpath-newpath), [matching libuv source](https://github.com/nodejs/node/blob/v26.12.1/deps/uv/src/win/fs.c#L2171-L2196), [MoveFileExW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw), [ReplaceFileW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew), [Windows rename information](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information).
- Ordinary libuv file opens share read, write and delete. The internal Windows `UV_FS_O_EXLOCK` mode drops sharing, and the tested public Node `fs.constants.O_EXLOCK` is undefined. Exclusive `wx` protects creation of the stage only. Windows sharing modes can deny writer or delete access on handles, but the documented APIs and Node interface do not provide an exclusion that survives release or simultaneously protects the checked checkout configuration and permits its own rename and protected activation publication for existing and absent destinations. The Detent project lease covers cooperating writers. More observations cannot close the interval before the unconditional replacement. [Matching libuv open flags](https://github.com/nodejs/node/blob/v26.12.1/deps/uv/src/win/fs.c#L454-L486), [CreateFileW sharing contract](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew).

## Namespace durability and ordering

- `fsyncSync` uses `FlushFileBuffers` on the supplied handle. The tested rename does not pass `MOVEFILE_WRITE_THROUGH`. Microsoft documents `FlushFileBuffers` for a writable file handle and requires administrative privileges for a volume flush. The `MoveFileExW` write-through documentation expressly describes flushing a copy-and-delete move. It does not establish the complete required namespace ordering for installed directory creation and replacement across protected and checkout directories using Node. `ReplaceFileW` lists its write-through flag as unsupported. No documented, non-administrative Node/Win32 publication sequence was found in the allowed implementation surface for these barriers. [Matching libuv source](https://github.com/nodejs/node/blob/v26.12.1/deps/uv/src/win/fs.c#L2171-L2196), [FlushFileBuffers](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers), [MoveFileExW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw), [ReplaceFileW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew).
- The owned probe below performed no writes outside its single empty temporary directory. Observed `r` opened the directory and `fsync` returned `EPERM`. Both `r+` and `rs+` opened the directory and `fsync` returned successfully. This shows a Windows directory handle can accept a flush in the tested environment. The success status gives no observed recovery after power loss and identifies no documented contract for parent directory names, a file's replacement name, or ordered persistence across volumes. A throw followed by reopening the checkout exercises process recovery only.

```powershell
@'
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'detent-owned-sync-probe-'));
console.log({platform:process.platform, node:process.version, uv:process.versions.uv, O_EXLOCK:fs.constants.O_EXLOCK});
for (const flag of ['r','r+','rs+']) {
  let fd;
  try {
    fd = fs.openSync(dir, flag);
    try { fs.fsyncSync(fd); console.log({flag,open:'ok',sync:'ok'}); }
    catch(e) { console.log({flag,open:'ok',sync:e.code,syscall:e.syscall}); }
  } catch(e) { console.log({flag,open:e.code,syscall:e.syscall}); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
fs.rmdirSync(dir);
'@ | node
```

The original strict contract required a fail-closed decision for these unmet guarantees. Approved standard-contract-v2 narrows publication claims to process recovery and cooperating writers; native-reader and permission prerequisites remain. A supported path would need exclusion or conditional replacement through native writes and activation, plus documented barriers for durable pending, checkout edits and active publication in that order. Any narrower contract requires an explicit owner decision.
