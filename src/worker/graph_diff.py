"""Read native MLX revision bundles without importing or running a workload."""

import hashlib
import json
import os
import re
import stat
import sys
from collections import deque
from heapq import nsmallest
from pathlib import Path
from typing import NamedTuple


VERSION = 2
MAX_REQUEST = 64 * 1024
MAX_SIDECAR = 32 * 1024
MAX_DOT = 2 * 1024 * 1024
MATCH_FIELDS = ("workload", "inputs_sha256", "mlx_version", "device", "capture_point", "selected_outputs", "anchors")
SIDECAR_FIELDS = {"schema_version", "revision", "dot_sha256", *MATCH_FIELDS}
NAME = r"[A-Za-z_][A-Za-z0-9_]{0,63}"
FIELD = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}")
SHA256 = re.compile(r"[0-9a-f]{64}")
ARRAY = re.compile(rf'\{{\s*(?:rank=(source|sink);\s*)?"({NAME})";\s*\}}')
OP = re.compile(r'\{\s*(\d{1,24})\s+\[label\s*=\s*"([A-Za-z_][A-Za-z0-9_]{0,95}|Scatter Sum)",\s*shape=rectangle\];\s*\}')
EDGE = re.compile(rf'("{NAME}"|\d{{1,24}})\s*->\s*("{NAME}"|\d{{1,24}})')


class Snapshot(NamedTuple):
    meta: dict
    nodes: dict     # stable path -> array or operation label
    edges: dict     # (consumer path, slot) -> dependency path
    leaves: int


def _unique_keys(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError("duplicate JSON key")
        obj[key] = value
    return obj


def _json(raw, label):
    try:
        return json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_keys)
    except (UnicodeDecodeError, json.JSONDecodeError, RecursionError) as error:
        raise ValueError(f"invalid UTF-8 JSON in {label}") from error


def _name(value):
    return isinstance(value, str) and re.fullmatch(NAME, value)


def _validate_meta(meta):
    if not isinstance(meta, dict) or meta.keys() != SIDECAR_FIELDS:
        raise ValueError("capture.json must have exactly the v1 fields")
    if type(meta["schema_version"]) is not int or meta["schema_version"] != 1:
        raise ValueError("unsupported schema_version; expected integer 1")
    if meta["mlx_version"] not in ("0.32.4", "0.32.5"):
        raise ValueError("unsupported mlx_version; expected 0.32.4 or 0.32.5")
    for field in ("revision", "workload", "device", "capture_point"):
        if not isinstance(meta[field], str) or not FIELD.fullmatch(meta[field]):
            raise ValueError(f"invalid {field}")
    for field in ("inputs_sha256", "dot_sha256"):
        if not isinstance(meta[field], str) or not SHA256.fullmatch(meta[field]):
            raise ValueError(f"invalid {field}; expected lowercase SHA-256")

    anchors = meta["anchors"]
    if (not isinstance(anchors, list) or not 1 <= len(anchors) <= 256
            or not all(map(_name, anchors))
            or len(set(anchors)) != len(anchors)):
        raise ValueError("anchors must be 1–256 distinct array names")
    outputs = meta["selected_outputs"]
    if not isinstance(outputs, dict) or not outputs or not outputs.keys() <= set(anchors):
        raise ValueError("selected_outputs must name one or more anchors")
    for output in outputs.values():
        if not isinstance(output, dict) or output.keys() != {"shape", "dtype"} or not _name(output["dtype"]):
            raise ValueError("selected_outputs require exactly shape and dtype")
        shape = output["shape"]
        if (not isinstance(shape, list) or len(shape) > 32
                or any(type(dim) is not int or not 0 <= dim < 2**63 for dim in shape)):
            raise ValueError("invalid selected_outputs shape")


