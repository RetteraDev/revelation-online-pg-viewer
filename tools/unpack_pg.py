import argparse, subprocess, sys, os
from pathlib import Path

def run(cmd, cwd=None):
    print("+", " ".join(cmd), flush=True)
    p = subprocess.run(cmd, cwd=cwd)
    if p.returncode != 0:
        sys.exit(p.returncode)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pg", required=True, help="Путь к .pg архиву")
    ap.add_argument("--out", required=True, help="Папка для результата")
    ap.add_argument("--jobs", type=int, default=6)
    ap.add_argument("--timeout", type=int, default=300)
    ap.add_argument("--skip-decompile", action="store_true")
    args = ap.parse_args()

    repo = Path(__file__).resolve().parent.parent
    core = repo / "core"
    cargo = Path(os.environ.get("CARGO", r"C:\Users\Rettera\.cargo\bin\cargo.exe"))
    py_decompile = core / "target" / "release" / "examples" / "py_decompile.exe"
    pg = Path(args.pg)
    out = Path(args.out)
    raw = out / "raw"
    dec = out / "py"
    log = out / "decompile.log"

    raw.mkdir(parents=True, exist_ok=True)
    dec.mkdir(parents=True, exist_ok=True)

    # 1) распаковка
    run([str(cargo), "run", "--release", "--example", "pg_extract", "--", str(pg), str(raw)], cwd=str(core))

    if args.skip_decompile:
        print("DONE extract only ->", raw)
        return

    # 2) декомпиляция
    if not py_decompile.exists():
        run([str(cargo), "build", "--release", "-p", "revonline_core", "--example", "py_decompile"], cwd=str(core))
    run([sys.executable, str(repo / "tools" / "decompile_entities_rs.py"),
         "--input", str(raw),
         "--output", str(dec),
         "--exe", str(py_decompile),
         "--jobs", str(args.jobs),
         "--timeout", str(args.timeout),
         "--log", str(log)], cwd=str(repo))

    print("DONE")
    print("raw:", raw)
    print("py:", dec)
    print("log:", log)

if __name__ == "__main__":
    main()
