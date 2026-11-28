# Gemini Brain — 노트북 사무실 두뇌 교체 메모

> 브랜치: `gemini-brain` / 작성일: 2026-11-28
> 이 문서는 코드와 함께 가는 메모다. 실행 전 숫자(한도·가격)는 AI Studio에서 재확인할 것.

## 바꾼 것

| 파일 | 내용 |
|---|---|
| `gemini-brain.mjs` (새 파일) | Gemini Developer API + DeepSeek API 호출 모듈. 역할별 라우팅, 일일 카운터, 429 재시도·한도 안내 포함 |
| `agent-runtime.mjs` | `claude -p` 자식 프로세스 실행을 버리고 `gemini-brain.mjs`로 일을 넘김. 공개 함수 이름·동작(콜백, busy 관리, 취소)은 그대로 |
| `.env.example` | `GEMINI_API_KEY` / `DEEPSEEK_API_KEY` 자리 추가 (값 비워둠) |
| `GEMINI-BRAIN.md` (이 파일) | 설명·주의점·테스트 방법 |

`vite.config.ts`, `server.mjs`는 손대지 않았다. 두 파일 모두 `agent-runtime.mjs`에서
같은 함수 이름으로 일을 부르기 때문에, 두뇌만 갈아끼우면 개발(`npm run dev`)과
운영(`node server.mjs`)이 둘 다 Gemini로 돈다.

## 역할별 라우팅

| 직원 | 가는 곳 | 모델 | 하루 한도 (무료, 2026-11-28 기준) |
|---|---|---|---|
| mu (뮤, 비서) | Gemini | `gemini-3.5-flash-lite` | 500회 |
| gemini (제미니, 개발) | Gemini | `gemini-3.8-flash` → 한도 닿으면 `gemini-3.5-flash-lite`로 자동 폴백 | 20회 |
| deepseek (딥, 검수) | `DEEPSEEK_API_KEY`가 있으면 DeepSeek API(`deepseek-chat`), 없으면 Gemini `gemini-3.5-flash-lite` + 검수자 시스템 프롬프트 | DeepSeek는 종량제(극저가) |

- 검수 담당은 **리뷰어 전용 시스템 프롬프트**로 돌아간다. 만든 AI와 다른
  계열이 검수해야 맹점이 안 남기 때문이다. `DEEPSEEK_API_KEY`만 `.env`에
  추가하면 검수 담당이 자동으로 DeepSeek API로 바뀐다 (코드 변경 불필요).
- 모델은 환경변수로 바꿀 수 있다: `GEMINI_MODEL_SECRETARY`,
  `GEMINI_MODEL_DEV`, `GEMINI_MODEL_REVIEWER`.
- 하루 한도도 환경변수로 바꿀 수 있다: `GEMINI_DAILY_LIMIT_LITE`(기본 500),
  `GEMINI_DAILY_LIMIT_FLASH`(기본 20). 단, 실제 한도는 프로젝트마다 다르고
  수시로 바뀌니 AI Studio의 숫자가 맞다.

## 한도·429 동작

- 모델별 일일 호출 카운터는 `state/gemini-usage.json`에 저장된다
  (`state/`는 gitignore라 커밋되지 않는다). 날짜는 태평양 시간 기준
  (무료 한도가 자정 Pacific에 리셋).
- 한도에 닿기 전에 호출을 막고, 작업은 실패로 기록되며 이런 안내가 뜬다:
  "Gemini 무료 한도를 다 썼어요… 한도는 매일 자정(Pacific 기준)에 리셋돼요."
- 분당 한도(429)는 10초 기다렸다가 1회만 재시도하고, 그래도 429면 한도
  소진으로 처리한다.

## API 키

- 키는 **서버에서만** 쓴다. 브라우저 코드에는 키를 넣지 않는다.
- 읽는 순서: 환경변수 → 프로젝트 루트의 `.env` 파일
  (Vite dev 서버는 `.env`를 자동 로딩하지만 `node server.mjs`는 안 읽기
  때문에 폴백 파서를 넣어뒀다).
