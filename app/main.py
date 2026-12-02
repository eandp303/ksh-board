"""KSH 프로그램 보드 서버 (FastAPI + SQLite).

- 로그인(개인별 계정), 역할: admin = 학술이사, staff = 사무국
- 문서 저장소: 화면이 쓰는 JSON 문서를 그대로 보관
    program/edits   연자 명단 수정분·직접 입력 이력 (모든 학회 공통)
    meetings/<id>   학회 1건 (정보, 세션, 거절·대체 건, 수정 이력)
- 동시 수정 보호: 저장할 때 화면이 알고 있던 판(rev)과 서버 판이 다르면 409로 거절
- 저장할 때마다 이전 판을 doc_history에 보관(문서당 최근 50개)

환경변수:
  DATA_DIR        DB 파일 위치 (기본 ./data)
  SEED_FILE       초기 데이터 JSON (기본 ./seed/data.json)
  ADMIN_USER      최초 관리자 아이디 (기본 admin)
  ADMIN_PASSWORD  최초 관리자 비밀번호 (없으면 임의 생성 후 로그에 1회 출력)
  ADMIN_NAME      최초 관리자 표시 이름 (기본 학술이사)
  COOKIE_SECURE   1이면 HTTPS에서만 쿠키 전송 (HTTPS 배포 시 1)
"""
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("DATA_DIR", BASE_DIR / "data"))
SEED_FILE = Path(os.environ.get("SEED_FILE", BASE_DIR / "seed" / "data.json"))
STATIC_DIR = BASE_DIR / "static"
COOKIE_NAME = "kshboard"
COOKIE_SECURE = os.environ.get("COOKIE_SECURE", "0") == "1"
SESSION_DAYS = 14
MAX_DOC_BYTES = 2_000_000
HISTORY_KEEP = 50
DOC_PATH = re.compile(r"^(program/edits|meetings/[A-Za-z0-9_-]{1,40})$")

DATA_DIR.mkdir(parents=True, exist_ok=True)
db = sqlite3.connect(DATA_DIR / "board.db", check_same_thread=False, isolation_level=None)
db.row_factory = sqlite3.Row
db.execute("PRAGMA journal_mode=WAL")
lock = threading.RLock()

db.executescript(
    """
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS users(
        id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
        salt TEXT NOT NULL, hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS auth(token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS docs(
        path TEXT PRIMARY KEY, json TEXT NOT NULL, rev INTEGER NOT NULL,
        updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS doc_history(
        id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, json TEXT NOT NULL, rev INTEGER NOT NULL,
        updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS doc_history_path ON doc_history(path, id);
    """
)


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def get_rev():
    row = db.execute("SELECT value FROM meta WHERE key='rev'").fetchone()
    return int(row["value"]) if row else 0


def next_rev():
    rev = get_rev() + 1
    db.execute("INSERT INTO meta(key,value) VALUES('rev',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(rev),))
    return rev


def hash_password(password, salt=None):
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt), 200_000).hex()
    return salt, digest


def ensure_admin():
    """관리자 계정이 하나도 없으면 최초 관리자를 만든다."""
    with lock:
        if db.execute("SELECT 1 FROM users WHERE role='admin' AND active=1").fetchone():
            return
        username = os.environ.get("ADMIN_USER", "admin")
        password = os.environ.get("ADMIN_PASSWORD")
        generated = not password
        if generated:
            password = secrets.token_urlsafe(9)
        salt, digest = hash_password(password)
        db.execute(
            "INSERT INTO users(id,username,name,role,salt,hash,active,created) VALUES(?,?,?,?,?,?,1,?)",
            ("u" + uuid.uuid4().hex[:10], username, os.environ.get("ADMIN_NAME", "학술이사"), "admin", salt, digest, now_iso()),
        )
        if generated:
            print(f"\n*** 최초 관리자 계정: {username} / {password}  (로그인 후 비밀번호를 바꾸세요) ***\n", flush=True)


ensure_admin()

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

# ───────────────────────── 인증 ─────────────────────────
login_failures = {}  # username -> [count, last_time]


