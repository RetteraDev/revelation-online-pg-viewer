import argparse, os, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

def decompile_one(exe: Path, src: Path, dst: Path, timeout_s: int):
    dst.parent.mkdir(parents=True, exist_ok=True)
    t0 = time.time()
    try:
        p = subprocess.run([str(exe), str(src)], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout_s)
    except subprocess.TimeoutExpired:
        return {"src": str(src), "status": "timeout", "seconds": time.time() - t0}
    dt = time.time() - t0
    if p.returncode != 0:
        msg = (p.stderr or p.stdout).strip().splitlines()
        msg = msg[-1] if msg else f"exit {p.returncode}"
        return {"src": str(src), "status": "error", "seconds": dt, "message": msg}
    out = p.stdout
    # первая строка: "# clean=true/false"
    clean = None
    lines = out.splitlines()
    if lines and lines[0].startswith("# clean="):
        clean = lines[0].split("=", 1)[1].strip()
        source = "\n".join(lines[1:])
        if out.endswith("\n"):
            source += "\n"
    else:
        source = out
    dst.write_text(source, encoding="utf-8")
    return {"src": str(src), "status": "ok", "seconds": dt, "clean": clean, "bytes": len(out.encode("utf-8", errors="replace"))}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--exe", required=True)
    ap.add_argument("--jobs", type=int, default=6)
    ap.add_argument("--timeout", type=int, default=300)
    ap.add_argument("--log", required=True)
    args = ap.parse_args()

    inp = Path(args.input)
    out = Path(args.output)
    exe = Path(args.exe)
    log = Path(args.log)
    log.parent.mkdir(parents=True, exist_ok=True)

    exts = {".o", ".pyo", ".pyc"}
    files = []
    for root, _, names in os.walk(inp):
        for name in names:
            if Path(name).suffix.lower() in exts:
                src = Path(root) / name
                rel = src.relative_to(inp)
                dst = out / rel.with_suffix(".py")
                files.append((src, dst))
    files.sort()

    started = time.time()
    results = []
    done = 0
    ok = err = timeout = 0
    total = len(files)
    print(f"files={total} jobs={args.jobs} timeout={args.timeout}s", flush=True)

    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        futs = {pool.submit(decompile_one, exe, src, dst, args.timeout): (src, dst) for src, dst in files}
        for fut in as_completed(futs):
            r = fut.result()
            results.append(r)
            done += 1
            if r["status"] == "ok":
                ok += 1
            elif r["status"] == "timeout":
                timeout += 1
                print(f"TIMEOUT {r['seconds']:.1f}s {os.path.relpath(r['src'], inp)}", flush=True)
            else:
                err += 1
                print(f"ERR {os.path.relpath(r['src'], inp)} :: {r.get('message','')}", flush=True)
            if done % 200 == 0 or done == total:
                elapsed = time.time() - started
                rate = done / elapsed if elapsed > 0 else 0
                print(f"progress {done}/{total} ok={ok} err={err} timeout={timeout} elapsed={elapsed:.1f}s rate={rate:.2f}/s", flush=True)

    elapsed = time.time() - started
    # log
    with log.open("w", encoding="utf-8") as f:
        f.write(f"files={total} ok={ok} err={err} timeout={timeout} elapsed_sec={elapsed:.3f}\n")
        for r in sorted(results, key=lambda x: x["src"]):
            rel = os.path.relpath(r["src"], inp)
            if r["status"] == "ok":
                f.write(f"OK\t{r['seconds']:.3f}\tclean={r.get('clean')}\t{rel}\n")
            elif r["status"] == "timeout":
                f.write(f"TIMEOUT\t{r['seconds']:.3f}\t{rel}\n")
            else:
                msg = (r.get("message") or "").replace("\n", " ")
                f.write(f"ERR\t{r['seconds']:.3f}\t{rel}\t{msg}\n")

    print(f"DONE files={total} ok={ok} err={err} timeout={timeout} elapsed={elapsed:.1f}s")
    # print slowest
    okr = [r for r in results if r["status"] == "ok"]
    okr.sort(key=lambda x: x["seconds"], reverse=True)
    print("slowest:")
    for r in okr[:15]:
        print(f"  {r['seconds']:.2f}s  {os.path.relpath(r['src'], inp)}")

if __name__ == "__main__":
    main()
