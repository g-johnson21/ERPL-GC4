"""BundleStore: the activated configuration, kept on the controller's disk.

The cRIO has to come up without GC: after a power cycle at the pad it boots
safe and disarmed into the last configuration it was given (ARCHITECTURE 5.3).
Two files are kept in the state directory:

    bundle.active.json     the bundle that is running
    bundle.previous.json   the one before it

Each holds {"hash": ..., "text": ...}, where `text` is the bundle exactly as
GC sent it and `hash` its SHA-256. A file whose hash does not match its text
is treated as corrupt and skipped, so a write cut short by a power loss falls
back to the previous bundle instead of loading half a configuration.

Writes go to a temporary file first and are renamed into place, which is
atomic on the filesystems the cRIO uses.
"""
import hashlib
import json
import os

ACTIVE = "bundle.active.json"
PREVIOUS = "bundle.previous.json"
PARAMS = "params.json"


class BundleStore(object):
    def __init__(self, directory):
        self.directory = directory

    def _path(self, name):
        return os.path.join(self.directory, name)

    def _read(self, name):
        """(text, hash) of a stored bundle, or None if missing or corrupt."""
        try:
            with open(self._path(name), "r", encoding="utf-8") as f:
                doc = json.load(f)
            text, digest = doc["text"], doc["hash"]
        except (OSError, ValueError, KeyError, TypeError):
            return None
        if not isinstance(text, str) or hashlib.sha256(text.encode("utf-8")).hexdigest() != digest:
            return None
        return text, digest

    def candidates(self):
        """[(label, text, hash)] to try at boot, the active bundle first."""
        out = []
        for label, name in (("active", ACTIVE), ("previous", PREVIOUS)):
            got = self._read(name)
            if got is not None:
                out.append((label, got[0], got[1]))
        return out

    def load_params(self):
        """Script parameter values kept across a restart: {name: number}."""
        try:
            with open(self._path(PARAMS), "r", encoding="utf-8") as f:
                doc = json.load(f)
            return doc if isinstance(doc, dict) else {}
        except (OSError, ValueError):
            return {}

    def save_params(self, params):
        """Returns None, or what went wrong."""
        try:
            os.makedirs(self.directory, exist_ok=True)
            tmp = self._path(PARAMS + ".tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(params, f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self._path(PARAMS))
            return None
        except OSError as exc:
            return str(exc)

    def save(self, text, digest):
        """Make this the active bundle. Returns None, or what went wrong."""
        try:
            os.makedirs(self.directory, exist_ok=True)
            current = self._read(ACTIVE)
            if current is not None and current[1] == digest:
                return None
            tmp = self._path(ACTIVE + ".tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"hash": digest, "text": text}, f)
                f.flush()
                os.fsync(f.fileno())
            # Only a bundle that reads back whole is worth keeping as the fallback.
            if current is not None:
                os.replace(self._path(ACTIVE), self._path(PREVIOUS))
            os.replace(tmp, self._path(ACTIVE))
            return None
        except OSError as exc:
            return str(exc)