def public_user(row):
    return {"id": row["id"], "username": row["username"], "name": row["name"], "role": row["role"], "active": bool(row["active"])}


def current_user(request: Request, role=None):
    token = request.cookies.get(COOKIE_NAME)
    if not token:
        raise HTTPException(401, "로그인이 필요합니다")
    row = db.execute(
        "SELECT u.* FROM auth a JOIN users u ON u.id=a.user_id WHERE a.token=? AND a.expires>? AND u.active=1",
        (token, time.time()),
    ).fetchone()
    if not row:
        raise HTTPException(401, "로그인이 필요합니다")
    if role and row["role"] != role:
        raise HTTPException(403, "권한이 없습니다")
    return dict(row)


async def read_json(request: Request):
    raw = await request.body()
    if len(raw) > MAX_DOC_BYTES + 10_000:
        raise HTTPException(413, "요청이 너무 큽니다")
    if "application/json" not in request.headers.get("content-type", ""):
        raise HTTPException(415, "JSON 형식만 받습니다")
    try:
        data = json.loads(raw or b"{}")
    except Exception:
        raise HTTPException(400, "잘못된 요청입니다")
    if not isinstance(data, dict):
        raise HTTPException(400, "잘못된 요청입니다")
    return data


@app.post("/api/login")
async def login(request: Request, response: Response):
    data = await read_json(request)
    username = str(data.get("username", "")).strip()[:80]
    password = str(data.get("password", ""))
    count, last = login_failures.get(username, [0, 0])
    if count >= 8 and time.time() - last < 300:
        raise HTTPException(429, "로그인 시도가 너무 많습니다. 5분 뒤 다시 시도하세요")
    row = db.execute("SELECT * FROM users WHERE username=? AND active=1", (username,)).fetchone()
    ok = False
    if row:
        _, digest = hash_password(password, row["salt"])
        ok = hmac.compare_digest(digest, row["hash"])
    else:
        hash_password(password)  # 응답 시간으로 계정 존재 여부가 드러나지 않게
    if not ok:
        login_failures[username] = [count + 1 if time.time() - last < 300 else 1, time.time()]
        raise HTTPException(401, "아이디 또는 비밀번호가 맞지 않습니다")
    login_failures.pop(username, None)
    token = secrets.token_urlsafe(32)
    with lock:
        db.execute("DELETE FROM auth WHERE expires<?", (time.time(),))
        db.execute("INSERT INTO auth(token,user_id,expires) VALUES(?,?,?)", (token, row["id"], time.time() + SESSION_DAYS * 86400))
    response.set_cookie(COOKIE_NAME, token, max_age=SESSION_DAYS * 86400, httponly=True, samesite="lax", secure=COOKIE_SECURE, path="/")
    return public_user(row)


@app.post("/api/logout")
async def logout(request: Request, response: Response):
    token = request.cookies.get(COOKIE_NAME)
    if token:
        db.execute("DELETE FROM auth WHERE token=?", (token,))
    response.delete_cookie(COOKIE_NAME, path="/")
    return {"ok": True}


@app.get("/api/me")
def me(request: Request):
    return public_user(current_user(request))


@app.post("/api/password")
async def change_password(request: Request):
    user = current_user(request)
    data = await read_json(request)
    _, digest = hash_password(str(data.get("old", "")), user["salt"])
    if not hmac.compare_digest(digest, user["hash"]):
        raise HTTPException(400, "현재 비밀번호가 맞지 않습니다")
    new = str(data.get("new", ""))
    if len(new) < 8:
        raise HTTPException(400, "새 비밀번호는 8자 이상이어야 합니다")
    salt, digest = hash_password(new)
    with lock:
        db.execute("UPDATE users SET salt=?,hash=? WHERE id=?", (salt, digest, user["id"]))
        db.execute("DELETE FROM auth WHERE user_id=? AND token<>?", (user["id"], request.cookies.get(COOKIE_NAME)))
    return {"ok": True}


