#!/usr/bin/env python
"""导出上游路由表（注册顺序），供 Worker 侧复刻 Starlette 的 405 / HEAD / SPA 分发语义。

Starlette 路由：先找 method+path 都匹配的路由；找不到时取**第一条**仅 path 匹配的路由，
返回 405 并把该路由的方法写进 Allow；生产形态下末尾的 GET /{full_path:path} 兜底一切路径。
因此 405 的 Allow 取决于上游路由注册顺序，Worker 必须拿同一张有序表来判断。

输出文件随仓库提交；scripts/parity/check.mjs 会用上游重新生成并比对，漂移即失败。

用法（在已 checkout 的上游仓库目录下运行，PYTHONPATH 指向上游仓库）：
    python <本文件> <输出文件>
"""
from __future__ import annotations
import os
import sys

OUT = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(os.getcwd(), 'upstream-route-table.json')
os.environ.setdefault('REGISTRATION_ENABLED', 'true')
os.environ.setdefault('JWT_SECRET', 'test-secret')
os.environ.setdefault('ATTACHMENT_STORAGE_DIR', './data/attachments')
sys.path.insert(0, os.getcwd())

import json, tempfile, warnings
warnings.filterwarnings('ignore')

# 生产形态：带 web 静态目录时才注册 GET / 与 GET /{full_path:path}
_static = tempfile.mkdtemp(prefix='route-table-static-')
open(os.path.join(_static, 'index.html'), 'w').write('<!doctype html>')
os.environ['WEB_STATIC_DIR'] = _static

import src.models  # noqa: F401,E402
from src.database import Base, engine  # noqa: E402

Base.metadata.create_all(bind=engine)
from src.main import app  # noqa: E402
from fastapi.routing import APIRoute  # noqa: E402
from starlette.routing import Route, WebSocketRoute  # noqa: E402


def walk(routes, prefix=''):
    out = []
    for r in routes:
        tn = type(r).__name__
        if tn == '_IncludedRouter':
            out += walk(r.original_router.routes, prefix + (r.include_context.prefix or ''))
        elif isinstance(r, (APIRoute, Route)):
            out.append({
                'methods': sorted(r.methods) if r.methods else None,  # None = ASGI 端点，任意方法放行
                'path': prefix + r.path,
                'head': bool(r.methods and 'HEAD' in r.methods),      # 只有普通 Route 自动支持 HEAD
            })
        elif isinstance(r, WebSocketRoute):
            out.append({'methods': ['WEBSOCKET'], 'path': prefix + r.path, 'head': False})
    return out


table = walk(app.routes)
os.makedirs(os.path.dirname(OUT), exist_ok=True)
with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
    json.dump(table, f, ensure_ascii=False, indent=2)
    f.write('\n')
print(f'wrote {len(table)} routes -> {OUT}')
