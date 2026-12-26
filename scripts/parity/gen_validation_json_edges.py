#!/usr/bin/env python
"""生成上游 FastAPI 畸形 JSON/非 object 根边界 golden。

用法（在已 checkout 的上游仓库目录下运行，PYTHONPATH 指向上游仓库）：
    python <本文件> <fixtures目录>
"""
from __future__ import annotations
import os
import sys

OUT_DIR = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(os.getcwd(), 'tests', 'fixtures')
os.makedirs(OUT_DIR, exist_ok=True)
os.environ.setdefault('REGISTRATION_ENABLED', 'true')
os.environ.setdefault('JWT_SECRET', 'test-secret')
sys.path.insert(0, os.getcwd())

import sys, os, json, traceback, warnings
warnings.filterwarnings('ignore')
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel
from src.error_handling import register_exception_handlers

class M(BaseModel):
    x: int = 1

app = FastAPI()
register_exception_handlers(app)

@app.post('/m')
def f(m: M):
    return {}

client = TestClient(app, raise_server_exceptions=False)

bodies = [
    b'', b' ', b'   \n\t', b'{}', b'[]', b'null',
    b'true', b'false', b'123', b'"hi"', b'1.5', b'{',
    b'}', b'[', b']', b'{bad', b'{"x":}', b'{"x":1,}',
    b'[1,]', b'[1 2]', b'{"x" 1}', b'{"x":1 "y":2}', b'"unterminated', b'"abc\\',
    b'"\\x"', b'"\\u12"', b'"\\u12zz"', b'{"x":"\x01"}', b'tru', b'fals',
    b'nul', b'truex', b'123abc', b'1.', b'1e', b'01',
    b'-', b'-x', b'{"x":01}', b'{"x":1e}', b'[1', b'{"x":1',
    b'{"x":1}\n', b'{"x":1} trailing', b'\xef\xbb\xbf{}', b'{"x":1,"x":2}', b'{"x":+1}', b'{"x":.5}',
    b'{"x":1.}', b'//comment\n{}', b'{"x":"a\nb"}', b'{"x":"a\tb"}', b'{"x":"a"}   ', b'{"x":0x10}',
    b'{"x":"\\/ok"}',
]
out = []
for body in bodies:
    r = client.post('/m', content=body, headers={'Content-Type': 'application/json'})
    if r.status_code == 422:
        payload = r.json()
        val = payload.get('validation')
        if val and all(e.get('loc') == ['body'] or e.get('type') == 'json_invalid' for e in val):
            out.append({'body_hex': body.hex(), 'status': 422, 'expected': val})
            continue
    if r.status_code == 400:
        out.append({'body_hex': body.hex(), 'status': 400, 'expected': r.json()})
        continue

print('json edge cases', len(out))
with open(os.path.join(OUT_DIR, 'upstream-json-edge-golden.json'), 'w', encoding='utf-8') as f:
    json.dump(out, f, ensure_ascii=False, indent=2)
