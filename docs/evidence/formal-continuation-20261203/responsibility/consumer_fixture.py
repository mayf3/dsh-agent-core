"""Synthetic recipient. Every invocation uses a fresh process and connection."""
import json
import os
from pathlib import Path
import signal
import sqlite3
import sys

mode, directory = sys.argv[1:]
root = Path(directory)
envelope = json.loads((root/"envelope.json").read_bytes())
identity = ["workflowInstanceId","nodeVisitId","dispatchIntentId","ownerPrincipalId","attemptId","requestId","generation"]
key = json.dumps([envelope[k] for k in identity], separators=(",",":"))
if mode == "conflict":
    envelope["payloadSha256"] = "0"*64
value = json.dumps(envelope, sort_keys=True, separators=(",",":"))
db = root/"inbox.db"

if mode == "read":
    conn = sqlite3.connect(db.as_uri()+"?mode=ro", uri=True)
    print(json.dumps([json.loads(row[0]) for row in conn.execute("SELECT envelope FROM inbox")]))
else:
    if mode not in ("before-commit", "after-commit", "duplicate", "conflict", "ack-control"):
        raise ValueError(mode)
    conn = sqlite3.connect(db)
    conn.execute("PRAGMA synchronous=FULL")
    conn.execute("CREATE TABLE IF NOT EXISTS inbox(key TEXT PRIMARY KEY, envelope TEXT NOT NULL)")
    conn.commit()
    conn.execute("BEGIN IMMEDIATE")
    conn.execute("INSERT INTO inbox(key,envelope) VALUES (?,?) ON CONFLICT(key) DO NOTHING", (key,value))
    recorded, = conn.execute("SELECT envelope FROM inbox WHERE key=?", (key,)).fetchone()
    if recorded != value:
        conn.rollback()
        conn.close()
        sys.exit("same identity has conflicting recipient or payload")
    if mode == "before-commit":
        os.kill(os.getpid(),signal.SIGKILL)
    conn.commit()
    if mode == "ack-control":
        print(json.dumps({"custody":envelope}))
    if mode == "after-commit":
        os.kill(os.getpid(),signal.SIGKILL)
conn.close()
