#!/usr/bin/env python
"""导出上游 FastMCP 的 tools/list 目录快照 + 参数模型里 JSON Schema 表达不了的元数据。

Worker 侧没有 FastMCP：tools/list 返回的 name / description(docstring) / inputSchema /
outputSchema / annotations 都由 SDK 从 Python 函数签名与 docstring 生成，这里原样导出成
src/mcp/upstream-tools-catalog.json（与 openapi 快照同策略）。check.mjs 每次同步都用上游
重新生成比对，漂移即失败。

argMeta 记录 JSON Schema 看不见的约束：allow_inf_nan=False 的数值字段（finite）、
拒绝 boolean 的 before 校验器（rejectBool），供 Worker 侧参数校验复刻 Pydantic 文案。
遇到这里不认识的校验器会直接报错退出，避免 Worker 侧静默漏掉新约束。

用法（在已 checkout 的上游仓库目录下运行，PYTHONPATH 指向上游仓库）：
    python <本文件> <输出文件>
"""
from __future__ import annotations
import asyncio
import os
import sys
import tempfile
import typing
import warnings

OUT = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(os.getcwd(), 'upstream-tools-catalog.json')
tmp = tempfile.mkdtemp(prefix='mcp-catalog-')
os.environ.setdefault('REGISTRATION_ENABLED', 'true')
os.environ.setdefault('JWT_SECRET', 'test-secret-0123456789abcdef0123456789')
os.environ['DATABASE_URL'] = 'sqlite:///' + os.path.join(tmp, 'm.db').replace(os.sep, '/')
os.environ.setdefault('ATTACHMENT_STORAGE_DIR', os.path.join(tmp, 'att'))
os.environ['WEB_STATIC_DIR'] = os.path.join(tmp, 'nostatic')
sys.path.insert(0, os.getcwd())
warnings.filterwarnings('ignore')

import json  # noqa: E402

import src.models  # noqa: F401,E402
from src.database import Base, engine  # noqa: E402

Base.metadata.create_all(bind=engine)
from src.mcp.server import mcp  # noqa: E402
from pydantic import BaseModel  # noqa: E402
from pydantic.fields import FieldInfo  # noqa: E402

# 已知的「拒绝 boolean」before 校验器（金额字段），Worker 侧按 rejectBool 复刻文案
REJECT_BOOL_VALIDATORS = {'reject_boolean_money', 'reject_boolean_amount'}


def fail_unknown(what: str) -> None:
    raise SystemExit(f'catalog 生成器发现未支持的校验器/约束 {what}，请先在 gen_mcp_tools_catalog.py 与 Worker 侧参数校验里补充支持')


def metadata_meta(items, where: str) -> dict:
    """Annotated 元数据里 JSON Schema 不体现的约束（递归进 FieldInfo.metadata）。"""
    meta: dict = {}
    for item in items:
        module = type(item).__module__
        kind = type(item).__name__
        if isinstance(item, FieldInfo):
            if getattr(item, 'allow_inf_nan', None) is False:
                meta['finite'] = True
            if getattr(item, 'strict', None) is True:
                meta['strict'] = True
            meta.update(metadata_meta(item.metadata, where))
        elif kind == 'AllowInfNan':
            if getattr(item, 'allow_inf_nan', None) is False:
                meta['finite'] = True
        elif kind == 'BeforeValidator':
            fn_name = getattr(getattr(item, 'func', None), '__name__', '')
            if fn_name in REJECT_BOOL_VALIDATORS:
                meta['rejectBool'] = True
            else:
                fail_unknown(f'BeforeValidator({fn_name or item.func!r}) on {where}')
        elif kind in {'AfterValidator', 'WrapValidator', 'PlainValidator'}:
            fail_unknown(f'{kind} on {where}')
        elif module == 'annotated_types':
            # Ge / Gt / Le / MaxLen / MinLen 等都会出现在 inputSchema 里
            continue
        elif item is typing.Optional or kind in {'NotRequired', 'Required'}:
            continue
        else:
            fail_unknown(f'metadata {item!r} on {where}')
    return meta


def field_meta(model_cls, name: str, fi) -> dict:
    """FieldInfo / 模型装饰器里 JSON Schema 不体现的约束。"""
    where = f'{model_cls.__name__}.{name}'
    meta = metadata_meta(fi.metadata, where)
    # Optional[Annotated[X, ...]] 这类写法，Annotated 元数据藏在 union 成员里
    pending = [fi.annotation]
    while pending:
        ann = pending.pop()
        if hasattr(ann, '__metadata__'):
            meta.update(metadata_meta(ann.__metadata__, where))
            pending.append(typing.get_args(ann)[0])
        else:
            pending.extend(a for a in (typing.get_args(ann) or ()) if a is not type(None))
    decorators = getattr(model_cls, '__pydantic_decorators__', None)
    for deco in getattr(decorators, 'field_validators', {}).values():
        if name in deco.info.fields:
            fn_name = getattr(deco.func, '__name__', '')
            if deco.info.mode == 'before' and fn_name in REJECT_BOOL_VALIDATORS:
                meta['rejectBool'] = True
            else:
                fail_unknown(f'field_validator({fn_name}, mode={deco.info.mode}) on {model_cls.__name__}.{name}')
    for deco in getattr(decorators, 'model_validators', {}).values():
        fail_unknown(f'model_validator({getattr(deco.func, "__name__", "")!r}) on {model_cls.__name__}')
    # default_factory 的默认值不会出现在 JSON Schema 里，单独记录
    if fi.default_factory is not None:
        default = fi.get_default(call_default_factory=True)
        if default not in ([], {}):
            fail_unknown(f'default_factory={default!r} on {model_cls.__name__}.{name}')
        meta['defaultFactory'] = default
    return meta


def walk_model(model_cls, prefix, out, seen):
    if model_cls in seen:
        return
    seen.add(model_cls)
    for name, fi in model_cls.model_fields.items():
        meta = field_meta(model_cls, name, fi)
        if meta:
            out[f'{prefix}/properties/{name}'] = meta
        ann = fi.annotation
        for arg in typing.get_args(ann) or (ann,):
            if isinstance(arg, type) and issubclass(arg, BaseModel):
                walk_model(arg, f'$defs/{arg.__name__}', out, seen)


tools_meta: dict = {}


async def main():
    tools = await mcp.list_tools()
    wire = [t.model_dump(mode='json', by_alias=True, exclude_none=True) for t in tools]
    for tool in mcp._tool_manager.list_tools():
        meta: dict = {}
        walk_model(tool.fn_metadata.arg_model, '', meta, set())
        if meta:
            tools_meta[tool.name] = meta
    # FastMCP 默认把已安装 mcp 包版本作为 serverInfo.version；记入快照，SDK 升级时漂移检查会失败
    try:
        from importlib.metadata import version as _pkg_version
        mcp_version = _pkg_version('mcp')
    except Exception:  # pragma: no cover
        mcp_version = 'unknown'
    catalog = {'mcpVersion': mcp_version, 'tools': wire, 'argMeta': tools_meta}
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(catalog, f, ensure_ascii=False, indent=1)
        f.write('\n')
    print(f'wrote {len(wire)} tools -> {OUT}')


asyncio.run(main())
