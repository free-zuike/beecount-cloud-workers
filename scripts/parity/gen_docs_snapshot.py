#!/usr/bin/env python
"""导出上游 FastAPI 自带的文档端点内容：/openapi.json、/docs、/redoc、/docs/oauth2-redirect。

Worker 没有运行时 OpenAPI 生成器，只能原样快照上游内容并在对应路径返回。快照随仓库
提交（src/openapi/upstream-docs-snapshot.json），scripts/parity/check.mjs 会用上游重新
生成并比对，上游改动路由/模型或升级 FastAPI 后漂移即失败。

响应体按上游原样保存（含缩进与 \\uXXXX 转义），info.version 由 Worker 运行时替换为
自身版本号（上游取构建期版本文件）。

用法（在已 checkout 的上游仓库目录下运行，PYTHONPATH 指向上游仓库）：
    python <本文件> <输出文件>
"""
from __future__ import annotations
import os
import sys

OUT = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(os.getcwd(), 'upstream-docs-snapshot.json')
os.environ.setdefault('REGISTRATION_ENABLED', 'true')
os.environ.setdefault('JWT_SECRET', 'test-secret')
sys.path.insert(0, os.getcwd())

import json, tempfile, warnings
warnings.filterwarnings('ignore')
from fastapi.testclient import TestClient  # noqa: E402

_static = tempfile.mkdtemp(prefix='docs-snapshot-static-')
open(os.path.join(_static, 'index.html'), 'w').write('<!doctype html>')
os.environ['WEB_STATIC_DIR'] = _static

import src.models  # noqa: F401,E402
from src.database import Base, engine  # noqa: E402

Base.metadata.create_all(bind=engine)
from src.main import app  # noqa: E402

client = TestClient(app)
snapshot = {}
for key, path in (('openapi', '/openapi.json'), ('docs', '/docs'), ('redoc', '/redoc'), ('oauth2Redirect', '/docs/oauth2-redirect')):
    r = client.get(path)
    if r.status_code != 200:
        raise SystemExit(f'{path} -> {r.status_code}: {r.text[:200]}')
    snapshot[key] = r.text
json.loads(snapshot['openapi'])  # 必须是合法 JSON

os.makedirs(os.path.dirname(OUT), exist_ok=True)
with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
    json.dump(snapshot, f, ensure_ascii=False, indent=1)
    f.write('\n')
print(f"wrote docs snapshot -> {OUT} (openapi {len(snapshot['openapi'])} chars, {len(json.loads(snapshot['openapi'])['paths'])} paths)")
