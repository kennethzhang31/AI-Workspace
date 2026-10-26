# Scoped repository tools

`RepoTools.open(root, options?)` binds one canonical absolute project directory to
its device/inode identity. `list({path?: string})` and `read({path: string})` return
bounded file information; `prepareWrite({path, content, expectedSha256})` returns
an immutable operation and a one-use `apply()` closure. The caller must obtain and
consume an exact approval for the operation before calling `apply()`. Preparation
never writes a file. A failed or uncertain apply is not retried by the broker.

Only the fixed Python standard-library helper executes. Its source is loaded into
process memory before handling model requests; paths, file contents and request
arguments are stdin data, never executable code or shell fragments. The child has
an empty environment, isolated Python imports, bounded I/O and a five-second
process deadline. No repository commands, hooks, scripts or modules execute.

The broker uses directory descriptors and `O_NOFOLLOW` for every root/path
component and leaf, rejects traversal and noncanonical paths, refuses hardlinked
regular files, and filters protected metadata, credential, dependency and control
names. Reads are UTF-8 text, at most 64 KiB; new file content is at most 8 KiB and
the complete approved operation is at most 12 KiB serialized. Listings stop at
200 entries or a bounded scan. Parent directories must already exist.

`forbiddenRoots` excludes additional application state from listing, reading and
writing. `forbiddenWriteRoots` preserves readable but immutable application
paths. The running application's installation directory is always forbidden for
writes: self-development needs a separate checkout, so agent edits cannot replace
code that future host processes execute. The helper rechecks these boundaries at
apply time, together with root identity and expected content hash. Root `/`, the
user home itself, broad system roots and symlinked roots are refused.

Existing writes use Linux `renameat2(RENAME_EXCHANGE)`: a fully written/fsynced
temporary file is swapped atomically, and the displaced inode/hash is checked.
Detected races are rolled back while the published entry is still the broker's.
If an external writer has already replaced it, the broker preserves the displaced
file under the protected `.aiws-write-*` namespace and returns `uncertain` rather
than clobbering the newer entry. Disk failure before publication leaves the old
file intact; publication/storage uncertainty must remain visible to the caller.

This is not a linearizable compare-and-swap against uncooperative editors or
hostile processes with the same OS identity. Broker writers take advisory inode
locks, but another application can ignore them or modify an already-open inode.
Pause overlapping external editing during an approved apply. A detected uncertain
race may leave a protected recovery file requiring operator review. The broker
provides no shell sandbox, native-tool permission, directory creation, deletion,
Git operation, automatic merge or replay.
