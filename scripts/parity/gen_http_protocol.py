#!/usr/bin/env python
"""生成上游 HTTP 协议层 golden：错误方法 405 / HEAD / OPTIONS / 尾斜杠 / SPA 回落 / CORS / X-Request-ID / metrics。

用真实 uvicorn 启动上游应用（生产形态：带 web 静态目录），按上游路由表逐条发送
框架层探测请求，记录状态码、响应头与响应体。本地 tests/protocol-differential.test.ts
用同一批请求打 Worker 并逐字段比对。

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
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import http.client, json, re, warnings
from fastapi.routing import APIRoute
from starlette.routing import Route, WebSocketRoute
from _upstream_server import UpstreamServer

warnings.filterwarnings('ignore')


def walk(routes, prefix=''):
    out = []
    for r in routes:
        tn = type(r).__name__
        if tn == '_IncludedRouter':
            out += walk(r.original_router.routes, prefix + (r.include_context.prefix or ''))
        elif isinstance(r, (APIRoute, Route)):
            out.append((prefix + r.path, sorted(r.methods or []) or None, tn))
        elif isinstance(r, WebSocketRoute):
            out.append((prefix + r.path, ['WEBSOCKET'], tn))
    return out


def concrete(path):
    def sub(m):
        name = m.group(1)
        if name.endswith(':path'):
            return 'sub'
        if name.endswith('_id') or name in ('id', 'ext'):
            return '00000000-0000-4000-8000-000000000001'
        return '1'
    return re.sub(r'\{([^}:]+)(?::[^}]+)?\}', sub, path)


cases = []
port = None
# 每次请求都变化的响应头：不进 golden（本地测试同样忽略）
VOLATILE_HEADERS = {'date', 'server', 'x-response-time-ms', 'etag', 'last-modified'}


def record(name, method, path, req_headers=None):
    headers = {'X-Request-ID': 'probe-req-1'}
    if req_headers:
        headers.update(req_headers)
        headers = {k: v for k, v in headers.items() if v != ''}
    # http.client 原样发送请求行（不做点段规范化、不把 // 当协议相对 URL），与 curl --path-as-is 等价
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
    conn.request(method, path, headers={**headers, 'Connection': 'close'})
    r = conn.getresponse()
    rh = {}
    for k, v in r.getheaders():
        k = k.lower()
        if k in VOLATILE_HEADERS or k == 'connection':
            continue
        if k == 'allow':
            # Starlette 用 set 拼接 Allow，多方法顺序随 PYTHONHASHSEED 变化，统一按字典序
            v = ', '.join(sorted(x.strip() for x in v.split(',')))
        rh.setdefault(k, []).append(v)
    body_text = '' if method == 'HEAD' else r.read().decode('utf-8', 'replace')
    # 监听端口每次随机：/.well-known/oauth-protected-resource 的 resource 基址归一化成占位符
    if port:
        body_text = body_text.replace(f'http://127.0.0.1:{port}', 'http://127.0.0.1:{PORT}')
    sent_rid = any(k.lower() == 'x-request-id' for k in headers)
    if not sent_rid:
        # 请求未带 X-Request-ID：上游生成随机 uuid4().hex，响应头与错误体里的 request_id 用占位符
        if 'x-request-id' in rh:
            rh['x-request-id'] = ['{RID}']
        body_text = re.sub(r'"request_id":"[0-9a-f]{32}"', '"request_id":"{RID}"', body_text)
    cases.append({
        'name': name, 'method': method, 'path': path,
        'req': {k.lower(): v for k, v in headers.items()},
        'status': r.status,
        'headers': rh,
        'body': body_text,
    })
    conn.close()


with UpstreamServer() as srv:
    port = srv.port
    ROUTES = walk(srv.app.routes)

    merged, order = {}, []
    for path, methods, tn in ROUTES:
        cp = concrete(path)
        if path == '/{full_path:path}':
            continue
        if cp not in merged:
            merged[cp] = set()
            order.append(cp)
        if methods:
            merged[cp] |= set(methods)
    for cp in order:
        methods = merged[cp]
        if methods == {'WEBSOCKET'}:
            continue
        for m in ('PATCH', 'PUT', 'DELETE', 'POST', 'TRACE', 'GET', 'HEAD'):
            if m not in methods:
                record('wrong-method', m, cp)
                break
        if 'GET' in methods:
            record('head', 'HEAD', cp)
        record('options-preflight', 'OPTIONS', cp, {'Origin': 'http://localhost:5173', 'Access-Control-Request-Method': 'GET'})
        record('options-plain', 'OPTIONS', cp, {'Origin': 'http://localhost:5173'})
        record('trailing-get', 'GET', cp + '/')

    special = [
        ('GET', '/'), ('POST', '/'), ('HEAD', '/'), ('OPTIONS', '/'),
        ('GET', '/app'), ('POST', '/app'), ('GET', '/app/'), ('GET', '/app/deep/route'),
        ('GET', '/docs'), ('GET', '/docs/'), ('HEAD', '/docs'), ('POST', '/docs'), ('GET', '/docs/oauth2-redirect'),
        ('POST', '/docs/oauth2-redirect'), ('GET', '/redoc'), ('POST', '/redoc'), ('HEAD', '/redoc'),
        ('POST', '/openapi.json'), ('HEAD', '/openapi.json'), ('GET', '/openapi.json/'),
        ('GET', '/api/v1/docs'), ('GET', '/api/v1/openapi.json'),
        ('GET', '/healthz'), ('HEAD', '/healthz'), ('POST', '/healthz'), ('GET', '/healthz/'),
        ('GET', '/ready'), ('GET', '/ready/'), ('GET', '/metrics/'), ('POST', '/metrics'),
        ('GET', '/nonexistent'), ('POST', '/nonexistent'), ('PUT', '/nonexistent'), ('DELETE', '/nonexistent'),
        ('GET', '/api'), ('GET', '/api/'), ('GET', '/api/v1'), ('GET', '/api/v1/'), ('GET', '/API/v1/version'),
        ('GET', '/api/v1/nonexistent'), ('POST', '/api/v1/nonexistent'), ('PUT', '/api/v1/nonexistent'),
        ('GET', '/api/nonexistent'), ('GET', '/apifoo'), ('GET', '/docsfoo'), ('GET', '/redocfoo'),
        ('GET', '/openapi.jsonfoo'), ('GET', '/healthzfoo'), ('GET', '/wsfoo'), ('GET', '/ws'), ('POST', '/ws'),
        ('GET', '/api/v1/version/'), ('POST', '/api/v1/version'), ('DELETE', '/api/v1/version'),
        ('POST', '/api/v1/web-config'),
        ('GET', '/api/v1/auth/login/'), ('POST', '/api/v1/auth/login/'), ('GET', '/api/v1/auth/login'),
        ('PUT', '/api/v1/mcp'), ('DELETE', '/api/v1/mcp'), ('PATCH', '/api/v1/mcp'),
        ('GET', '/api/v1/mcp/sse'), ('POST', '/api/v1/mcp/sse'), ('POST', '/api/v1/mcp/tools/call'),
        ('GET', '/.well-known/oauth-protected-resource'), ('GET', '/.well-known/oauth-protected-resource/api/v1/mcp'),
        ('GET', '/.well-known/oauth-protected-resource/'), ('POST', '/.well-known/oauth-protected-resource'),
        ('GET', '/assets/app.js'), ('GET', '/assets/missing.js'), ('GET', '/assets/'), ('POST', '/assets/app.js'),
        ('GET', '/assets/../assets/app.js'), ('GET', '/index.html/../assets/app.js'), ('GET', '/assets/app.js/'),
        ('POST', '/assets/../assets/app.js'),
        ('GET', '/index.html'), ('GET', '/static/../index.html'), ('GET', '/assets/../../index.html'),
        ('GET', '/%2e%2e/index.html'), ('GET', '/..%2findex.html'), ('GET', '/assets/..%2f..%2findex.html'),
        ('GET', '/%2Fetc%2Fpasswd'), ('GET', '/%2findex.html'), ('GET', '/%ZZ'), ('GET', '/%zz'), ('GET', '/%C3%28'),
        ('GET', '//api/v1/version'), ('POST', '//api/v1/version'), ('GET', '/api/v1//version'), ('GET', '//'), ('GET', '///'),
        ('GET', '/api%2Fv1%2Fversion'), ('GET', '/api/v1/%76ersion'), ('GET', '/api%2fv1%2Fnonexistent'),
        ('GET', '/invite/abc'), ('GET', '/favicon.ico'), ('GET', '/robots.txt'), ('GET', '/app/ledgers?invite=abc'),
        ('GET', '/docs?x=1'),
    ]
    for m, p in special:
        record('special', m, p)

    for origin in ('http://localhost:5173', 'http://localhost:3000', 'http://localhost:8080', 'https://evil.example', 'null', ''):
        h = {} if origin == '' else {'Origin': origin}
        record('cors-simple', 'GET', '/api/v1/version', h)
        record('cors-preflight', 'OPTIONS', '/api/v1/version',
               {**h, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type, x-device-id'})
    record('cors-preflight', 'OPTIONS', '/api/v1/version',
           {'Origin': 'http://localhost:5173', 'Access-Control-Request-Method': 'TRACE'})
    record('cors-preflight', 'OPTIONS', '/api/v1/version',
           {'Origin': 'http://localhost:5173', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-custom, authorization'})
    record('cors-preflight', 'OPTIONS', '/api/v1/version',
           {'Origin': 'http://localhost:5173', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Private-Network': 'true'})
    record('cors-preflight', 'OPTIONS', '/api/v1/version',
           {'Access-Control-Request-Method': 'GET'})
    record('cors-preflight', 'OPTIONS', '/nonexistent',
           {'Origin': 'https://evil.example', 'Access-Control-Request-Method': 'GET'})
    record('cors-preflight', 'OPTIONS', '/api/v1/version',
           {'Origin': 'HTTP://LOCALHOST:5173', 'Access-Control-Request-Method': 'GET'})
    record('no-rid', 'GET', '/api/v1/version', {'X-Request-ID': ''})
    record('rid-echo', 'GET', '/api/v1/nonexistent', {'X-Request-ID': 'my-trace-123'})
    # metrics 放最后：前面的请求序列两侧完全相同，计数应逐字节一致
    record('metrics', 'GET', '/metrics')

with open(os.path.join(OUT_DIR, 'upstream-http-protocol-golden.json'), 'w', encoding='utf-8') as f:
    json.dump(cases, f, ensure_ascii=False, indent=1)
print(f'wrote {len(cases)} protocol cases -> {os.path.join(OUT_DIR, "upstream-http-protocol-golden.json")}')