# ───────────────────────── 계정 관리 (관리자) ─────────────────────────
@app.get("/api/users")
def list_users(request: Request):
    current_user(request, "admin")
    return [public_user(r) for r in db.execute("SELECT * FROM users ORDER BY created")]


@app.post("/api/users")
async def create_user(request: Request):
    current_user(request, "admin")
    data = await read_json(request)
    username = str(data.get("username", "")).strip()
    name = str(data.get("name", "")).strip()[:60]
    password = str(data.get("password", ""))
    role = "admin" if data.get("role") == "admin" else "staff"
    if not re.fullmatch(r"[A-Za-z0-9._-]{3,40}", username):
        raise HTTPException(400, "아이디는 영문·숫자 3자 이상으로 입력하세요")
    if not name or len(password) < 8:
        raise HTTPException(400, "이름과 8자 이상의 비밀번호를 입력하세요")
    salt, digest = hash_password(password)
    with lock:
        if db.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone():
            raise HTTPException(409, "이미 있는 아이디입니다")
        db.execute(
            "INSERT INTO users(id,username,name,role,salt,hash,active,created) VALUES(?,?,?,?,?,?,1,?)",
            ("u" + uuid.uuid4().hex[:10], username, name, role, salt, digest, now_iso()),
        )
    return {"ok": True}


@app.post("/api/users/{user_id}")
async def update_user(user_id: str, request: Request):
    admin = current_user(request, "admin")
    data = await read_json(request)
    with lock:
        row = db.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
        if not row:
            raise HTTPException(404, "계정을 찾을 수 없습니다")
        if "password" in data:
            if len(str(data["password"])) < 8:
                raise HTTPException(400, "비밀번호는 8자 이상이어야 합니다")
            salt, digest = hash_password(str(data["password"]))
            db.execute("UPDATE users SET salt=?,hash=? WHERE id=?", (salt, digest, user_id))
            db.execute("DELETE FROM auth WHERE user_id=?", (user_id,))
        if "active" in data:
            if user_id == admin["id"] and not data["active"]:
                raise HTTPException(400, "본인 계정은 비활성화할 수 없습니다")
            db.execute("UPDATE users SET active=? WHERE id=?", (1 if data["active"] else 0, user_id))
            if not data["active"]:
                db.execute("DELETE FROM auth WHERE user_id=?", (user_id,))
    return {"ok": True}


# ───────────────────────── 초기 데이터 · 문서 저장소 ─────────────────────────
@app.get("/api/seed")
def seed(request: Request):
    """연자 명단·2026 추계 프로그램 원본. 로그인한 사용자에게만 준다."""
    current_user(request)
    if not SEED_FILE.exists():
        return JSONResponse({"meta": {}, "sessions": [], "people": [], "declines": []})
    return FileResponse(SEED_FILE, media_type="application/json", headers={"Cache-Control": "private, max-age=300"})


@app.get("/api/changes")
def changes(request: Request, since: int = 0):
    """since 이후에 바뀐 문서를 돌려준다. 화면이 몇 초마다 부른다."""
    current_user(request)
    with lock:
        rev = get_rev()
        if since >= rev:
            return {"rev": rev, "docs": []}
        rows = db.execute("SELECT path,json,rev FROM docs WHERE rev>?", (since,)).fetchall()
    return {"rev": rev, "docs": [{"path": r["path"], "rev": r["rev"], "data": json.loads(r["json"])} for r in rows]}


def check_staff_meeting_write(old, new):
    """사무국 계정이 할 수 없는 변경: 학회 종료·다시 열기, 세션 삭제."""
    if old is None:
        if new.get("status") != "active":
            raise HTTPException(403, "사무국 계정은 진행 중인 학회만 만들 수 있습니다")
        return
    if old.get("status") != new.get("status"):
        raise HTTPException(403, "학회 종료·다시 열기는 학술이사만 할 수 있습니다")
    if old.get("status") != "active":
        raise HTTPException(403, "종료된 학회는 수정할 수 없습니다")
    old_ids = {s.get("id") for s in old.get("sessions", [])}
    new_ids = {s.get("id") for s in new.get("sessions", [])}
    if not old_ids <= new_ids:
        raise HTTPException(403, "세션 삭제는 학술이사만 할 수 있습니다")


