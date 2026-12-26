#!/usr/bin/env python
"""生成上游 FastAPI multipart 表单校验矩阵 golden。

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

import sys, os, json
from fastapi import FastAPI, File, Form, UploadFile
from fastapi.testclient import TestClient
from src.error_handling import register_exception_handlers

app = FastAPI()
register_exception_handlers(app)

@app.post('/api/v1/attachments/upload')
async def a1(ledger_id: str = Form(...), file: UploadFile = File(...)): return {'ok': 1}
@app.post('/api/v1/attachments/category-icons/upload')
async def a2(file: UploadFile = File(...)): return {'ok': 1}
@app.post('/api/v1/profile/avatar')
async def a3(file: UploadFile = File(...)): return {'ok': 1}
@app.post('/api/v1/import/upload')
async def a4(file: UploadFile = File(...), target_ledger_id: str | None = Form(default=None), tz_offset_minutes: int | None = Form(default=None)): return {'ok': 1}
@app.post('/api/v1/admin/backups/upload-db')
async def a5(ledger_id: str = Form(...), file: UploadFile = File(...), note: str | None = Form(default=None), metadata: str | None = Form(default=None)): return {'ok': 1}
@app.post('/api/v1/ai/parse-tx-image')
async def a6(image: UploadFile = File(...), ledger_id: str | None = Form(default=None), locale: str = Form(default='zh')): return {'ok': 1}

client = TestClient(app)

def file_entry(name, filename='x.png', content='abc', ct='image/png'):
    return {'name': name, 'filename': filename, 'content': content, 'contentType': ct}

def text_file_entry(name, content='abc'):
    return {'name': name, 'text': content}

specs = [
    # attachments/upload
    {'path': '/api/v1/attachments/upload', 'data': [], 'files': []},
    {'path': '/api/v1/attachments/upload', 'data': [['ledger_id', 'L1']], 'files': []},
    {'path': '/api/v1/attachments/upload', 'data': [], 'files': [file_entry('file')]},
    {'path': '/api/v1/attachments/upload', 'data': [], 'files': [file_entry('ledger_id'), file_entry('file')]},
    {'path': '/api/v1/attachments/upload', 'data': [['ledger_id', 'L1']], 'files': [text_file_entry('file', 'abc')]},
    {'path': '/api/v1/attachments/upload', 'data': [], 'files': [text_file_entry('ledger_id', 'abc'), file_entry('file')]},
    # category icons
    {'path': '/api/v1/attachments/category-icons/upload', 'data': [], 'files': []},
    {'path': '/api/v1/attachments/category-icons/upload', 'data': [], 'files': [text_file_entry('file', 'abc')]},
    # profile avatar
    {'path': '/api/v1/profile/avatar', 'data': [], 'files': []},
    {'path': '/api/v1/profile/avatar', 'data': [], 'files': [text_file_entry('file', 'abc')]},
    # import upload
    {'path': '/api/v1/import/upload', 'data': [], 'files': []},
    {'path': '/api/v1/import/upload', 'data': [], 'files': [text_file_entry('file', 'abc')]},
    {'path': '/api/v1/import/upload', 'data': [['tz_offset_minutes', 'abc']], 'files': [file_entry('file')]},
    {'path': '/api/v1/import/upload', 'data': [['tz_offset_minutes', '1.5']], 'files': [file_entry('file')]},
    {'path': '/api/v1/import/upload', 'data': [], 'files': [file_entry('file'), file_entry('tz_offset_minutes')]},
    {'path': '/api/v1/import/upload', 'data': [], 'files': [file_entry('file'), file_entry('target_ledger_id')]},
    {'path': '/api/v1/import/upload', 'data': [['tz_offset_minutes', 'abc']], 'files': [text_file_entry('file', 'abc'), file_entry('target_ledger_id')]},
    # admin upload-db
    {'path': '/api/v1/admin/backups/upload-db', 'data': [], 'files': []},
    {'path': '/api/v1/admin/backups/upload-db', 'data': [['ledger_id', 'L1']], 'files': []},
    {'path': '/api/v1/admin/backups/upload-db', 'data': [], 'files': [file_entry('file')]},
    {'path': '/api/v1/admin/backups/upload-db', 'data': [], 'files': [file_entry('ledger_id'), file_entry('file')]},
    {'path': '/api/v1/admin/backups/upload-db', 'data': [['ledger_id', 'L1']], 'files': [file_entry('note'), file_entry('file')]},
    {'path': '/api/v1/admin/backups/upload-db', 'data': [['ledger_id', 'L1']], 'files': [file_entry('metadata'), file_entry('file')]},
    {'path': '/api/v1/admin/backups/upload-db', 'data': [['ledger_id', 'L1']], 'files': [text_file_entry('file', 'abc')]},
    {'path': '/api/v1/admin/backups/upload-db', 'data': [['note', 'x']], 'files': [file_entry('ledger_id'), file_entry('metadata'), file_entry('file')]},
    # ai parse-tx-image
    {'path': '/api/v1/ai/parse-tx-image', 'data': [], 'files': []},
    {'path': '/api/v1/ai/parse-tx-image', 'data': [], 'files': [file_entry('image'), text_file_entry('locale', 'en')]},
    {'path': '/api/v1/ai/parse-tx-image', 'data': [], 'files': [file_entry('image'), file_entry('ledger_id')]},
    {'path': '/api/v1/ai/parse-tx-image', 'data': [], 'files': [text_file_entry('image', 'abc')]},
    {'path': '/api/v1/ai/parse-tx-image', 'data': [], 'files': [file_entry('image'), file_entry('locale'), file_entry('ledger_id')]},
    {'path': '/api/v1/ai/parse-tx-image', 'data': [['ledger_id', 'L1']], 'files': [text_file_entry('image', 'abc'), file_entry('locale')]},
]

out = []
for spec in specs:
    data = {k: v for k, v in spec['data']}
    files = {}
    # preserve duplicate field names? specs don't have duplicates with data; files unique
    for f in spec['files']:
        name = f['name']
        if 'text' in f:
            files[name] = (None, f['text'])
        else:
            files[name] = (f['filename'], f['content'].encode('utf-8'), f['contentType'])
    r = client.post(spec['path'], data=data, files=files)
    body = r.json()
    if r.status_code != 422:
        continue
    validation = body.get('validation')
    # normalize input repr from UploadFile header content-disposition if filename quotes etc; leave as is
    out.append({
        'method': 'POST',
        'path': spec['path'],
        'data': spec['data'],
        'files': spec['files'],
        'expected': validation,
    })

print('multipart cases', len(out))
with open(os.path.join(OUT_DIR, 'upstream-multipart-golden.json'), 'w', encoding='utf-8') as f:
    json.dump(out, f, ensure_ascii=False, indent=2)
