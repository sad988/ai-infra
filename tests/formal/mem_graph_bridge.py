#!/usr/bin/env python3
"""Cầu cho test formal FP-3: gọi graph_level thật của mem/mem.py trên một lô tổ hợp.

stdin: JSON [[comparable, listed, inside, bad, drift], ...] (mỗi phần tử là bool)
stdout: JSON ["Match" | "Drift" | "Error" | "Unknown" | "Estimate", ...] cùng thứ tự.
"""
import importlib.util
import json
import os
import sys

MEM = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "mem", "mem.py")
spec = importlib.util.spec_from_file_location("mem", os.path.abspath(MEM))
mem = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mem)

cases = json.load(sys.stdin)
json.dump([mem.graph_level(*[bool(x) for x in c]) for c in cases], sys.stdout)
