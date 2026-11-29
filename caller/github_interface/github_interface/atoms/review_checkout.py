"""Pinned review source and bounded, read-only access to tracked files."""
import base64
import json
import re
import shutil
from pathlib import Path, PurePosixPath
from time import monotonic

from .review_diff import OPAQUE_SUFFIXES, _env, _git
from .process_diagnostic import GitProcessError

MAX_FILES = 20_000
MAX_CHECKOUT_BYTES = 256 * 1024 * 1024
MAX_GUIDANCE_BYTES = 256 * 1024
MAX_RESPONSE_BYTES = 64 * 1024
MAX_REQUESTS = 8
MANIFEST = "caller-review.json"
OPAQUE_FILES = OPAQUE_SUFFIXES | {".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf", ".mp3", ".mp4", ".mov", ".pyc", ".pyo"}


def opaque_path(name: str) -> bool:
    # Sparse patterns cannot safely represent line breaks. Keep such files
    # available rather than silently changing which source is accessible.
    return "\n" not in name and "\r" not in name and PurePosixPath(name).suffix.lower() in OPAQUE_FILES


def sparse_literal(name: str) -> str:
    return re.sub(r"([\\*?\[\] ])", r"\\\1", name)


def bounded_tree(tree: dict, required_opaque: frozenset[str] = frozenset()) -> list[dict]:
    if tree.get("truncated") or not isinstance(tree.get("tree"), list):
        raise ValueError("review checkout requires a complete repository tree")
    files = tree["tree"]
    # Sparse checkout excludes opaque blobs, unless the deferred diff needs
    # their contents. Line breaks cannot be excluded by sparse patterns.
    if len(files) > MAX_FILES or sum(item.get("size", 0) for item in files
                                    if not (item.get("type") == "blob" and opaque_path(item["path"])
                                            and item["path"] not in required_opaque)) > MAX_CHECKOUT_BYTES:
        raise ValueError("review checkout exceeds its file or byte limit")
    for item in files:
        path = PurePosixPath(item["path"])
        if path.is_absolute() or ".." in path.parts or any(part.lower() == ".git" for part in path.parts):
            raise ValueError("invalid review repository path")
    return files


def checkout(owner: str, repo: str, head: str, merge_base: str, token: str,
             path: Path, head_tree: dict, base_tree: dict, *, remote: str | None = None,
             diff_files: list[str] | None = None) -> dict:
    if not path.is_absolute() or path.exists():
        raise ValueError("review checkout path must be absolute and unused")
    for sha in (head, merge_base):
        if not re.fullmatch(r"[0-9a-f]{40}", sha):
            raise ValueError("review checkout requires pinned commit SHAs")
    if diff_files is not None and (not isinstance(diff_files, list) or len(diff_files) > MAX_FILES
            or any(not isinstance(name, str) for name in diff_files) or len(set(diff_files)) != len(diff_files)):
        raise ValueError("review diff requires distinct pinned repository paths")
    required_opaque = frozenset(diff_files or [])
    files, base_files = bounded_tree(head_tree, required_opaque), bounded_tree(base_tree, required_opaque)
    guidance = [item for item in base_files if item.get("type") == "blob"
                and item.get("mode") in ("100644", "100755")
                and PurePosixPath(item["path"]).name.lower() in ("agents.md", "claude.md")]
    if sum(item["size"] for item in guidance) > MAX_GUIDANCE_BYTES:
        raise ValueError("repository guidance exceeds its byte limit")
    env = _env(token)
    deadline = monotonic() + 180
    path.mkdir(parents=True, mode=0o700)

    def git(*args, limit=MAX_RESPONSE_BYTES, checkout=False):
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise RuntimeError("review checkout timed out")
        try:
            return _git(str(path), env, *args, limit=limit, timeout=remaining if checkout else min(60, remaining))
        except GitProcessError as error:
            error.diagnostic.update(phase="checkout", repository=f"{owner}/{repo}", expected_head=head,
                                    observed_head=None, merge_base_sha=merge_base)
            raise

    try:
        git("init", "--quiet", "--template=")
        git("remote", "add", "origin", remote or f"https://github.com/{owner}/{repo}.git")
        git("config", "remote.origin.promisor", "true")
        git("config", "remote.origin.partialclonefilter", "blob:none")
        git("fetch", "--quiet", "--no-tags", "--depth=1", "--filter=blob:none", "origin", head, merge_base)
        unavailable = {item["path"]: "Opaque binary payload; text inspection is unavailable."
                       for item in files if item.get("type") == "blob" and opaque_path(item["path"])}
        # A full checkout hydrates every blob despite blob:none. Keep all
        # repository source, but do not download archives for every reviewer.
        sparse = path / ".git" / "info" / "sparse-checkout"
        sparse.parent.mkdir(exist_ok=True)
        sparse.write_text(
            "/*\n" + "".join(f"!/{sparse_literal(name)}\n" for name in sorted(unavailable)))
        git("config", "core.sparseCheckout", "true")
        git("config", "core.sparseCheckoutCone", "false")
        git("-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", head, checkout=True)
        if git("rev-parse", "HEAD").decode().strip() != head:
            raise RuntimeError("review checkout does not match the expected head")
        instructions = []
        for item in sorted(guidance, key=lambda item: (len(PurePosixPath(item["path"]).parts), item["path"])):
            content = git("show", f"{merge_base}:{item['path']}", limit=MAX_GUIDANCE_BYTES).decode("utf-8")
            instructions.append({"path": item["path"], "revision": merge_base, "content": content})
        tracked = [item["path"] for item in files if item.get("type") == "blob"
                   and item.get("mode") in ("100644", "100755")]
        manifest = {"repository": f"{owner}/{repo}", "head_sha": head, "merge_base_sha": merge_base,
                    "files": tracked, "instructions": instructions, "unavailable": unavailable}
        if diff_files is not None:
            available = {item["path"] for item in files + base_files}
            if any(name not in available for name in diff_files):
                raise ValueError("review diff requires distinct pinned repository paths")
            diff = git("-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
                       merge_base, head, "--", *(f":(literal){name}" for name in sorted(diff_files)),
                       limit=MAX_CHECKOUT_BYTES, checkout=True) if diff_files else b""
            (path / ".git" / "caller-review.diff").write_bytes(diff)
            manifest["diff_files"] = sorted(diff_files)
        (path / ".git" / MANIFEST).write_text(json.dumps(manifest))
        return {"head_sha": head, "merge_base_sha": merge_base, "instructions": instructions,
                "files": len(tracked)}
    except BaseException:
        shutil.rmtree(path, ignore_errors=True)
        raise