def _parse_dot(raw, mlx_version):
    try:
        lines = raw.decode("utf-8").splitlines()
    except UnicodeDecodeError as error:
        raise ValueError("graph.dot is not UTF-8") from error
    if len(lines) < 2 or lines.pop() != "}" or lines[0] != "digraph {":
        raise ValueError("expected a complete native MLX export in graph.dot")

    nodes, edges, sources = {}, [], set()
    statements = iter(lines)
    next(statements)
    for raw_line in statements:
        line = raw_line.strip()
        if match := ARRAY.fullmatch(line):
            rank, name = match.groups()
            if rank == "source":
                sources.add(name)
            label = "array"
        elif match := OP.fullmatch(line):
            name, label = match.groups()
            if label == "Scatter Sum" and mlx_version != "0.32.5":
                raise ValueError("unsupported operation label for this mlx_version")
        elif match := EDGE.fullmatch(line):
            if len(edges) >= 50_000:
                raise ValueError("graph.dot exceeds the 50,000 edge limit")
            start, end = match.groups()
            if start.startswith('"') == end.startswith('"'):
                raise ValueError("graph.dot edges must alternate arrays and operations")
            edges.append((start.strip('"'), end.strip('"')))
            continue
        else:
            raise ValueError("unsupported statement in graph.dot")
        if name in nodes:
            raise ValueError("duplicate node declaration in graph.dot")
        if len(nodes) >= 10_000:
            raise ValueError("graph.dot exceeds the 10,000 node limit")
        nodes[name] = label
    del lines

    # Read in export order, including repeated inputs and outputs outside the selected slice.
    deps = {name: [] for name in nodes}
    uses = dict.fromkeys(nodes, 0)
    for start, end in edges:
        if start not in nodes or end not in nodes:
            raise ValueError("undeclared node in graph.dot edge")
        if start.isdigit():
            if deps[end] or end in sources:
                raise ValueError("invalid array producer in graph.dot")
            slot = f"producer:{uses[start]}"
        else:
            slot = f"input:{len(deps[end])}"
        deps[end].append((slot, start))
        uses[start] += 1

    if any(not name.isdigit() and not inputs and name not in sources for name, inputs in deps.items()):
        raise ValueError("non-source array without a producer in graph.dot")

    # Peel sinks from the entire export, not just the selected outputs. No recursive DFS.
    sinks = [name for name, count in uses.items() if not count]
    if any(name.isdigit() for name in sinks):
        raise ValueError("operation without an output in graph.dot")
    for name in sinks:
        for _, dependency in deps[name]:
            uses[dependency] -= 1
            if not uses[dependency]:
                sinks.append(dependency)
    if len(sinks) != len(nodes):
        raise ValueError("cycle in graph.dot")
    return nodes, deps


