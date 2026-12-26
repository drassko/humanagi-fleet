# Excerpt: the _write_graph_file function of web_app/app.py (lines 805-832) at commit 75c45ca, unchanged.

def _write_graph_file(path, data):
    """Save a posted pose graph without dropping the keys the editor never sent.

    The editor round-trips the whole document, so sibling keys normally survive on
    their own. This is the backstop for what does not: a stale browser tab, a
    direct API caller, or a future JS refactor. Anything the file already has and
    the body lacks is carried over - `graph_id` and `next_node_id` must outlive
    every save, and neither side can detect it afterwards if they don't.

    `path` is dropped on the way in: graph.js does `graphData.path = data.path`
    after a save, so the second save of a page session would otherwise persist the
    server's echoed path into the file. It is display-only metadata.
    """
    merged = dict(data)
    merged.pop('path', None)

    try:
        with open(path) as f:
            existing = json.load(f)
    except (OSError, ValueError):
        existing = None

    if isinstance(existing, dict):
        for key, value in existing.items():
            if key not in merged and key != 'path':
                merged[key] = value

    _write_json_atomic(path, merged, indent=4)
