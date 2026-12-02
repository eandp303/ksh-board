# KSH 프로그램 보드

대한고혈압학회 학술대회(춘계·추계) 프로그램 구성, 연자 배정, 거절·대체 연자 관리, 연자 명단·발표 이력 관리용 웹 앱.

## 구성

```
ksh-board/
├── app/
│   └── main.py            서버 (FastAPI + SQLite): 로그인, 계정, 문서 저장, 백업
├── static/
│   ├── index.html         화면 틀 (로그인 화면 + 앱 화면)
│   ├── app.css            스타일
│   ├── client.js          서버 연결부: 로그인, 데이터 로드, 저장소, 계정 관리 창
│   └── app.js             화면 로직: 대시보드, 프로그램, 연자 명단, 변경 이력, 지난 학회
├── seed/
│   └── data.json          초기 데이터: 연자 명단·발표 이력, Hypertension Seoul 2026 프로그램
├── requirements.txt       파이썬 라이브러리
├── Dockerfile
├── docker-compose.yml     앱 + Caddy(HTTPS)
├── Caddyfile
├── .env.example           설정 예시 (.env 로 복사해 사용)
└── README.md
```

실행하면 `data/board.db` (SQLite 파일 하나)가 생깁니다. 모든 입력 내용이 여기에 저장됩니다.

## 1. 내 컴퓨터에서 먼저 실행해 보기

Python 3.10 이상이 필요합니다.

```bash
cd ksh-board
python3 -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\activate
pip install -r requirements.txt
ADMIN_PASSWORD='원하는비밀번호' uvicorn app.main:app --host 127.0.0.1 --port 8000
```

Windows PowerShell에서는 마지막 줄을 이렇게 입력합니다.

```powershell
$env:ADMIN_PASSWORD='원하는비밀번호'; uvicorn app.main:app --host 127.0.0.1 --port 8000
```

브라우저에서 http://127.0.0.1:8000 을 열고 `admin` / 위 비밀번호로 로그인합니다.
`ADMIN_PASSWORD`를 주지 않으면 임의 비밀번호가 만들어져 터미널에 한 번 출력됩니다.

## 2. 서버에 배포 (Docker, HTTPS)

준비물: Docker가 설치된 리눅스 서버, 이 서버를 가리키는 도메인, 80·443 포트 개방.

```bash
cd ksh-board
cp .env.example .env
nano .env                            # DOMAIN, ADMIN_PASSWORD 수정
docker compose up -d --build
docker compose logs -f app           # 정상 기동 확인 (Ctrl+C 로 빠져나옴)
```

`https://<DOMAIN>` 으로 접속합니다. 인증서는 Caddy가 자동으로 발급·갱신합니다.

이미 다른 웹서버(nginx 등)가 80/443을 쓰고 있으면 `docker-compose.yml`에서 `caddy` 서비스를 지우고,
`app` 서비스에 `ports: ["127.0.0.1:8000:8000"]` 를 넣은 뒤 기존 웹서버에서 그 주소로 프록시하세요.
HTTPS 없이 내부망에서만 쓸 때는 `COOKIE_SECURE: "1"` 줄도 지워야 로그인이 됩니다.

갱신(코드 교체 후): `docker compose up -d --build`
중지: `docker compose down` (데이터는 `data/`에 남습니다)

## 3. 처음 할 일

1. `admin`으로 로그인 → 오른쪽 위 이름 버튼 → 비밀번호 변경.
2. 같은 창의 **계정 추가**에서 사무국 계정을 만듭니다 (권한: 사무국).
3. **지난 학회** 탭 → **+ 새 학회 만들기** 로 다음 학회를 만듭니다.

## 권한

| | 학술이사(admin) | 사무국(staff) |
|---|---|---|
| 새 학회 만들기, 세션·강의 추가, 시간 변경, 연자 배정 | ○ | ○ |
| 연자 명단 추가·수정, 이력 입력 | ○ | ○ |
| 거절 입력 | ○ | ○ |
| 대체 후보 추천·확인 전달 | ○ | — |
| 후보 문의·수락·거절 표시 | — | ○ |
| 세션 삭제, 학회 종료·다시 열기 | ○ | — (서버에서도 거절) |
| 계정 관리, 전체 백업 | ○ | — (서버에서도 거절) |

대체 후보 추천/수락 표시의 구분은 화면에서만 나뉩니다. 세션 삭제, 학회 종료, 계정 관리, 백업은 서버에서도 막습니다.

## 저장 방식과 동시 작업

- 학회 하나가 문서 하나(`meetings/<id>`), 연자 명단 수정분이 문서 하나(`program/edits`)로 저장됩니다.
- 화면은 4초마다 서버의 변경을 가져옵니다.
- 두 사람이 **같은 학회를 거의 동시에** 고치면, 나중에 저장한 쪽은 "다른 사람이 방금 같은 내용을 수정했습니다"라는
  안내와 함께 최신 상태로 바뀌고, 그 한 번의 수정만 다시 하면 됩니다. 먼저 저장한 내용이 덮어써지지 않습니다.
- 저장할 때마다 이전 판이 문서당 50개까지 서버에 남습니다 (`/api/history?path=meetings/<id>`, 관리자).

## 백업

- 화면: 관리자 계정 → 이름 버튼 → **전체 데이터 백업 (JSON)**.
- 서버: `data/board.db` 파일을 복사해 두면 됩니다. 예) `cp data/board.db backup/board-$(date +%F).db`

## 초기 데이터(seed/data.json)

2026년 9월 기준으로 정리한 자료입니다: 연자 약 900명(소속, 전공, 직책·위원회, Winter School, 평의원, 원로),
2022–2025 추계 / 2024–2026 춘계 / 연구회 심포지엄 / 연수강좌 발표 이력, Hypertension Seoul 2026 프로그램(9월 7일자),
2026 추계 거절리스트. 연락처·주민번호·면허번호는 들어 있지 않습니다.
이 파일은 로그인한 사용자에게만 전달됩니다. 파일을 바꾼 뒤에는 서버를 다시 시작하세요.

## AI 추천

이 서버에는 AI 호출이 들어 있지 않습니다. 대시보드의 **✦ Claude 요청문** 버튼이 슬롯 정보와 후보 풀을 담은 요청문을
만들어 주므로, 복사해 Claude 대화에 붙여 넣어 추천을 받으면 됩니다.

## 환경변수

| 이름 | 기본값 | 설명 |
|---|---|---|
| `DATA_DIR` | `./data` | DB 파일 위치 |
| `SEED_FILE` | `./seed/data.json` | 초기 데이터 |
| `ADMIN_USER` / `ADMIN_PASSWORD` / `ADMIN_NAME` | `admin` / (임의 생성) / `학술이사` | 최초 관리자. 관리자 계정이 없을 때만 사용 |
| `COOKIE_SECURE` | `0` | `1`이면 HTTPS에서만 로그인 쿠키 전송 |
