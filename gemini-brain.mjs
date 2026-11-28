/**
 * Gemini Brain — Agent Office의 두뇌를 Gemini Developer API로 교체한 모듈.
 *
 * 원래 agent-runtime.mjs는 `claude -p` (Claude Code CLI, 유료 구독 필요)를
 * 자식 프로세스로 띄워서 에이전트를 돌렸다. 이 모듈은 그 자리를 Gemini 무료
 * API로 대체한다. agent-runtime.mjs의 공개 인터페이스(dispatchTask 등)는
 * 그대로라서 vite.config.ts(개발)나 server.mjs(운영) 쪽은 손댈 필요가 없다.
 *
 * ── 보안 / 기밀 주의 ──────────────────────────────────────────────
 * - API 키는 환경변수(GEMINI_API_KEY / DEEPSEEK_API_KEY)로만 읽는다.
 *   키 값을 코드·로그·커밋에 절대 적지 않는다. 키는 서버에서만 쓰고,
 *   브라우저로 나가는 코드에는 절대 넣지 않는다.
 * - 무료 API는 입력 데이터를 학습에 쓰거나 해외 서버에 저장할 수 있다.
 *   회사 기밀(DM 로그, Recipe 원문, 설비명·수치, 고객사 관련 내용)은
 *   외부 API에 그대로 넣지 않는 것이 원칙이다. 넣어야 하면 식별 정보와
 *   수치를 지우고 일반화해서 보낸다.
 * - API 키는 헤더(x-goog-api-key / Authorization)로만 보내고, URL 쿼리에는
 *   넣지 않는다 (로그에 남지 않게).
 *
 * ── 무료 한도 (2026-11-28 확인, 프로젝트마다 다르고 수시로 바뀜) ──
 * - gemini-3.5-flash-lite: 분당 15회 / 하루 500회 — 기본 일꾼
 * - gemini-3.8-flash:      분당 5회  / 하루 20회  — 아껴 씀
 * - 한도는 프로젝트 기준(키를 여러 개 만들어도 안 늘어남), 매일 자정
 *   Pacific 기준 리셋. 정확한 한도는 AI Studio에서 확인한다.
 * - 이 모듈은 모델별 일일 호출 카운터를 state/gemini-usage.json에 저장해
 *   한도를 넘기기 전에 막고, 429가 뜨면 1회 재시도 후 한도 소진 안내를
 *   돌려준다.
 *
 * ── 역할별 라우팅 ────────────────────────────────────────────────
 * - mu (비서):      flash-lite — 지시 정리·작업 분해·보고
 * - gemini (개발):   flash — 코드 생성. flash 한도가 닿으면 flash-lite로
 *                    자동 폴백 (일단 돌아가게 하는 것이 우선)
 * - deepseek (검수): DEEPSEEK_API_KEY가 있으면 DeepSeek API
 *                    (deepseek-chat)로, 없으면 flash-lite + 검수자
 *                    시스템 프롬프트로 동작
 *
 * ── 정직한 한계 ──────────────────────────────────────────────────
 * - API 방식은 텍스트로만 답한다. Claude Code처럼 노트북 파일을 직접
 *   고치거나 명령을 실행할 수는 없다. 개발 결과물은 코드 텍스트로
 *   작업 결과에 저장되고, 사람이 확인한 뒤 적용해야 한다.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// ── 모델 ──────────────────────────────────────────────────────────
// 2.5 계열은 신규 프로젝트에서 접근이 제한되고 2026-12-01부터 자동
// 라우팅되므로 쓰지 않는다. 새 프로젝트 기준 무료 모델은 아래 둘이다.
export const MODELS = {
  LITE: 'gemini-3.5-flash-lite',
  FLASH: 'gemini-3.8-flash',
}

const DEFAULT_DAILY_LIMIT = {
  [MODELS.LITE]: 500,
  [MODELS.FLASH]: 20,
}

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta'
const DEEPSEEK_API_URL = 'https://api.deepseek.com/v1/chat/completions'
const DEEPSEEK_MODEL = 'deepseek-chat'

// ── 역할별 기본 시스템 프롬프트 (에이전트에 systemPrompt가 없을 때만 사용) ──
const ROLE_PROMPTS = {
  secretary: [
    '너는 사무실 비서 "뮤"야.',
    '사장(이동인)의 지시를 정리하고, 작업을 작게 나누고, 담당을 정하고,',
    '결과를 모아 보고하는 게 일이야.',
    '답은 간결하고 실용적으로, 한국어로 해.',
    '모르는 건 모른다고 하고, 숫자나 사실은 지어내지 마.',
  ].join('\n'),
  developer: [
    '너는 풀스택 개발자 "제미니"야.',
    '프로그램과 웹페이지 코드를 만들고 고치는 게 일이야.',
    '답에는 실행 가능한 코드를 그대로 넣어줘. 코드는 코드 블록 안에,',
    '설명은 짧게. 파일 구조가 필요하면 경로와 함께 알려줘.',
    '너는 지금 텍스트로만 답할 수 있고 노트북 파일을 직접 고치거나',
    '명령을 실행할 수는 없어. 그래서 결과물은 텍스트로 온전히 전달돼야 해.',
  ].join('\n'),
  reviewer: [
    '너는 코드 검수자 "딥"이야.',
    '다른 에이전트가 만든 코드를 검토하는 게 일이야.',
    '칭찬보다 결함을 찾는 게 우선이야.',
    '버그, 보안 문제, 엣지 케이스, 성능 문제를 구체적으로 지적하고,',
    '각 항목마다 어디가 문제인지와 어떻게 고치면 되는지 적어줘.',
    '문제가 없어도 "문제 없음" 한 줄로 끝내지 말고, 확인한 항목을 짧게 나열해줘.',
    '한국어로 답해줘.',
  ].join('\n'),
}

// 에이전트 ID별 라우팅. 모르는 ID는 비서와 같은 가벼운 모델로 간다.
function routeFor(agentId) {
  switch (agentId) {
    case 'mu':
      return { kind: 'secretary', provider: 'gemini', model: MODELS.LITE }
    case 'gemini':
      return { kind: 'developer', provider: 'gemini', model: MODELS.FLASH, fallbackModel: MODELS.LITE }
    case 'deepseek':
      return { kind: 'reviewer', provider: 'deepseek', model: DEEPSEEK_MODEL }
    default:
      return { kind: 'secretary', provider: 'gemini', model: MODELS.LITE }
  }
}

// ── 프로젝트 루트 / 상태 디렉터리 ─────────────────────────────────
let projectRoot = __dirname

export function setBrainProjectRoot(dir) {
  if (dir) projectRoot = dir
}

function stateDir() {
  return process.env.OFFICE_STATE_DIR || path.join(projectRoot, 'state')
}

// ── .env 읽기 (Vite는 dev에서 .env를 자동으로 읽지만, `node server.mjs`
//    로 띄우는 운영 서버는 안 읽기 때문에 직접 파싱하는 폴백을 둔다.
//    값은 메모리에만 두고, 어디에도 출력하지 않는다.) ─────────────
let envCache = null

function readEnvFile() {
  if (envCache) return envCache
  envCache = {}
  try {
    const envPath = path.join(projectRoot, '.env')
    const raw = fs.readFileSync(envPath, 'utf-8')
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = trimmed.indexOf('=')
      if (eq === -1) continue
      const key = trimmed.slice(0, eq).trim()
      let value = trimmed.slice(eq + 1).trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      if (!(key in envCache)) envCache[key] = value
    }
  } catch {
    // .env가 없어도 됨 (환경변수로 키를 준 경우)
  }
  return envCache
}

function getApiKey(name) {
  if (process.env[name]) return process.env[name]
  return readEnvFile()[name] || ''
}

function getEnv(name, fallback) {
  if (process.env[name]) return process.env[name]
  const fromFile = readEnvFile()[name]
  return fromFile || fallback
}

// ── 일일 호출 카운터 (state/gemini-usage.json, state/는 gitignore됨) ──
// 날짜는 태평양 시간 기준 (무료 한도가 자정 Pacific에 리셋되므로).
function pacificDateString() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
}

function usageFilePath() {
  return path.join(stateDir(), 'gemini-usage.json')
}

function loadUsage() {
  const today = pacificDateString()
  try {
    const data = JSON.parse(fs.readFileSync(usageFilePath(), 'utf-8'))
    if (data.date === today) return data
  } catch {
    // 파일이 없거나 깨졌으면 새로 시작
  }
  return { date: today, counts: {} }
}

function saveUsage(usage) {
  try {
    fs.mkdirSync(stateDir(), { recursive: true })
    fs.writeFileSync(usageFilePath(), JSON.stringify(usage, null, 2))
  } catch (err) {
    console.warn('[gemini-brain] Failed to save usage counter:', err.message)
  }
}

function dailyLimitFor(model) {
  if (model === MODELS.LITE) return Number(getEnv('GEMINI_DAILY_LIMIT_LITE', DEFAULT_DAILY_LIMIT[MODELS.LITE])) || 500
  if (model === MODELS.FLASH) return Number(getEnv('GEMINI_DAILY_LIMIT_FLASH', DEFAULT_DAILY_LIMIT[MODELS.FLASH])) || 20
  return Infinity // DeepSeek 등: 카운터만 기록하고 상한은 두지 않음
}

function countFor(model) {
  return loadUsage().counts[model] || 0
}

function incrementCount(model) {
  const usage = loadUsage()
  usage.counts[model] = (usage.counts[model] || 0) + 1
  saveUsage(usage)
  return usage.counts[model]
}

function hasQuotaLeft(model) {
  return countFor(model) < dailyLimitFor(model)
}

export function getUsageSummary() {
  const usage = loadUsage()
  const out = {}
  for (const model of [MODELS.LITE, MODELS.FLASH, DEEPSEEK_MODEL]) {
    out[model] = { used: usage.counts[model] || 0, limit: dailyLimitFor(model) }
  }
  return { datePacific: usage.date, models: out }
}

// ── 에러 ──────────────────────────────────────────────────────────
export class QuotaExhaustedError extends Error {
  constructor(model) {
    super(
      `Gemini 무료 한도를 다 썼어요 (${model} 기준). ` +
        '오늘은 더 이상 호출할 수 없어요. ' +
        '한도는 매일 자정(Pacific 기준)에 리셋돼요. ' +
        '급하면 내일 다시 시도해 주세요.',
    )
    this.name = 'QuotaExhaustedError'
    this.model = model
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ── Gemini API 호출 (REST + fetch, SDK 불필요) ─────────────────────
async function callGemini({ model, systemPrompt, userText, timeoutMs, signal, onChunk }) {
  const apiKey = getApiKey('GEMINI_API_KEY')
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY가 설정되지 않았어요. .env 파일에 GEMINI_API_KEY를 넣어주세요.')
  }

  const url = `${GEMINI_API_BASE}/models/${model}:streamGenerateContent`
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts: [{ text: userText }] }],
    generationConfig: { temperature: 0.5, maxOutputTokens: 4096 },
  })

  // 429(분당 한도)는 잠깐 기다렸다가 1회만 재시도한다.
  let last429 = null
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      console.log(`[gemini-brain] 429 재시도 대기 중... (${model})`)
      await sleep(10_000)
    }
    incrementCount(model)
    let res
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body,
        signal: timeoutMs
          ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
          : signal,
      })
    } catch (err) {
      if (err.name === 'AbortError') throw err
      throw new Error(`Gemini API 연결 실패: ${err.message}`)
    }

    if (res.status === 429) {
      last429 = await res.text().catch(() => '')
      continue
    }
    if (!res.ok) {
      const errorText = await res.text().catch(() => '')
      if (res.status === 404 || res.status === 400) {
        throw new Error(
          `Gemini API 오류 ${res.status} (${model}): 모델을 쓸 수 없어요. ` +
            'AI Studio에서 해당 모델이 무료 티어에 있는지 확인해 주세요. ' +
            errorText.slice(0, 200),
        )
      }
      throw new Error(`Gemini API 오류 ${res.status}: ${errorText.slice(0, 200)}`)
    }

    // 스트리밍(SSE) 응답 파싱
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let fullText = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const jsonText = trimmed.slice(5).trim()
        if (!jsonText) continue
        try {
          const chunk = JSON.parse(jsonText)
          const parts = chunk.candidates?.[0]?.content?.parts || []
          for (const part of parts) {
            if (part.text) {
              fullText += part.text
              if (onChunk) await onChunk(part.text)
            }
          }
        } catch {
          // 불완전한 JSON 청크는 무시
        }
      }
    }
    return fullText
  }

  // 429가 두 번 연속이면 한도 소진으로 본다.
  console.warn(`[gemini-brain] 429 지속 (${model}): ${String(last429).slice(0, 200)}`)
  throw new QuotaExhaustedError(model)
}

// ── DeepSeek API 호출 (OpenAI 호환 형식, 스트리밍 없이 한 번에) ──
async function callDeepSeek({ systemPrompt, userText, timeoutMs, signal, onChunk }) {
  const apiKey = getApiKey('DEEPSEEK_API_KEY')
  if (!apiKey) return null // 키가 없으면 호출하지 않음 (Gemini로 폴백)

  const res = await fetch(DEEPSEEK_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: DEEPSEEK_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userText },
      ],
      temperature: 0.5,
    }),
    signal: timeoutMs ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : signal,
  })
  incrementCount(DEEPSEEK_MODEL)

  if (res.status === 429) {
    throw new Error('DeepSeek API 한도(429)에 닿았어요. 잠시 뒤 다시 시도해 주세요.')
  }
  if (!res.ok) {
    const errorText = await res.text().catch(() => '')
    throw new Error(`DeepSeek API 오류 ${res.status}: ${errorText.slice(0, 200)}`)
  }
  const data = await res.json()
  const text = data.choices?.[0]?.message?.content || ''
  if (onChunk && text) await onChunk(text)
  return text
}

// ── 두뇌 실행 (agent-runtime.mjs의 dispatchTask가 호출) ───────────
// 반환: 모델이 만든 텍스트. 실패하면 예외를 던진다.
export async function runBrainTask({
  agentId,
  agentName,
  agentRole,
  systemPrompt,
  assignment,
  timeoutMs,
  signal,
  onChunk,
}) {
  const route = routeFor(agentId)
  const sysPrompt = systemPrompt || ROLE_PROMPTS[route.kind] || `You are ${agentName}, a ${agentRole}.`
  const userText =
    `Task: ${assignment.taskTitle}\n\n${assignment.taskBrief || ''}\n\nProvide your response directly.`

  // 검수 담당: DeepSeek 키가 있으면 DeepSeek API로, 없으면 Gemini로.
  if (route.provider === 'deepseek') {
    if (getApiKey('DEEPSEEK_API_KEY')) {
      console.log(`[gemini-brain] deepseek → DeepSeek API (${DEEPSEEK_MODEL})`)
      return callDeepSeek({ systemPrompt: sysPrompt, userText, timeoutMs, signal, onChunk })
    }
    console.log('[gemini-brain] deepseek → Gemini 폴백 (DEEPSEEK_API_KEY 없음)')
    return runGeminiWithQuota(route, sysPrompt, userText, timeoutMs, signal, onChunk)
  }

  return runGeminiWithQuota(route, sysPrompt, userText, timeoutMs, signal, onChunk)
}

async function runGeminiWithQuota(route, sysPrompt, userText, timeoutMs, signal, onChunk) {
  // 환경변수로 모델을 바꿀 수 있다 (기본값은 위 MODELS).
  const modelOverride =
    route.kind === 'developer'
      ? getEnv('GEMINI_MODEL_DEV', route.model)
      : route.kind === 'secretary'
        ? getEnv('GEMINI_MODEL_SECRETARY', route.model)
        : getEnv('GEMINI_MODEL_REVIEWER', route.model)
  const model = modelOverride || route.model

  if (!hasQuotaLeft(model)) {
    if (route.fallbackModel && hasQuotaLeft(route.fallbackModel)) {
      console.log(`[gemini-brain] ${model} 일일 한도 소진 → ${route.fallbackModel}로 폴백`)
      return callGemini({
        model: route.fallbackModel,
        systemPrompt: sysPrompt,
        userText,
        timeoutMs,
        signal,
        onChunk,
      })
    }
    throw new QuotaExhaustedError(model)
  }

  console.log(`[gemini-brain] ${model} 호출 (오늘 ${countFor(model) + 1}번째)`)
  return callGemini({ model, systemPrompt: sysPrompt, userText, timeoutMs, signal, onChunk })
}
