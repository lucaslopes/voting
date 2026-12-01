"""Publish a validated result once, without replacing a previously visible file."""

import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile


def publish_json_once(path: Path, record: dict) -> bool:
    """Return False when the immutable destination already exists."""
    temporary = None
    try:
        # Use SyftBox's ignored temporary naming convention. The final link is
        # atomic and refuses to replace a competing result or a symlink.
        with NamedTemporaryFile(mode="w", encoding="utf-8", prefix=f"{path.name}.syft.tmp.",
                                dir=path.parent, delete=False) as stream:
            temporary = stream.name
            json.dump(record, stream, sort_keys=True, allow_nan=False)
            stream.flush()
            os.fchmod(stream.fileno(), 0o644)
            os.fsync(stream.fileno())
        try:
            os.link(temporary, path)
        except FileExistsError:
            return False
        return True
    finally:
        if temporary is not None:
            os.unlink(temporary)
