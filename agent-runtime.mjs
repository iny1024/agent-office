/**
 * Agent Runtime - Process manager for agent tasks.
 * Shared by both vite.config.ts (dev) and server.mjs (prod).
 *
 * 두뇌 교체 (gemini-brain): 원래는 `claude -p` (Claude Code CLI, 유료 구독
 * 필요)를 자식 프로세스로 띄워서 에이전트를 돌렸지만, 지금은 Gemini 무료
 * API를 쓰는 gemini-brain.mjs로 일을 넘긴다. 공개 인터페이스
 * (registerAgent / dispatchTask / cancelTask / getAgentStatus /
 * getAllAgentStatuses / startTaskQueue / shutdownAll / setProjectRoot)는
 * 그대로라서 vite.config.ts나 server.mjs는 손댈 필요가 없다.
 *
 * 참고: API 방식은 텍스트로만 답한다. Claude Code처럼 노트북 파일을 직접
 * 고치거나 명령을 실행할 수는 없고, 결과물은 텍스트로 작업 결과에 저장된다.
 */
import { runBrainTask, setBrainProjectRoot } from './gemini-brain.mjs'

const MAX_RESULT_LEN = 2000
let projectRoot = process.cwd()

/**
 * Set the project root directory (used as default cwd for agent tasks).
 * @param {string} dir
 */
export function setProjectRoot(dir) {
  projectRoot = dir
  setBrainProjectRoot(dir)
}

/** @type {Map<string, { agentId: string, name: string, role: string, systemPrompt: string, runtimeConfig: Record<string, unknown>, currentTask: { assignmentId: string, controller: AbortController } | null }>} */
const registry = new Map()

/** @type {ReturnType<typeof setInterval> | null} */
let queueTimer = null

/**
 * Register an agent in the runtime registry.
 * @param {string} agentId
 * @param {string} name
 * @param {string} role
 * @param {string} [systemPrompt]
 * @param {Record<string, unknown>} [runtimeConfig]
 */
export function registerAgent(agentId, name, role, systemPrompt = '', runtimeConfig = {}) {
  if (registry.has(agentId)) {
    // Update systemPrompt and runtimeConfig if agent already registered
    const existing = registry.get(agentId)
    if (existing) {
      if (systemPrompt) existing.systemPrompt = systemPrompt
      existing.runtimeConfig = runtimeConfig
    }
    return
  }
  registry.set(agentId, { agentId, name, role, systemPrompt, runtimeConfig, currentTask: null })
  console.log(`[agent-runtime] Registered agent: ${agentId} (${name})`)
}

/**
 * Unregister an agent and abort any in-flight task.
 * @param {string} agentId
 */
export function unregisterAgent(agentId) {
  const entry = registry.get(agentId)
  if (!entry) return
  if (entry.currentTask) {
    try {
      entry.currentTask.controller.abort()
    } catch { /* already finished */ }
    console.log(`[agent-runtime] Aborted running task for agent: ${agentId}`)
  }
  registry.delete(agentId)
  console.log(`[agent-runtime] Unregistered agent: ${agentId}`)
}

/**
 * Dispatch a task to an agent via the Gemini brain (gemini-brain.mjs).
 * @param {string} agentId
 * @param {{ id: string, taskTitle: string, taskBrief: string }} assignment
 * @param {{ onStart: (id: string) => void|Promise<void>, onComplete: (id: string, result: string) => void|Promise<void>, onError: (id: string, error: string) => void|Promise<void> }} callbacks
 * @returns {boolean} true if dispatch started, false if agent busy/unregistered
 */
