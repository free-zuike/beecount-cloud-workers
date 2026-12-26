#!/usr/bin/env python
"""生成上游 FastAPI/Pydantic JSON body 校验矩阵 golden。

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

import json, os, sys, re, typing, copy
os.environ.setdefault('REGISTRATION_ENABLED', 'true')
os.environ.setdefault('JWT_SECRET', 'test-secret')

from pydantic import BaseModel, ValidationError, TypeAdapter
from fastapi.routing import APIRoute
from src.main import app

def json_safe(value):
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [json_safe(v) for v in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)

def walk(routes, prefix=''):
    out = []
    for r in routes:
        tn = type(r).__name__
        if tn == '_IncludedRouter':
            p = r.include_context.prefix or ''
            out += walk(r.original_router.routes, prefix + p)
        elif isinstance(r, APIRoute):
            out.append((prefix + r.path, r))
    return out

ROUTES = walk(app.routes)

def unwrap_annotation(tp):
    origin = typing.get_origin(tp)
    args = typing.get_args(tp)
    if origin is typing.Union or str(origin) == 'types.UnionType' or origin is not None and getattr(origin, '__name__', '') == 'UnionType':
        non_none = [a for a in args if a is not type(None)]
        out = []
        for a in non_none:
            out.extend(unwrap_annotation(a))
        return out if out else [tp]
    if origin in (list, typing.List):
        return unwrap_annotation(args[0]) if args else []
    if origin in (dict, typing.Dict):
        return unwrap_annotation(args[1]) if len(args) > 1 else []
    return [tp]

def model_from_annotation(tp):
    for t in unwrap_annotation(tp):
        if isinstance(t, type) and issubclass(t, BaseModel):
            return t
    return None

def get_body_model(r):
    bf = getattr(r, 'body_field', None)
    if not bf:
        return None
    try:
        tp = bf.field_info.annotation
    except Exception:
        tp = None
    if isinstance(tp, type) and issubclass(tp, BaseModel):
        return tp
    core = getattr(bf, '_type_adapter', None)
    cls = core.core_schema.get('cls') if core and hasattr(core, 'core_schema') else None
    if isinstance(cls, type) and issubclass(cls, BaseModel):
        return cls
    return None

CANDIDATES = [
    None, [], {}, True, False,
    0, -1, 1, 1.5, 2, 29, 32, 101, 3651, 9999999999,
    0.0, -0.0, 10**20, 1e-5, 1000000,
    '!!!', '', ' ', '	', 'abc', 'a' * 300, 'a' * 65, 'a' * 129, 'a' * 256, 'a' * 1001,
    '2026-02-30', '2026-01-01T12:00:00', '2026-13-01', '2026-00-01', '2026-01-00',
    '2026-01-32', '2026-1-1', '2026/01/01', '99999999999999999999',
    '2026-01-01T25:00:00', '2026-01-01T12:60:00', '2026-01-01T12:00:60',
    '2026-01-01T12:00:00+24:00', '2026-01-01T12:00:00Zextra', '2026-01-01T',
    '2026-01-01T12', ' 2026-01-01', '2026-01-01 ', '0000-01-01',
    '2024-02-29', '2026-02-29', '2026-01-01T12:00:00.1234567890',
    '2026-01-01T12:00:00+08', '2026-01-01T12:00:00+0800',
    '2026-01-01 12:00:00',
    'bad', '12345678-1234-5678-1234-56781234567g', 'x' * 40,
    '00000000-0000-0000-0000-000000000000',
    '12345678-1234-5678-1234-567812345678',
    '1_000', ' 1 ', '+1', '01', '-0', '1e2', '1.0', 'nan', 'inf', '-inf',
    'Infinity', 'true', 'false', 'TRUE', 'yes', 'ok', 'error', 'USD', 'US-1',
    ['x'], [123], [{}],
]

def build_path(path, val):
    if not path:
        return val
    key = path[0]
    rest = path[1:]
    if isinstance(key, int):
        return [build_path(rest, val)]
    return {key: build_path(rest, val)}

def set_path(obj, path, val):
    built = build_path(path, val)
    obj.update(built)

def nested_models(annotation):
    out = []
    origin = typing.get_origin(annotation)
    args = typing.get_args(annotation)
    if origin is typing.Union or str(origin) == 'types.UnionType' or origin is not None and getattr(origin, '__name__', '') == 'UnionType':
        for a in args:
            if a is type(None):
                continue
            out.extend(nested_models(a))
        return out
    if origin in (list, typing.List, dict, typing.Dict):
        for a in args:
            out.extend(nested_models(a))
        return out
    if isinstance(annotation, type) and issubclass(annotation, BaseModel):
        return [annotation]
    return out

def field_paths(model, prefix=None, depth=0):
    if depth > 4:
        return []
    prefix = prefix or []
    out = []
    for name, field in model.model_fields.items():
        alias = field.alias or name
        path = prefix + [alias]
        out.append(path)
        ann = field.annotation
        origin = typing.get_origin(ann)
        # Optional/list containers
        types_to_scan = []
        if origin in (list, typing.List):
            args = typing.get_args(ann)
            types_to_scan = nested_models(args[0]) if args else []
            for t in types_to_scan:
                out.extend(field_paths(t, path + [0], depth + 1))
            continue
        if origin is typing.Union or str(origin) == 'types.UnionType' or origin is not None and getattr(origin, '__name__', '') == 'UnionType':
            non_none = [a for a in typing.get_args(ann) if a is not type(None)]
            if len(non_none) == 1:
                ann = non_none[0]
                origin = typing.get_origin(ann)
                args = typing.get_args(ann)
                if origin in (list, typing.List):
                    types_to_scan = nested_models(args[0]) if args else []
                    for t in types_to_scan:
                        out.extend(field_paths(t, path + [0], depth + 1))
                    continue
        for t in nested_models(ann):
            if depth < 4:
                out.extend(field_paths(t, path, depth + 1))
    return out

_ADAPTERS = {}

def errors_for(model, payload):
    adapter = _ADAPTERS.get(model)
    if adapter is None:
        adapter = TypeAdapter(model)
        _ADAPTERS[model] = adapter
    try:
        adapter.validate_python(payload, from_attributes=True)
        return None
    except ValidationError as exc:
        errs = json_safe(exc.errors())
        out = []
        for e in errs:
            e = dict(e)
            e.pop('url', None)
            out.append({
                'type': e['type'],
                'loc': ['body'] + [x for x in e['loc']],
                'msg': e['msg'],
                **({'input': e['input']} if 'input' in e else {}),
                **({'ctx': e['ctx']} if 'ctx' in e else {}),
            })
        return out
    except Exception:
        return None

cases = []
seen_routes = set()
for path, r in ROUTES:
    model = get_body_model(r)
    if model is None:
        continue
    methods = sorted(r.methods or [])
    if not methods:
        continue
    method = methods[0]
    route_key = (method, path, model.__name__)
    if route_key in seen_routes:
        continue
    seen_routes.add(route_key)

    # 缺失字段 / 空对象
    empty_errs = errors_for(model, {})
    if empty_errs is not None:
        cases.append({'method': method, 'path': path, 'body': {}, 'expected': empty_errs, 'model': model.__name__})

    # 各字段非法值与约束
    for fpath in field_paths(model):
        produced = []
        seen_sig = set()
        for c in CANDIDATES:
            payload = {}
            set_path(payload, fpath, c)
            errs = errors_for(model, payload)
            if not errs:
                continue
            # 只保留目标路径确实出错的候选，并限制每个字段 4 种不同错误
            target = ['body'] + fpath
            if not any(e['loc'][:len(target)] == target or e['loc'] == target for e in errs):
                continue
            def err_class(e):
                return (e.get('type'), e.get('msg'), json.dumps(e.get('ctx'), sort_keys=True, ensure_ascii=False))
            sig = json.dumps([err_class(e) for e in errs], sort_keys=True, ensure_ascii=False)
            if sig in seen_sig:
                continue
            seen_sig.add(sig)
            produced.append({'method': method, 'path': path, 'body': payload, 'expected': errs, 'model': model.__name__})
            if len(produced) >= 12:
                break
        cases.extend(produced)

    # extra 字段
    extra_payload = {'__unknown_field__': 1}
    extra_errs = errors_for(model, extra_payload)
    if extra_errs is not None:
        cases.append({'method': method, 'path': path, 'body': extra_payload, 'expected': extra_errs, 'model': model.__name__})

print('routes', len(ROUTES), 'body routes', len(seen_routes), 'cases', len(cases))
# 输出摘要按 route 数量
from collections import Counter
print(Counter(c['model'] for c in cases).most_common(20))
with open(os.path.join(OUT_DIR, 'upstream-validation-golden.json'), 'w', encoding='utf-8') as f:
    json.dump(cases, f, ensure_ascii=False, indent=2)