def inspect(root: Path, requests: list[dict]) -> dict:
    """Read pinned source and the optional precomputed diff without execution."""
    root = root.resolve()
    manifest = json.loads((root / ".git" / MANIFEST).read_text())
    if not isinstance(requests, list) or not 1 <= len(requests) <= MAX_REQUESTS:
        raise ValueError("inspection requires 1-8 requests")
    files = set(manifest["files"])
    unavailable = manifest.get("unavailable", {})
    results = []
    # Share the response budget across requests, including JSON escaping and
    # envelope metadata. A full batch returns shorter pages, never a lost batch.
    page_bytes = (MAX_RESPONSE_BYTES - len(json.dumps(requests, indent=2).encode()) - 2048) // len(requests)
    if page_bytes < 1:
        raise ValueError("inspection request metadata exceeds its byte limit")
    for request in requests:
        if not isinstance(request, dict):
            raise ValueError("invalid repository inspection request")
        fields = set(request)
        required = {"operation", "path", "query", "start_line"}
        if fields != required and not (fields == required - {"query"} and request.get("operation") in ("read", "list")):
            raise ValueError("invalid repository inspection request")
        operation, value, start = (request[key] for key in ("operation", "path", "start_line"))
        query = request.get("query", "")
        if (operation not in ("read", "search", "list", "diff") or not isinstance(value, str)
                or not isinstance(query, str) or len(query) > 512 or type(start) is not int or start < 1):
            raise ValueError("invalid repository inspection operation")
        raw = PurePosixPath(value)
        if raw.is_absolute() or ".." in raw.parts or any(part.lower() == ".git" for part in raw.parts):
            raise ValueError("inspection path must stay inside the repository")
        relative = str(raw)
        selected = sorted(path for path in files if relative in ("", ".") or path == relative or path.startswith(relative + "/"))
        result = {"request": request}
        if operation == "diff":
            if relative != "." or "diff_files" not in manifest:
                raise ValueError("inspection diff requires the pinned diff manifest")
            if query:
                match = re.fullmatch(r"byte-offset:(0|[1-9][0-9]{0,8})", query)
                if not match or start != 1:
                    raise ValueError("invalid inspection diff byte offset")
                offset = int(match[1])
                chunk_size = max(1, ((page_bytes - 512) // 4) * 3)
                with (root / ".git" / "caller-review.diff").open("rb") as handle:
                    handle.seek(0, 2)
                    size = handle.tell()
                    if size > MAX_CHECKOUT_BYTES or offset > size:
                        raise ValueError("inspection diff byte offset exceeds the pinned diff")
                    handle.seek(offset)
                    chunk = handle.read(chunk_size)
                result.update(data_base64=base64.b64encode(chunk).decode("ascii"),
                              total_bytes=size,
                              next_offset=offset + len(chunk) if offset + len(chunk) < size else None)
                results.append(result)
                continue
            with (root / ".git" / "caller-review.diff").open(encoding="utf-8") as handle:
                items = ({"line": number, "text": line.rstrip("\n")} for number, line in enumerate(handle, 1)
                         if number >= start)
                lines, truncated = _page(items, 10000, page_bytes)
            result.update(lines=lines, truncated=truncated, next_line=start + len(lines) if truncated else None)
        elif operation == "list":
            paths, truncated = _page(iter(selected[start - 1:]), 200, page_bytes)
            result.update(paths=paths, truncated=truncated,
                          next_line=start + len(paths) if truncated else None)
        elif operation == "read":
            if relative not in files:
                result["error"] = "tracked regular file not found"
            elif relative in unavailable:
                result.update(error=unavailable[relative], lines=[], truncated=False, next_line=None)
            else:
                try:
                    lines, truncated = _page(_lines(root, relative, start), 200, page_bytes)
                except UnicodeDecodeError:
                    result.update(error="File is not UTF-8 text; text inspection is unavailable.",
                                  lines=[], truncated=False, next_line=None)
                else:
                    result.update(lines=lines, truncated=truncated,
                                  next_line=start + len(lines) if truncated else None)
        else:
            if not query:
                raise ValueError("search requires a nonempty literal query")
            searchable = [name for name in selected if name not in unavailable]
            matches, truncated = _page(_matches(root, searchable, query, start), 100, page_bytes)
            result.update(matches=matches, truncated=truncated, next_line=start + len(matches) if truncated else None,
                          scope="Tracked UTF-8 files up to 4 MiB; literal search.")
        if result.get("next_line") == start:
            result["error"] = "Entry exceeds this batch's page budget; request it separately."
        results.append(result)
    response = {"action": "review_context", "head_sha": manifest["head_sha"], "results": results}
    if len(json.dumps(response, indent=2).encode()) + 1 > MAX_RESPONSE_BYTES:
        raise ValueError("inspection response exceeds 64 KiB; request fewer files or lines")
    return response


def _target(root: Path, relative: str, checked: set[Path] | None = None) -> Path:
    raw = PurePosixPath(relative)
    if raw.is_absolute() or ".." in raw.parts or any(part.lower() == ".git" for part in raw.parts):
        raise ValueError("inspection path must stay inside the repository")
    target = root / relative
    current = root
    checked = set() if checked is None else checked
    for part in raw.parts:
        current /= part
        if current not in checked:
            if current.is_symlink():
                raise ValueError("inspection cannot follow symlinks")
            checked.add(current)
    # The validated relative path and symlink walk already establish containment;
    # resolving every absolute ancestor again dominates broad searches.
    if not target.is_file():
        raise ValueError("inspection path must be a repository file")
    return target


def _page(items, count: int, byte_limit: int) -> tuple[list, bool]:
    page, size = [], 2
    for item in items:
        # Account for the CLI's pretty JSON and nested indentation too.
        cost = len(json.dumps(item, indent=2).encode()) + 64
        if len(page) == count or size + cost > byte_limit:
            return page, True
        page.append(item)
        size += cost
    return page, False


def _lines(root: Path, relative: str, start: int):
    with _target(root, relative).open(encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            if number >= start:
                yield {"line": number, "text": line.rstrip("\n")}


def _matches(root: Path, selected: list[str], query: str, start: int):
    seen, scanned = 0, 0
    checked: set[Path] = set()
    for name in selected:
        target = _target(root, name, checked)
        size = target.stat().st_size
        if scanned + size > MAX_CHECKOUT_BYTES:
            raise ValueError("search exceeds its byte limit")
        scanned += size
        if size > 4 * 1024 * 1024:
            continue
        try:
            with target.open(encoding="utf-8") as handle:
                for line_number, line in enumerate(handle, 1):
                    if query in line:
                        seen += 1
                        if seen >= start:
                            yield {"path": name, "line": line_number, "text": line.rstrip()[:1000]}
        except UnicodeDecodeError:
            continue