- 키는 헤더(`x-goog-api-key` / `Authorization: Bearer`)로만 보내고,
  URL 쿼리에는 넣지 않는다. 로그에도 키를 찍지 않는다.
- `.env`는 `.gitignore`에 이미 들어 있다. **키를 채팅·메일·커밋에 붙여넣지 말 것.**

## 보안 원칙 (회사 기밀)

- 무료 API는 입력 데이터를 학습에 쓰거나 해외 서버에 저장할 수 있다.
- **DM 로그, Recipe 원문, 설비명·수치, 고객사(삼성) 관련 내용은 외부 API에
  그대로 넣지 않는 것이 원칙이다.** 넣어야 하면 식별 정보와 수치를 지우고
  일반화해서 보낸다.
- 이 원칙은 `gemini-brain.mjs` 상단 주석에도 적혀 있다.

## 정직한 한계

- **API 방식은 텍스트로만 답한다.** Claude Code처럼 노트북 파일을 직접
  고치거나 명령을 실행할 수는 없다. 개발 결과물은 코드 텍스트로 작업 결과에
  저장되고, 사람이 확인한 뒤 적용해야 한다.
- 하루에 큰 작업은 2~3개가 한계다 (flash 20회 + flash-lite 500회).
  에이전트 한 작업이 여러 번 호출을 먹을 수 있다.
- 코드가 노트북에서 실제로 돌아가는지는 아직 확인 전이다.
  아래 테스트를 노트북에서 직접 해봐야 한다.

## 로컬에서 할 일

```powershell
cd $env:USERPROFILE\Desktop\ai-office
git fetch origin
git checkout gemini-brain
git pull origin gemini-brain
# npm install은 필요 없음 (새 의존성 없음 — fetch만으로 동작)
# .env에 GEMINI_API_KEY가 이미 있으면 그대로. 없으면 넣어주세요.
# 서버가 켜져 있으면 Ctrl+C로 끄고 다시 켜기:
npm run dev
```

## 테스트 방법

1. 브라우저에서 http://localhost:4173 열기 (검은 창이 켜져 있어야 함).
2. 뮤에게 간단한 일 시키기: 예를 들어 채팅이나 작업 배정으로
   "오늘 할 일 3가지를 짧게 정리해줘"라고 보내기.
3. 잠시 뒤 작업 결과가 뜨는지 확인. 답이 오면 두뇌 교체 성공.
4. 제미니에게 "버튼 하나 있는 간단한 HTML 페이지를 만들어줘"를 시켜보기.
   코드 텍스트가 결과로 오면 성공 (파일이 직접 생기지는 않는다 — 텍스트다).
5. 검수 테스트: 제미니 결과물을 딥에게 "이 코드 검토해줘"로 넘겨보기.
6. 검은 창(터미널)에서 `[gemini-brain] ... 호출` 로그가 보이는지 확인.
   `[gemini-brain] ... 일일 한도 소진`이 뜨면 오늘 한도가 찬 것이다.

## 문제 해결

| 증상 | 원인·대처 |
|---|---|
| `GEMINI_API_KEY가 설정되지 않았어요` | `.env`에 키가 없거나 서버를 재시작 안 함. 키 넣고 `npm run dev` 다시 켜기 |
| `Gemini API 오류 404/400: 모델을 쓸 수 없어요` | 해당 모델이 내 프로젝트 무료 티어에 없음. AI Studio에서 모델·한도 확인. `.env`에 `GEMINI_MODEL_DEV=gemini-3.5-flash-lite`처럼 바꿔서 우회 가능 |
| `무료 한도를 다 썼어요` | 오늘 한도 소진. 내일 자정(Pacific) 이후 재시도. flash-lite 위주로 쓰면 덜 닿음 |
| 답이 안 오고 작업이 `blocked`로 뜸 | 검은 창 로그 확인. 네트워크·키·한도 중 하나. 로그 문구를 그대로 뮤에게 보내면 됨 |
