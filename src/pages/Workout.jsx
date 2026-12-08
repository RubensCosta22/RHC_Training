import { isRunningWorkout } from '../domain/workoutTypes'
import { ArrowLeft, ChevronDown, ChevronUp, CloudOff, Save } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import Button from '../components/ui/Button'
import ExerciseCard from '../components/ExerciseCard'
import RunningSessionPanel from '../components/RunningSessionPanel'
import SmartExecutionPanel from '../components/SmartExecutionPanel'
import { classifyWorkoutDraftCompatibility, mapDraftExerciseValues } from '../domain/workoutDraftCompatibility'
import { supabase } from '../lib/supabaseClient'
import { calculatePaceSecondsPerKm, formatDuration, getElapsedSeconds, pauseTimer, resetTimer, startTimer } from '../lib/runningSession'
import { getProfile } from '../services/profileService'
import { getWorkoutPlan } from '../services/planService'
import { buildProgramExposurePayloads } from '../services/programExecutionService'
import { saveWorkoutSessionV2 } from '../services/workoutCompletionV2Service'
import {
  createWorkoutDraftIdentity,
  isWorkoutDraftExpired,
  loadLocalWorkoutDraft,
  purgeExpiredWorkoutDrafts,
  removeLocalWorkoutDraft,
  saveLocalWorkoutDraft
} from '../services/workoutDraftLocalService'
import {
  getLatestRemoteWorkoutDraft,
  isWorkoutDraftConsumed,
  remoteRecordToWorkoutDraft,
  removeRemoteWorkoutDraft
} from '../services/workoutDraftService'
import { getExerciseRecords } from '../services/workoutService'
import { addPendingWorkout, isOnline } from '../utils/storage'
import { friendlyError, LIMITS, sanitizeText } from '../utils/validation'
import { toLocalDateKey } from '../utils/date'

const today = () => toLocalDateKey()
const workoutEffortOptions = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
const effortNote = (effort) => `Esforço do treino: ${effort}/10`
const effortNoteSeparator = ' · '
const notesLimitWithEffort = LIMITS.notes - effortNote(10).length - effortNoteSeparator.length
const emptyRunning = () => ({ mode: 'manual', distanceMeters: 0, durationSeconds: 0, averagePaceSecondsPerKm: null, timer: resetTimer(), gpsStatus: 'idle', status: 'idle' })
const activeWorkoutTimer = (savedTimer) => {
  const safeTimer = savedTimer?.status === 'running' && !Number.isFinite(Date.parse(savedTimer.startedAt || ''))
    ? resetTimer()
    : (savedTimer || resetTimer())
  return startTimer(safeTimer)
}

function resolveExerciseRecord(exercise, selectedName, records) {
  const exact = records[selectedName]
  if (exact && Number(exact.last_weight || 0) > 0) return { ...exact, matched_name: selectedName, exact_match: true }
  // Different machines and variations must never inherit each other's loads.
  return null
}

function buildInitialExerciseValues(workout) {
  const initial = {}
  workout.exercises.forEach((exercise) => {
    initial[exercise.id] = {
      weight: exercise.startingLoad ?? '', actualReps: '', setReps: Array(Number(exercise.sets || 0)).fill(''), rpe: '',
      progressionAccepted: null, notes: '', completed: false,
      completedSets: Array(Number(exercise.sets || 0)).fill(false), difficulty: 'normal',
      selectedName: exercise.name, expanded: true, detailsOpen: false, restTimerKey: null
    }
  })
  return initial
}

function createPlanFingerprint(workout, type) {
  return [type, ...(workout.exercises || []).map((item) => `${item.programExerciseId || item.id}:${item.name}:${item.sets}`)].join('|').slice(0, 160)
}

