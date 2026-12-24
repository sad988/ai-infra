#!/usr/bin/python3 -I
"""Cầu nối cho tests/formal: đọc JSON batch trên stdin, gọi hàm THẬT trong mem/mem.py,
in JSON kết quả theo thứ tự. Không gọi LLM, không đụng kho hay transcript."""
import importlib.util
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("mem", os.path.join(HERE, "..", "..", "mem", "mem.py"))
mem = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mem)


def run(op, case):
    if op == "compaction_gaps":
        return [list(r) for r in mem.compaction_gaps(case["seq"])]
    if op == "note_rate":
        return list(mem.note_rate([tuple(x) for x in case["sessions"]]))
    if op == "median":
        return mem.median(case["xs"])
    if op == "g3_verdict":
        return mem.g3_verdict(case["since"], case["until"], case["e"], case["num"], case["den"])
    raise ValueError(f"không có phép {op}")


req = json.load(sys.stdin)
json.dump([run(req["op"], c) for c in req["cases"]], sys.stdout, ensure_ascii=False)
