"""在后台线程里用真实 uvicorn 启动上游 FastAPI 应用（生产形态：带 web 静态目录）。

HTTP 协议层 / MCP 传输层的 golden 必须经过真实 ASGI 服务器生成：
TestClient 不触发 lifespan（MCP session manager 不会启动，/mcp 全部 500），
并且 httpx 会把 `//x` 当作协议相对 URL、会规范化点段，无法复现原始路径行为。

用法（在已 checkout 的上游仓库目录下运行，PYTHONPATH 指向上游仓库）：
    from _upstream_server import UpstreamServer
    with UpstreamServer() as srv:
        httpx.get(srv.base_url + "/healthz")
"""
from __future__ import annotations

import os
import socket
import tempfile
import threading
import time
import warnings
from pathlib import Path

warnings.filterwarnings("ignore")


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class UpstreamServer:
    """真实 uvicorn 进程内实例；退出 with 块时优雅关闭 lifespan。"""

    def __init__(self, *, static: bool = True, port: int | None = None) -> None:
        import uvicorn

        self.tmp_dir = tempfile.mkdtemp(prefix="parity-upstream-")
        os.environ["DATABASE_URL"] = "sqlite:///" + os.path.join(self.tmp_dir, "parity.db").replace(os.sep, "/")
        os.environ.setdefault("REGISTRATION_ENABLED", "true")
        os.environ.setdefault("JWT_SECRET", "test-secret-0123456789abcdef0123456789")
        os.environ.setdefault("ATTACHMENT_STORAGE_DIR", os.path.join(self.tmp_dir, "attachments"))
        os.environ.setdefault("BACKUP_STORAGE_DIR", os.path.join(self.tmp_dir, "backups"))
        os.environ.setdefault("SCHEDULER_TIMEZONE", "Asia/Shanghai")
        os.environ["PYTHONIOENCODING"] = "utf-8"
        os.environ.pop("WEB_STATIC_DIR", None)
        if static:
            static_dir = Path(self.tmp_dir) / "static"
            (static_dir / "assets").mkdir(parents=True)
            (static_dir / "index.html").write_text("<!doctype html><div id=\"root\"></div>", encoding="utf-8")
            (static_dir / "assets" / "app.js").write_text("console.log(1)", encoding="utf-8")
            os.environ["WEB_STATIC_DIR"] = str(static_dir)

        # 建表必须先于 src.main 导入：main 在模块层执行 ensure_admin()。
        # 先导入 src.models 才能把表定义注册到 Base.metadata。
        import src.models  # noqa: F401
        from src.database import Base, engine

        Base.metadata.create_all(bind=engine)
        from src.main import app  # noqa: E402

        self.app = app
        self.port = port or _free_port()
        config = uvicorn.Config(app, host="127.0.0.1", port=self.port, log_level="critical", access_log=False, lifespan="on")
        self.server = uvicorn.Server(config)
        self.thread = threading.Thread(target=self.server.run, name="parity-upstream-uvicorn", daemon=True)
        self.thread.start()
        deadline = time.time() + 60
        while not self.server.started:
            if not self.thread.is_alive() or time.time() > deadline:
                raise RuntimeError("上游 uvicorn 服务器启动失败")
            time.sleep(0.05)
        self.base_url = f"http://127.0.0.1:{self.port}"

    def __enter__(self) -> "UpstreamServer":
        return self

    def __exit__(self, *exc) -> None:
        self.stop()

    def stop(self) -> None:
        self.server.should_exit = True
        self.thread.join(timeout=20)