function mergeDraftExercises(workout, saved = {}) {
  const initial = buildInitialExerciseValues(workout)
  const { mapped, unapplied } = mapDraftExerciseValues(workout, saved)
  for (const exercise of workout.exercises) {
    const candidate = mapped[exercise.id]
    if (!candidate) continue
    initial[exercise.id] = { ...initial[exercise.id], ...candidate, originalName: exercise.name }
  }
  return { values: initial, unapplied }
}

function isRemoteNewer(localDraft, remoteDraft) {
  if (!remoteDraft) return false
  if (!localDraft) return true
  if (remoteDraft.draftId !== localDraft.draftId) return true
  const localVersion = Number(localDraft.remoteVersion || localDraft.version || 0)
  if (Number(remoteDraft.version || 0) > localVersion) return true
  return Date.parse(remoteDraft.updatedAt || '') > Date.parse(localDraft.updatedAt || '')
}

export default function Workout() {
  const { profileId, type } = useParams()
  return <WorkoutSession key={`${profileId}:${type}`} profileId={profileId} type={type} />
}

function WorkoutSession({ profileId, type }) {
  const navigate = useNavigate()
  const [profile, setProfile] = useState(null)
  const [workout, setWorkout] = useState(null)
  const [records, setRecords] = useState({})
  const [userId, setUserId] = useState(null)
  const [gymName, setGymName] = useState('')
  const [date, setDate] = useState(today())
  const [durationMinutes, setDurationMinutes] = useState('0')
  const [workoutTimer, setWorkoutTimer] = useState(resetTimer())
  const [timerNow, setTimerNow] = useState(Date.now())
  const [notes, setNotes] = useState('')
  const [workoutEffort, setWorkoutEffort] = useState('')
  const [showEffort, setShowEffort] = useState(false)
  const [exerciseValues, setExerciseValues] = useState({})
  const [running, setRunning] = useState(emptyRunning())
  const [draft, setDraft] = useState(null)
  const [pendingPlanDraft, setPendingPlanDraft] = useState(null)
  const [pendingRemoteDraft, setPendingRemoteDraft] = useState(null)
  const [draftStatus, setDraftStatus] = useState('')
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const initializationKeyRef = useRef(null)
  const [online, setOnline] = useState(isOnline())
  const [showDetails, setShowDetails] = useState(false)
  const simplified = profile?.name?.trim().toLowerCase() === 'nicole'
  const fixedGymName = simplified ? 'Gaviões' : null
  const hasWorkoutEffort = workoutEffortOptions.includes(Number(workoutEffort))

  const enrollmentId = workout?.enrollment?.id || workout?.enrollment?.enrollment_id || null
  const planFingerprint = useMemo(() => workout ? createPlanFingerprint(workout, type) : null, [workout, type])
  const draftIdentity = useMemo(() => userId ? ({ userId, profileId, workoutType: type, programEnrollmentId: enrollmentId || 'none' }) : null, [userId, profileId, type, enrollmentId])

  useEffect(() => {
    const handle = () => setOnline(isOnline())
    window.addEventListener('online', handle)
    window.addEventListener('offline', handle)
    return () => {
      window.removeEventListener('online', handle)
      window.removeEventListener('offline', handle)
    }
  }, [])

  useEffect(() => {
    if (workoutTimer.status !== 'running') return undefined
    setTimerNow(Date.now())
    const interval = window.setInterval(() => setTimerNow(Date.now()), 1000)
    return () => window.clearInterval(interval)
  }, [workoutTimer.status, workoutTimer.startedAt])

  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => setUserId(data.user?.id || null)).catch(() => setMessage('Faça login novamente para continuar.'))
    getProfile(profileId).then(async (value) => {
      setProfile(value)
      setWorkout(await getWorkoutPlan(value, type))
    }).catch((error) => setMessage(friendlyError(error)))
  }, [profileId, type])

  function applyDraftSnapshot(saved, status) {
    const compatibility = classifyWorkoutDraftCompatibility(saved, planFingerprint)
    if (!compatibility.canRestoreAutomatically) {
      setExerciseValues(buildInitialExerciseValues(workout))
      setRunning(emptyRunning())
      setPendingPlanDraft(saved)
      setDraft(createWorkoutDraftIdentity({ userId, profileId, workoutType: type, programEnrollmentId: enrollmentId, planFingerprint }))
      setDraftStatus('O plano mudou desde o último acesso. Escolha como tratar o rascunho anterior.')
      return
    }

    const payload = saved.payload || {}
    const restored = mergeDraftExercises(workout, payload.exerciseValues || {})
    setGymName(payload.gymName || '')
    setDate(payload.date || today())
    setDurationMinutes(String(payload.durationMinutes ?? '0'))
    setWorkoutTimer(activeWorkoutTimer(payload.workoutTimer))
    setNotes(payload.notes || '')
    setWorkoutEffort(payload.workoutEffort || '')
    setExerciseValues(restored.values)
    setRunning({ ...emptyRunning(), ...(payload.running || {}) })
    setDraft(saved)
    setPendingPlanDraft(null)
    setDraftStatus(restored.unapplied.length ? `${status} ${restored.unapplied.length} item(ns) não aplicado(s).` : status)
  }

  useEffect(() => {
    if (!workout || !userId || !draftIdentity) return undefined
    const initializationKey = `${userId}:${profileId}:${type}:${enrollmentId || 'none'}:${planFingerprint}`
    if (initializationKeyRef.current === initializationKey) return undefined
    initializationKeyRef.current = initializationKey
    let cancelled = false

    async function initializeDraft() {
      purgeExpiredWorkoutDrafts({ userId })
      const saved = loadLocalWorkoutDraft(draftIdentity)
      let localDraft = saved && !isWorkoutDraftExpired(saved) ? saved : null
      if (localDraft && isOnline()) {
        try {
          const consumed = await isWorkoutDraftConsumed({ draftId: localDraft.draftId, profileId })
          if (consumed) {
            removeLocalWorkoutDraft(draftIdentity)
            localDraft = null
          }
        } catch {
          setDraftStatus('Não foi possível validar o rascunho local. Ele foi mantido apenas para recuperação.')
        }
      }
      const freshDraft = createWorkoutDraftIdentity({ userId, profileId, workoutType: type, programEnrollmentId: enrollmentId, planFingerprint })
      let remoteDraft = null

      if (isOnline()) {
        try {
          const remoteRecord = await getLatestRemoteWorkoutDraft({ profileId, workoutType: type, programEnrollmentId: enrollmentId })
          remoteDraft = remoteRecordToWorkoutDraft(remoteRecord, { userId })
        } catch {
          setDraftStatus('Não foi possível verificar outros dispositivos. O rascunho local continua protegido.')
        }
      }
      if (cancelled) return

      if (remoteDraft && isRemoteNewer(localDraft, remoteDraft)) {
        setExerciseValues(buildInitialExerciseValues(workout))
        setRunning(emptyRunning())
        setDraft(localDraft || freshDraft)
        setPendingRemoteDraft({ remote: remoteDraft, local: localDraft || freshDraft })
        setDraftStatus('Existe um treino mais recente em outro dispositivo. Escolha qual versão continuar.')
      } else if (localDraft) {
        const reconciled = remoteDraft && remoteDraft.draftId === localDraft.draftId
          ? { ...localDraft, remoteVersion: remoteDraft.version, version: remoteDraft.version }
          : localDraft
        applyDraftSnapshot(reconciled, 'Rascunho restaurado deste dispositivo.')
      } else {
        setExerciseValues(buildInitialExerciseValues(workout))
        setWorkoutTimer(activeWorkoutTimer())
        setDraft(freshDraft)
        setPendingPlanDraft(null)
        setPendingRemoteDraft(null)
      }

      getExerciseRecords(profileId, workout.exercises.flatMap((exercise) => [exercise.name, ...(exercise.alternatives || [])])).then(setRecords).catch(() => undefined)
    }

    initializeDraft()
    return () => { cancelled = true }
  }, [workout, userId, profileId, type, enrollmentId, planFingerprint, draftIdentity])

  function openRemoteDraft() {
    if (!pendingRemoteDraft) return
    const remote = pendingRemoteDraft.remote
    saveLocalWorkoutDraft(remote)
    setPendingRemoteDraft(null)
    applyDraftSnapshot(remote, 'Versão mais recente do outro dispositivo restaurada.')
  }

  function continueThisDevice() {
    if (!pendingRemoteDraft) return
    const { remote, local } = pendingRemoteDraft
    const adopted = saveLocalWorkoutDraft({
      ...local,
      draftId: remote.draftId,
      remoteVersion: remote.version,
      version: remote.version,
      createdAt: remote.createdAt,
      planFingerprint
    })
    setDraft(adopted)
    setPendingRemoteDraft(null)
    setDraftStatus('Esta versão foi escolhida. A próxima sincronização substituirá a versão remota com controle de conflito.')
  }

  function applyChangedPlanDraft() {
    if (!pendingPlanDraft) return
    const payload = pendingPlanDraft.payload || {}
    const restored = mergeDraftExercises(workout, payload.exerciseValues || {})
    setGymName(payload.gymName || '')
    setDate(payload.date || today())
    setDurationMinutes(String(payload.durationMinutes ?? '0'))
    setWorkoutTimer(activeWorkoutTimer(payload.workoutTimer))
    setNotes(payload.notes || '')
    setWorkoutEffort(payload.workoutEffort || '')
    setExerciseValues(restored.values)
    setRunning({ ...emptyRunning(), ...(payload.running || {}) })
    setDraft({ ...pendingPlanDraft, planFingerprint })
    setPendingPlanDraft(null)
    setDraftStatus(restored.unapplied.length ? `Plano atualizado. ${restored.unapplied.length} item(ns) antigo(s) não foram aplicados automaticamente.` : 'Rascunho compatível restaurado no plano atualizado.')
  }

  function discardChangedPlanDraft() {
    if (draftIdentity) removeLocalWorkoutDraft(draftIdentity)
    setPendingPlanDraft(null)
    setExerciseValues(buildInitialExerciseValues(workout))
    setRunning(emptyRunning())
    setGymName('')
    setDate(today())
    setDurationMinutes('0')
    setWorkoutTimer(activeWorkoutTimer())
    setNotes('')
    setWorkoutEffort('')
    setShowEffort(false)
    setDraft(createWorkoutDraftIdentity({ userId, profileId, workoutType: type, programEnrollmentId: enrollmentId, planFingerprint }))
    setDraftStatus('Rascunho anterior descartado neste dispositivo.')
  }

  function draftPayload(nextExercises = exerciseValues, nextRunning = running, overrides = {}) {
    return {
      gymName, date, durationMinutes, workoutTimer, notes, exerciseValues: nextExercises,
      running: nextRunning, ...(simplified ? { workoutEffort } : {}), ...overrides,
      ...(fixedGymName ? { gymName: fixedGymName } : {})
    }
  }

  function persistLocal(nextExercises = exerciseValues, nextRunning = running, overrides = {}) {
    if (!draft || pendingPlanDraft || pendingRemoteDraft) return null
    try {
      const next = saveLocalWorkoutDraft({ ...draft, planFingerprint, payload: draftPayload(nextExercises, nextRunning, overrides) })
      setDraft(next)
      setDraftStatus('Salvo neste dispositivo.')
      return next
    } catch (error) {
      setDraftStatus(friendlyError(error))
      return null
    }
  }

  function updateExercise(id, value) {
    const next = { ...exerciseValues, [id]: { ...value, originalName: workout.exercises.find((item) => item.id === id)?.name } }
    setExerciseValues(next)
    persistLocal(next, running)
  }

  function updateRunning(nextRunning) {
    const durationSeconds = nextRunning.timer?.status === 'running'
      ? getElapsedSeconds(nextRunning.timer)
      : Number(nextRunning.durationSeconds || nextRunning.timer?.accumulatedSeconds || 0)
    const normalized = {
      ...nextRunning,
      durationSeconds,
      averagePaceSecondsPerKm: calculatePaceSecondsPerKm(nextRunning.distanceMeters, durationSeconds)
    }
    setRunning(normalized)
    persistLocal(exerciseValues, normalized)
  }

  async function finalizeWorkout() {
    if (savingRef.current || pendingPlanDraft || pendingRemoteDraft) return
    if (simplified && !showEffort) {
      setMessage('')
      setShowEffort(true)
      return
    }
    if (simplified && !hasWorkoutEffort) return
    savingRef.current = true
    setSaving(true)
    setMessage('')
    let stoppedWorkoutTimer = null
    try {
      stoppedWorkoutTimer = pauseTimer(workoutTimer)
      const elapsedWorkoutSeconds = getElapsedSeconds(stoppedWorkoutTimer)
      const automaticDurationMinutes = Math.max(1, Math.ceil(elapsedWorkoutSeconds / 60))
      setWorkoutTimer(stoppedWorkoutTimer)
      setDurationMinutes(String(automaticDurationMinutes))
      const local = persistLocal(exerciseValues, running, {
        workoutTimer: stoppedWorkoutTimer,
        durationMinutes: String(automaticDurationMinutes)
      })
      const exercises = workout.exercises.map((exercise) => {
        const values = exerciseValues[exercise.id] || {}
        const entry = { ...exercise, ...values, name: values.selectedName || exercise.name, originalName: exercise.name }
        if (simplified && !entry.setReps?.some((reps) => reps !== '' && reps != null)) {
          delete entry.setReps
        }
        return entry
      })
      const sessionNotes = simplified
        ? [effortNote(workoutEffort), sanitizeText(notes, notesLimitWithEffort)].filter(Boolean).join(effortNoteSeparator)
        : notes
      const payload = {
        profileId,
        workoutType: type,
        date,
        gymName: fixedGymName || sanitizeText(gymName, LIMITS.gymName),
        durationMinutes: automaticDurationMinutes,
        notes: sessionNotes,
        exercises,
        draftId: local?.draftId || draft?.draftId,
        running: isRunningWorkout(workout) ? running : null
      }
      if (!isOnline()) {
        addPendingWorkout(payload, userId)
        setMessage('Você está offline. Treino salvo no aparelho e será sincronizado quando a internet voltar.')
        setTimeout(() => navigate(`/dashboard/${profileId}`), 900)
        return
      }
      const programExposures = await buildProgramExposurePayloads({ profileId, exercises })
      await saveWorkoutSessionV2({ ...payload, programExposures })
      if (local?.draftId || draft?.draftId) {
        removeLocalWorkoutDraft(draftIdentity)
        await removeRemoteWorkoutDraft({ draftId: local?.draftId || draft?.draftId, profileId }).catch(() => undefined)
      }
      setMessage('Treino salvo com sucesso.')
      setTimeout(() => navigate(`/dashboard/${profileId}`), 700)
    } catch (error) {
      if (stoppedWorkoutTimer) setWorkoutTimer(activeWorkoutTimer(stoppedWorkoutTimer))
      setMessage(friendlyError(error))
      setDraftStatus('Falha ao finalizar; rascunho preservado.')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  if (!profile || !workout) return <p className="text-[#8E8E93]">Carregando treino...</p>
  const done = Object.values(exerciseValues).filter((item) => item.completed).length
  const total = workout.exercises.length
  const pendingExercises = workout.exercises.filter((exercise) => !exerciseValues[exercise.id]?.completed)
  const completedExercises = workout.exercises.filter((exercise) => exerciseValues[exercise.id]?.completed)
  const elapsedWorkoutSeconds = getElapsedSeconds(workoutTimer, timerNow)

  const renderExercise = (exercise) => {
    const value = exerciseValues[exercise.id] || {}
    const selectedName = value.selectedName || exercise.name
    const record = resolveExerciseRecord(exercise, selectedName, records)
    return (
      <div key={exercise.id}>
        <ExerciseCard exercise={exercise} value={value} record={record} simplified={simplified} onChange={(nextValue) => updateExercise(exercise.id, nextValue)} />
        {!simplified && !exercise.isCardio && exercise.programExerciseId && value.detailsOpen === true && <SmartExecutionPanel exercise={exercise} value={value} onChange={(nextValue) => updateExercise(exercise.id, nextValue)} />}
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-3xl pb-28">
      <div className="mb-7 flex items-center justify-between">
        <Link to={`/dashboard/${profileId}`} className="grid h-10 w-10 place-items-center text-[#8E8E93]" aria-label="Voltar"><ArrowLeft size={22} /></Link>
        <div className="text-center"><p className="text-xs uppercase tracking-[.16em] text-[#8E8E93]">Treino {type} · {done} de {total}</p><p className="mt-1 font-mono text-sm font-semibold tabular-nums text-[#F5F5F7]" aria-label={`Tempo de treino ${formatDuration(elapsedWorkoutSeconds)}`}>{formatDuration(elapsedWorkoutSeconds)}</p></div>
        <span className={`h-2 w-2 rounded-full ${online ? 'bg-[#C8FF3D]' : 'bg-amber-400'}`} title={online ? 'Online' : 'Offline'} />
      </div>

      <header className="mb-6">
        <h1 className="text-3xl font-semibold tracking-tight text-[#F5F5F7]">{workout.title}</h1>
        {workout.description && !workout.enrollment && <p className="mt-2 text-sm text-[#8E8E93]">{workout.description}</p>}
        {workout.enrollment && <p className="mt-2 text-xs font-semibold uppercase tracking-[.12em] text-[#C8FF3D]">{workout.program?.name} · Semana {workout.enrollment?.current_week || workout.phase?.week_start || 1}{workout.phase?.name ? ` · ${workout.phase.name}` : ''}</p>}
        {workout.programExpired && <p className="mt-3 text-sm text-amber-400">Ciclo concluído. Revise o próximo ciclo; aumentos automáticos estão suspensos.</p>}
        {draftStatus && <p className="mt-3 text-xs text-[#8E8E93]" role="status">{draftStatus}</p>}
      </header>

      {pendingRemoteDraft && (
        <section className="mb-6 border border-amber-400/40 bg-amber-400/10 p-4" role="alert">
          <h2 className="font-semibold text-[#F5F5F7]">Treino em andamento em outro dispositivo</h2>
          <p className="mt-2 text-sm text-[#C5C5CA]">Nenhuma versão será substituída automaticamente. Abra a versão mais recente ou continue com os dados deste dispositivo.</p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" onClick={openRemoteDraft} className="rounded-lg bg-[#C8FF3D] px-4 py-2 text-sm font-semibold text-[#0A0A0B]">Abrir versão mais recente</button>
            <button type="button" onClick={continueThisDevice} className="rounded-lg border border-[#3A3A40] px-4 py-2 text-sm font-semibold text-[#F5F5F7]">Continuar neste dispositivo</button>
          </div>
        </section>
      )}

      {pendingPlanDraft && (
        <section className="mb-6 border border-amber-400/40 bg-amber-400/10 p-4" role="alert">
          <h2 className="font-semibold text-[#F5F5F7]">O plano deste treino foi alterado</h2>
          <p className="mt-2 text-sm text-[#C5C5CA]">Podemos aplicar apenas exercícios identificados com segurança. Dados de exercícios removidos não serão transferidos automaticamente.</p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" onClick={applyChangedPlanDraft} className="rounded-lg bg-[#C8FF3D] px-4 py-2 text-sm font-semibold text-[#0A0A0B]">Aplicar dados compatíveis</button>
            <button type="button" onClick={discardChangedPlanDraft} className="rounded-lg border border-[#3A3A40] px-4 py-2 text-sm font-semibold text-[#F5F5F7]">Descartar rascunho</button>
          </div>
        </section>
      )}

      {isRunningWorkout(workout) && <RunningSessionPanel value={running} onChange={(next) => updateRunning(next)} onImportantEvent={(next) => updateRunning(next)} />}

      <button type="button" onClick={() => setShowDetails((current) => !current)} className="mb-3 flex w-full items-center justify-between border-y border-[#2A2A2E] py-3 text-left text-sm font-semibold text-[#F5F5F7]">
        Detalhes do treino {showDetails ? <ChevronUp size={18} /> : <ChevronDown size={18} className="text-[#8E8E93]" />}
      </button>
      {showDetails && (
        <div className="mb-6 grid gap-3 bg-[#141416] p-4 md:grid-cols-2">
          <label><span className="mb-1 block text-xs text-[#8E8E93]">Academia</span><input value={fixedGymName || gymName} readOnly={Boolean(fixedGymName)} onChange={(event) => { const value = event.target.value; setGymName(value); persistLocal(exerciseValues, running, { gymName: value }) }} maxLength={LIMITS.gymName} placeholder="Ex: Smart Fit Centro" /></label>
          <label><span className="mb-1 block text-xs text-[#8E8E93]">Data</span><input type="date" value={date} onChange={(event) => { const value = event.target.value; setDate(value); persistLocal(exerciseValues, running, { date: value }) }} /></label>
          <label className="md:col-span-2"><span className="mb-1 block text-xs text-[#8E8E93]">Observação geral</span><textarea rows="2" maxLength={simplified ? notesLimitWithEffort : LIMITS.notes} value={notes} onChange={(event) => { const value = event.target.value; setNotes(value); persistLocal(exerciseValues, running, { notes: value }) }} placeholder="Como foi o treino?" /></label>
        </div>
      )}

      <section>{pendingExercises.map(renderExercise)}</section>
      {completedExercises.length > 0 && <section className="mt-8"><h2 className="mb-2 text-lg font-semibold text-[#F5F5F7]">Concluídos</h2>{completedExercises.map(renderExercise)}</section>}
      {showEffort && (
        <section className="mt-8 border border-[#2A2A2E] bg-[#141416] p-4">
          <label className="block font-semibold text-[#F5F5F7]">
            Esforço geral do treino
            <select autoFocus className="mt-2" value={workoutEffort} disabled={saving} onChange={(event) => {
              const value = event.target.value
              setWorkoutEffort(value)
              persistLocal(exerciseValues, running, { workoutEffort: value })
            }}>
              <option value="">Escolha de 1 a 10</option>
              {workoutEffortOptions.map((value) => <option key={value} value={value}>{value}{value === 1 ? ' · Muito leve' : value === 10 ? ' · Máximo' : ''}</option>)}
            </select>
          </label>
          <button type="button" className="mt-3 min-h-11 text-sm font-semibold text-[#8E8E93]" onClick={() => setShowEffort(false)} disabled={saving}>Voltar ao treino</button>
        </section>
      )}
      {message && <p className="mt-4 border border-[#2A2A2E] bg-[#141416] p-3 text-sm text-[#F5F5F7]" role="status">{message}</p>}
      <Button onClick={finalizeWorkout} disabled={saving || Boolean(pendingPlanDraft) || Boolean(pendingRemoteDraft) || (showEffort && !hasWorkoutEffort)} className={`z-20 w-full ${showEffort ? 'mt-3' : 'sticky bottom-24 mt-8'}`} icon={online ? Save : CloudOff}>{saving ? 'Salvando...' : showEffort ? 'Salvar treino' : 'Finalizar treino'}</Button>
    </div>
  )
}