def validate_capture(meta: dict, dot: bytes) -> Snapshot:
    """Validate an in-memory v1 export before publishing either artifact."""
    _validate_meta(meta)
    if len(json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > MAX_SIDECAR:
        raise ValueError("capture.json exceeds 32 KiB")
    return _snapshot(meta, dot)


def _snapshot(meta, dot):
    """Validate the entire DOT, then assign names only inside its selected slice."""
    if len(dot) > MAX_DOT:
        raise ValueError("graph.dot exceeds 2 MiB")
    if hashlib.sha256(dot).hexdigest() != meta["dot_sha256"]:
        raise ValueError("dot_sha256 does not match graph.dot")
    nodes, deps = _parse_dot(dot, meta["mlx_version"])
    anchors = set(meta["anchors"])
    if not anchors <= nodes.keys():
        raise ValueError("missing anchor array in graph.dot")

    reachable = set(meta["selected_outputs"])
    pending = list(reachable)
    while pending:
        for _, dependency in deps[pending.pop()]:
            if dependency not in reachable:
                reachable.add(dependency)
                pending.append(dependency)

    # Multi-source BFS gives the shortest name. Queue order breaks ties by anchor,
    # then native operand order; a shared dependency is assigned exactly once.
    queue = deque(sorted(anchors & reachable))
    paths = {name: name for name in queue}
    visible, edges, leaves = {}, {}, 0
    while queue:
        name = queue.popleft()
        path = paths[name]
        visible[path] = nodes[name]
        if not deps[name] and name not in anchors and not name.isdigit():
            leaves += 1
        for slot, dependency in deps[name]:
            if dependency not in paths:
                target = f"{path}/{slot}"
                if len(target) > 1024:
                    raise ValueError("anonymous path exceeds 1,024 characters; use closer anchors")
                paths[dependency] = target
                queue.append(dependency)
            edges[path, slot] = paths[dependency]
    return Snapshot(meta, visible, edges, leaves)


def _read_file(directory, name, limit):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as file:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                raise ValueError(f"{name} must be a regular file")
            if info.st_size > limit:
                raise ValueError(f"{name} exceeds {limit} bytes")
            raw = file.read(info.st_size + 1)
            if len(raw) != info.st_size:
                raise ValueError(f"{name} changed while reading")
            return raw
    except OSError as error:
        raise ValueError(f"cannot read {name}; expected a regular non-symlink file") from error


def _read_bundle(path, identity=None):
    # Pin the directory for both opens. Path strips trailing '/.' and '/' so a
    # final symlink cannot evade O_NOFOLLOW by being treated as a parent.
    try:
        directory = os.open(Path(path), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError as error:
        raise ValueError("expected a readable non-symlink bundle directory") from error
    try:
        if identity is not None:
            info = os.fstat(directory)
            if identity != {"dev": str(info.st_dev), "ino": str(info.st_ino)}:
                raise ValueError("capture directory identity mismatch")
        meta = _json(_read_file(directory, "capture.json", MAX_SIDECAR), "capture.json")
        _validate_meta(meta)
        dot = _read_file(directory, "graph.dot", MAX_DOT)
    finally:
        os.close(directory)
    return _snapshot(meta, dot)


def _differences(left, right):
    added = [key for key in right if key not in left]
    removed, changed = [], []
    for key, value in left.items():
        if key not in right:
            removed.append(key)
        elif value != right[key]:
            changed.append(key)
    return added, removed, changed


def _compare(before, after, limit):
    mismatches = []
    for field in MATCH_FIELDS:
        left, right = before.meta[field], after.meta[field]
        if field == "anchors":
            left, right = set(left), set(right)
        if left != right:
            mismatches.append(field)
    if mismatches:
        raise ValueError("incompatible revision bundles: " + ", ".join(mismatches))

    counts, changes = {}, {}
    for kind, left, right in (("nodes", before.nodes, after.nodes), ("edges", before.edges, after.edges)):
        changed = "nodes_changed" if kind == "nodes" else "edges_rewired"
        categories = (f"{kind}_added", f"{kind}_removed", changed)
        for category, keys in zip(categories, _differences(left, right)):
            counts[category] = len(keys)
            changes[category] = rows = []
            if not limit:
                continue
            for key in nsmallest(limit, keys):
                row = {"path": key} if kind == "nodes" else {"consumer": key[0], "slot": key[1]}
                if category == changed:
                    row.update(before=left[key], after=right[key])
                else:
                    row["node" if kind == "nodes" else "target"] = right[key] if key in right else left[key]
                rows.append(row)
    return {
        "status": "changed" if any(counts.values()) else "unchanged",
        "before": before.meta["revision"], "after": after.meta["revision"],
        "dot_sha256": {"before": before.meta["dot_sha256"], "after": after.meta["dot_sha256"]},
        "selected_outputs": sorted(before.meta["selected_outputs"]),
        "matching": "stable anchors and positional paths; not inferred node identity",
        "anonymous_leaf_counts": {"before": before.leaves, "after": after.leaves},
        "counts": counts, "changes": changes, "truncated": any(n > limit for n in counts.values()),
    }


def topology(snapshot):
    """Replace canonical paths with local references, retaining shared dependencies."""
    meta = snapshot.meta
    anchors = set(meta["anchors"])
    ids = {path: index for index, path in enumerate(snapshot.nodes)}
    nodes = [{"label": path if path in anchors else label, "deps": []}
             for path, label in snapshot.nodes.items()]
    for (consumer, slot), target in snapshot.edges.items():
        nodes[ids[consumer]]["deps"].append((slot, ids[target]))
    return {
        "version": 1, "mlx": meta["mlx_version"], "digest": meta["dot_sha256"],
        "device": meta["device"], "workload": meta["workload"], "point": meta["capture_point"],
        "roots": [ids[name] for name in sorted(meta["selected_outputs"])], "nodes": nodes,
    }


def execute(request):
    if isinstance(request, dict) and request.get("action") == "topology":
        if (request.keys() - {"identity"} != {"version", "action", "directory"}
                or ("identity" in request and not isinstance(request["identity"], dict))
                or type(request["version"]) is not int or request["version"] != VERSION
                or not isinstance(request["directory"], str) or not request["directory"]):
            raise ValueError("invalid topology request")
        return topology(_read_bundle(request["directory"], request.get("identity")))
    if (not isinstance(request, dict) or request.keys() != {"version", "action", "before", "after", "limit"}
            or type(request["version"]) is not int or request["version"] != VERSION or request["action"] != "diff"
            or type(request["limit"]) is not int or not 0 <= request["limit"] <= 100
            or any(not isinstance(request[key], str) or not request[key] for key in ("before", "after"))):
        raise ValueError("invalid revision diff request")
    return _compare(_read_bundle(request["before"]), _read_bundle(request["after"]), request["limit"])


def main():
    try:
        payload = sys.stdin.buffer.read(MAX_REQUEST + 1)
        if len(payload) > MAX_REQUEST:
            raise ValueError("worker request exceeds the input limit")
        result = execute(_json(payload, "worker request"))
        response = {"version": VERSION, "ok": True, "result": result}
    except ValueError as error:
        response = {"version": VERSION, "ok": False, "error": str(error)}
    print(json.dumps(response, separators=(",", ":"), allow_nan=False))
    return 0 if response["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
