import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import api from '../services/api'

interface Task {
  id: string
  title: string
  repeat: 'once' | 'daily'
  time: string
  timezone: string
  nextRun: number | null
  lastRun: number | null
  lastResult: { ok: boolean; clean?: number; text: string } | null
  running: boolean
}

interface Movie { id: number; title: string; year: number; hasFile: boolean }

const errorText = (err: unknown) =>
  (isAxiosError(err) && err.response?.data?.error) || (err instanceof Error ? err.message : 'Something went wrong')

const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

function tomorrow() {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const INPUT = 'bg-gray-950 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white'

function AddCheck() {
  const queryClient = useQueryClient()
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const [filter, setFilter] = useState('')
  const [movie, setMovie] = useState<Movie | null>(null)
  const [repeat, setRepeat] = useState<Task['repeat']>('once')
  const [date, setDate] = useState(tomorrow)
  const [time, setTime] = useState('07:00')

  const { data: movies = [], error: moviesError } = useQuery<Movie[]>({
    queryKey: ['schedule-movies'],
    queryFn: async () => (await api.get('/schedule/movies')).data,
    staleTime: 60_000,
  })
  const term = filter.trim().toLowerCase()
  const matches = term && !movie ? movies.filter((m) => m.title.toLowerCase().includes(term)).slice(0, 8) : []

  const add = useMutation({
    mutationFn: () => api.post('/schedule', { movieId: movie?.id, repeat, date, time, timezone }),
    onSuccess: () => {
      setMovie(null)
      setFilter('')
      queryClient.invalidateQueries({ queryKey: ['schedule'] })
    },
  })

  return (
    <form
      className="bg-gray-900 border border-gray-800 rounded-lg p-4 mb-6"
      onSubmit={(e) => { e.preventDefault(); if (movie) add.mutate() }}
    >
      <h2 className="text-white font-semibold">New release check</h2>
      <p className="text-sm text-gray-400 mt-1 mb-4">
        Searches Radarr's indexers for a movie and sends the result to your notification channels. It never downloads anything.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex-1 min-w-[220px] text-xs text-gray-400">
          Movie in Radarr
          <input
            className={`${INPUT} w-full mt-1`}
            placeholder="Type a title"
            value={movie ? `${movie.title} (${movie.year})` : filter}
            onChange={(e) => { setMovie(null); setFilter(movie ? '' : e.target.value) }}
          />
        </label>
        <label className="text-xs text-gray-400">
          Repeat
          <select className={`${INPUT} block mt-1`} value={repeat} onChange={(e) => setRepeat(e.target.value as Task['repeat'])}>
            <option value="once">Once</option>
            <option value="daily">Daily until found</option>
          </select>
        </label>
        {repeat === 'once' && (
          <label className="text-xs text-gray-400">
            Date
            <input type="date" required className={`${INPUT} block mt-1`} value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
        )}
        <label className="text-xs text-gray-400">
          Time
          <input type="time" required className={`${INPUT} block mt-1`} value={time} onChange={(e) => setTime(e.target.value)} />
        </label>
        <button
          type="submit"
          disabled={!movie || add.isPending}
          className="px-4 py-2 rounded-lg text-sm bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-50"
        >
          {add.isPending ? 'Adding…' : 'Add check'}
        </button>
      </div>
      {matches.length > 0 && (
        <div className="mt-2 border border-gray-800 rounded-lg overflow-hidden">
          {matches.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setMovie(m)}
              className="block w-full text-left px-3 py-2 text-sm text-gray-300 hover:bg-gray-800"
            >
              {m.title} ({m.year}){m.hasFile && <span className="text-gray-500"> · already have a file</span>}
            </button>
          ))}
        </div>
      )}
      {term && !movie && movies.length > 0 && matches.length === 0 && (
        <p className="text-sm text-gray-500 mt-2">No movie in Radarr matches. Add it there first.</p>
      )}
      <p className="text-xs text-gray-500 mt-3">Times are in {timezone}.</p>
      {(add.error || moviesError) && <p className="text-sm text-red-400 mt-2">{errorText(add.error ?? moviesError)}</p>}
    </form>
  )
}

export default function Scheduled() {
  const queryClient = useQueryClient()
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['schedule'] })
  const { data: tasks = [], isLoading, error } = useQuery<Task[]>({
    queryKey: ['schedule'],
    queryFn: async () => (await api.get('/schedule')).data,
    refetchInterval: 10_000,
  })
  const run = useMutation({ mutationFn: (id: string) => api.post(`/schedule/${id}/run`), onSettled: refresh })
  const remove = useMutation({ mutationFn: (id: string) => api.delete(`/schedule/${id}`), onSettled: refresh })
  const problem = error ?? run.error ?? remove.error

  return (
    <div className="p-6 max-w-4xl">
      <h1 className="text-2xl font-bold text-white mb-4">Scheduled</h1>
      <AddCheck />
      {problem && <p className="text-sm text-red-400 mb-3">{errorText(problem)}</p>}
      {isLoading && <p className="text-sm text-gray-500">Loading…</p>}
      {!isLoading && !error && tasks.length === 0 && <p className="text-sm text-gray-500">Nothing scheduled.</p>}
      <div className="space-y-3">
        {tasks.map((t) => {
          const busy = t.running || (run.isPending && run.variables === t.id)
          return (
            <div key={t.id} className="bg-gray-900 border border-gray-800 rounded-lg p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-white font-medium">{t.title}</p>
                  <p className="text-sm text-gray-400">
                    {t.nextRun ? `${t.repeat === 'daily' ? 'Daily until found, next' : 'Once,'} ${when(t.nextRun)}` : 'Finished'}
                  </p>
                </div>
                <div className="flex gap-2 text-sm">
                  <button
                    onClick={() => run.mutate(t.id)}
                    disabled={busy}
                    className="px-3 py-1.5 rounded-lg bg-gray-800 text-gray-200 hover:bg-gray-700 disabled:opacity-50"
                  >
                    {busy ? 'Searching…' : 'Run now'}
                  </button>
                  <button
                    onClick={() => remove.mutate(t.id)}
                    disabled={remove.isPending}
                    className="px-3 py-1.5 rounded-lg text-red-400 hover:bg-gray-800 disabled:opacity-50"
                  >
                    Remove
                  </button>
                </div>
              </div>
              {t.lastRun && t.lastResult && (
                <p className={`text-sm mt-3 break-words ${!t.lastResult.ok ? 'text-red-400' : t.lastResult.clean ? 'text-green-400' : 'text-gray-300'}`}>
                  <span className="text-gray-500">{when(t.lastRun)}: </span>{t.lastResult.text}
                </p>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