@app.put("/api/doc")
async def put_doc(request: Request, path: str):
    user = current_user(request)
    if not DOC_PATH.match(path):
        raise HTTPException(400, "잘못된 문서 경로입니다")
    body = await read_json(request)
    data = body.get("data")
    if not isinstance(data, dict):
        raise HTTPException(400, "문서 내용이 없습니다")
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    if len(text.encode("utf-8")) > MAX_DOC_BYTES:
        raise HTTPException(413, "문서가 너무 큽니다")
    base = int(body.get("base") or 0)
    with lock:
        row = db.execute("SELECT * FROM docs WHERE path=?", (path,)).fetchone()
        current = row["rev"] if row else 0
        if base != current:
            # 다른 사람이 먼저 저장함 → 최신 판을 돌려주고 거절
            raise HTTPException(409, detail={"code": "conflict", "rev": current, "data": json.loads(row["json"]) if row else None})
        if path.startswith("meetings/") and user["role"] != "admin":
            check_staff_meeting_write(json.loads(row["json"]) if row else None, data)
        rev = next_rev()
        stamp = now_iso()
        if row:
            db.execute(
                "INSERT INTO doc_history(path,json,rev,updated_by,updated_at) VALUES(?,?,?,?,?)",
                (path, row["json"], row["rev"], row["updated_by"], row["updated_at"]),
            )
            db.execute(
                "DELETE FROM doc_history WHERE path=? AND id NOT IN (SELECT id FROM doc_history WHERE path=? ORDER BY id DESC LIMIT ?)",
                (path, path, HISTORY_KEEP),
            )
        db.execute(
            "INSERT INTO docs(path,json,rev,updated_by,updated_at) VALUES(?,?,?,?,?) "
            "ON CONFLICT(path) DO UPDATE SET json=excluded.json, rev=excluded.rev, updated_by=excluded.updated_by, updated_at=excluded.updated_at",
            (path, text, rev, user["username"], stamp),
        )
    return {"rev": rev}


@app.get("/api/backup")
def backup(request: Request):
    """모든 문서를 JSON 한 파일로 내려받는다 (관리자)."""
    current_user(request, "admin")
    with lock:
        rows = db.execute("SELECT * FROM docs ORDER BY path").fetchall()
    out = {
        "exported": now_iso(),
        "docs": {r["path"]: {"rev": r["rev"], "updated_by": r["updated_by"], "updated_at": r["updated_at"], "data": json.loads(r["json"])} for r in rows},
    }
    name = "ksh-board-backup-" + datetime.now().strftime("%Y%m%d") + ".json"
    return JSONResponse(out, headers={"Content-Disposition": f"attachment; filename={name}"})


@app.get("/api/history")
def history(request: Request, path: str):
    """문서의 이전 판 목록 (관리자). 복구가 필요할 때 확인용."""
    current_user(request, "admin")
    rows = db.execute("SELECT id,rev,updated_by,updated_at,length(json) AS bytes FROM doc_history WHERE path=? ORDER BY id DESC", (path,)).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/history/{history_id}")
def history_item(history_id: int, request: Request):
    current_user(request, "admin")
    row = db.execute("SELECT * FROM doc_history WHERE id=?", (history_id,)).fetchone()
    if not row:
        raise HTTPException(404, "기록을 찾을 수 없습니다")
    return {"path": row["path"], "rev": row["rev"], "updated_by": row["updated_by"], "updated_at": row["updated_at"], "data": json.loads(row["json"])}


@app.get("/api/health")
def health():
    return {"ok": True}


# ───────────────────────── 화면 파일 ─────────────────────────
@app.get("/")
def index():
    return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"})


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "same-origin"
    if request.url.path.startswith("/api/") and request.url.path != "/api/seed":
        response.headers["Cache-Control"] = "no-store"
    elif request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response
