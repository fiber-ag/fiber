"""The registry on disk: written whole to a temporary file, then renamed, so a reader never sees half of it."""

import json
from pathlib import Path


class RegistryStore:
    def __init__(self, directory: Path) -> None:
        self.directory = Path(directory)

    def save(self, snapshot: dict) -> None:
        self.directory.mkdir(parents=True, exist_ok=True)
        tmp = self.directory / "registry.json.tmp"
        tmp.write_text(json.dumps(snapshot))
        tmp.replace(self.directory / "registry.json")

    def load(self) -> dict | None:
        """None when there is no file or it cannot be read as a registry."""
        try:
            data = json.loads((self.directory / "registry.json").read_text())
            if not isinstance(data, dict) or not isinstance(data["created"], int) or not isinstance(data["entries"], list):
                return None
            return data
        except (OSError, ValueError, KeyError):
            return None
