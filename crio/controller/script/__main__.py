"""Command line for the checker. Run from the crio/ directory:

    python -m controller.script check <dir> --config <stand.json>
    python -m controller.script check scripts/draco --config ../config/stand.json
    python -m controller.script check scripts/moe --config ../config/moe.json --json

Checks every `*.py` in <dir> against the stand config (a GC stand config, or a
bundle with a `stand` section) and prints one diagnostic per line as
`file:line:col: error: message`. The exit code is 1 if there is any error, 0
otherwise (warnings do not fail it), 2 for a usage problem. It is the same
checker the controller runs when a bundle is uploaded, so a script that passes
here is not refused there for the script's own faults.
"""
import argparse
import glob
import json
import os
import sys

from .check import check


def load_files(directory):
    files = {}
    for path in sorted(glob.glob(os.path.join(directory, "*.py"))):
        with open(path, "r", encoding="utf-8") as f:
            files[os.path.basename(path)] = f.read()
    return files


def main(argv=None):
    p = argparse.ArgumentParser(prog="python -m controller.script", description="StandScript checker")
    sub = p.add_subparsers(dest="cmd")
    c = sub.add_parser("check", help="check the scripts in a directory against a stand config")
    c.add_argument("dir")
    c.add_argument("--config", required=True, help="the stand config (GC stand.json or a bundle)")
    c.add_argument("--json", action="store_true", help="print the diagnostics and a summary as JSON")
    args = p.parse_args(sys.argv[1:] if argv is None else argv)
    if args.cmd != "check":
        p.print_usage(sys.stderr)
        return 2
    if not os.path.isdir(args.dir):
        print("not a directory: %s" % args.dir, file=sys.stderr)
        return 2
    try:
        with open(args.config, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except (OSError, ValueError) as exc:
        print("cannot read %s: %s" % (args.config, exc), file=sys.stderr)
        return 2
    if isinstance(cfg, dict) and isinstance(cfg.get("stand"), dict) and "valves" not in cfg:
        cfg = cfg["stand"]
    files = load_files(args.dir)
    result = check(files, cfg)
    if args.json:
        out = {"ok": result.ok, "files": sorted(files),
               "diagnostics": [d.to_dict() for d in result.diagnostics],
               "summary": result.summary() if result.ok else None}
        print(json.dumps(out, indent=2))
    else:
        for d in result.diagnostics:
            print(d)
        n_err, n_warn = len(result.errors), len(result.warnings)
        print("%d file(s), %d error(s), %d warning(s)" % (len(files), n_err, n_warn))
    return 0 if result.ok else 1


if __name__ == "__main__":
    sys.exit(main())