export function dispatchTask(agentId, assignment, callbacks) {
  const entry = registry.get(agentId)
  if (!entry) {
    console.warn(`[agent-runtime] Cannot dispatch - agent ${agentId} not registered`)
    return false
  }
  if (entry.currentTask) {
    console.warn(`[agent-runtime] Cannot dispatch - agent ${agentId} is busy with ${entry.currentTask.assignmentId}`)
    return false
  }

  const timeoutMs = (entry.runtimeConfig.timeoutSec || 300) * 1000
  const controller = new AbortController()
  entry.currentTask = { assignmentId: assignment.id, controller }

  console.log(`[agent-runtime] Dispatching task "${assignment.taskTitle}" to ${agentId}`)

  // Notify start
  Promise.resolve(callbacks.onStart(assignment.id)).catch(err =>
    console.error(`[agent-runtime] onStart callback error:`, err)
  )

  runBrainTask({
    agentId,
    agentName: entry.name,
    agentRole: entry.role,
    systemPrompt: entry.systemPrompt,
    assignment,
    timeoutMs,
    signal: controller.signal,
    onChunk: callbacks.onOutput
      ? (chunk) => Promise.resolve(callbacks.onOutput(assignment.id, chunk)).catch(() => {})
      : undefined,
  })
    .then((resultText) => {
      if (entry.currentTask?.assignmentId === assignment.id) entry.currentTask = null
      let result = typeof resultText === 'string' ? resultText : String(resultText ?? '')
      // Truncate to max length
      if (result.length > MAX_RESULT_LEN) {
        result = result.slice(0, MAX_RESULT_LEN - 3) + '...'
      }
      console.log(`[agent-runtime] Task "${assignment.taskTitle}" completed by ${agentId}`)
      return Promise.resolve(callbacks.onComplete(assignment.id, result)).catch(err =>
        console.error(`[agent-runtime] onComplete callback error:`, err)
      )
    })
    .catch((err) => {
      if (entry.currentTask?.assignmentId === assignment.id) entry.currentTask = null
      const errorMsg = err?.name === 'AbortError' ? 'Task cancelled' : String(err?.message || err || 'Unknown error')
      console.error(`[agent-runtime] Task "${assignment.taskTitle}" failed for ${agentId}: ${errorMsg}`)
      return Promise.resolve(callbacks.onError(assignment.id, errorMsg.slice(0, 500))).catch(cbErr =>
        console.error(`[agent-runtime] onError callback error:`, cbErr)
      )
    })

  return true
}

/**
 * Get the runtime status of a single agent.
 * @param {string} agentId
 * @returns {'idle' | 'busy' | 'unregistered'}
 */
export function getAgentStatus(agentId) {
  const entry = registry.get(agentId)
  if (!entry) return 'unregistered'
  return entry.currentTask ? 'busy' : 'idle'
}

/**
 * Get runtime statuses for all registered agents.
 * @returns {Array<{ agentId: string, registered: boolean, busy: boolean, currentAssignmentId: string | null }>}
 */
export function getAllAgentStatuses() {
  const statuses = []
  for (const [agentId, entry] of registry) {
    statuses.push({
      agentId,
      registered: true,
      busy: !!entry.currentTask,
      currentAssignmentId: entry.currentTask?.assignmentId ?? null,
    })
  }
  return statuses
}

/**
 * Start the task queue processor.
 * @param {number} intervalMs
 * @param {() => Array<{ id: string, targetAgentId: string, taskTitle: string, taskBrief: string, routingTarget: string }>} getQueuedTasks
 * @param {(assignment: object) => void} dispatchFn
 */
export function startTaskQueue(intervalMs, getQueuedTasks, dispatchFn) {
  if (queueTimer) clearInterval(queueTimer)
  queueTimer = setInterval(() => {
    try {
      const queued = getQueuedTasks()
      for (const assignment of queued) {
        const status = getAgentStatus(assignment.targetAgentId)
        if (status === 'idle') {
          dispatchFn(assignment)
        }
      }
    } catch (err) {
      console.error('[agent-runtime] Queue processor error:', err)
    }
  }, intervalMs)
  console.log(`[agent-runtime] Task queue processor started (${intervalMs}ms interval)`)
}

/**
 * Cancel a running task for an agent.
 * @param {string} agentId
 * @returns {string | null} The cancelled assignmentId, or null if not busy
 */
export function cancelTask(agentId) {
  const entry = registry.get(agentId)
  if (!entry || !entry.currentTask) return null
  const assignmentId = entry.currentTask.assignmentId
  try {
    entry.currentTask.controller.abort()
  } catch { /* already finished */ }
  entry.currentTask = null
  console.log(`[agent-runtime] Cancelled task ${assignmentId} for agent ${agentId}`)
  return assignmentId
}

/**
 * Abort all running tasks and stop the queue.
 */
export function shutdownAll() {
  if (queueTimer) {
    clearInterval(queueTimer)
    queueTimer = null
  }
  for (const [agentId, entry] of registry) {
    if (entry.currentTask) {
      try {
        entry.currentTask.controller.abort()
      } catch { /* already finished */ }
      console.log(`[agent-runtime] Aborted task for ${agentId} during shutdown`)
    }
  }
  registry.clear()
  console.log('[agent-runtime] Shutdown complete')
}
