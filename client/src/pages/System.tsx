import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import api from '../services/api'
import type { SpeedtestResult } from '../types'

interface DiskInfo {
  mount: string
  label: string
  used: number
  total: number
  free: number
  percent: number
  pool?: boolean
}

interface NetInfo {
  iface: string
  rx: number
  tx: number
  rxTotal: number
  txTotal: number
}

interface DiskIoInfo {
  disk: string
  mounts: string[]   // labels of the filesystems on this disk, e.g. ['plexmedia1']
  read: number       // bytes/s
  write: number
  readOps: number
  writeOps: number
}

interface CpuInfo {
  percent: number
  cores: number
  user: number
  system: number
}

interface MemInfo {
  percent: number
  used: number
  total: number
  free: number
}

interface GpuInfo {
  name: string
  gpu_util: number
  enc_util?: number | null  // NVENC/NVDEC — what Plex transcodes on; GPU sidecar only
  dec_util?: number | null
  mem_util: number          // memory bandwidth, not VRAM used
  mem_used: number
  mem_total: number
  temp: number
  power_draw: number
  power_limit: number
}

interface ProcessInfo {
  pid: number
  name: string
  cpu: number
  memMb: number
  gpuRelated: boolean
}

interface ServerStats {
  id: string
  name: string
  host: string | null
  glancesPort?: number
  cpu: CpuInfo | null
  mem: MemInfo | null
  disks: DiskInfo[]
  network: NetInfo[]
  diskActivity?: DiskIoInfo[]
  gpu: GpuInfo | null
  processList: ProcessInfo[]
  hasSpeedtest: boolean
  missingDrives?: MissingDrive[]
}

interface MissingDrive {
  mount: string
  label: string
  total: number
  lastSeen: number
}

interface ContainerInfo {
  id: string
  name: string
  image: string
  state: string
  status: string
  ports: number[]
  sharedNetwork?: boolean   // other containers use its network (gluetun) — can't be recreated alone
  update?: { updateAvailable: boolean | null; reason?: string } | null   // from the daily check
}

interface RemoteContainers {
  serverId: string
  name: string
  host: string
  containers: ContainerInfo[] | null
  error: string | null
}

interface SystemData {
  servers: ServerStats[]
  containers: ContainerInfo[] | null
  remoteContainers?: RemoteContainers[]
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_099_511_627_776) return `${(bytes / 1_099_511_627_776).toFixed(1)} TB`
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(0)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

function formatSpeed(bps: number): string {
  if (bps >= 1_048_576) return `${(bps / 1_048_576).toFixed(1)} MB/s`
  if (bps >= 1024) return `${Math.round(bps / 1024)} KB/s`
  return `${bps} B/s`
}

function GaugeBar({ percent, color = 'blue' }: { percent: number; color?: string }) {
  const colorMap: Record<string, string> = {
    blue: 'bg-blue-500',
    green: 'bg-green-500',
    yellow: 'bg-yellow-500',
    red: 'bg-red-500',
    purple: 'bg-purple-500',
  }
  const pct = Math.min(100, Math.max(0, percent))
  const barColor = pct >= 90 ? colorMap.red : pct >= 70 ? colorMap.yellow : colorMap[color] ?? colorMap.blue

  return (
    <div className="w-full bg-gray-800 rounded-full h-1.5 mt-1">
      <div className={`h-1.5 rounded-full transition-all ${barColor}`} style={{ width: `${pct}%` }} />
    </div>
  )
}

// Transcodes run on the video engines, which barely touch the 3D load, so the
// headline figure is whichever engine is busiest.
function gpuLoad(gpu: GpuInfo) {
  return Math.max(gpu.gpu_util, gpu.enc_util ?? 0, gpu.dec_util ?? 0)
}

function GpuProcessBadge({ name }: { name: string }) {
  const lower = name.toLowerCase()
  if (lower.includes('plex transcode') || lower.includes('plex media')) {
    return <span className="text-[10px] px-1.5 py-0.5 rounded bg-yellow-900/50 text-yellow-300 font-medium shrink-0">Plex</span>
  }
  if (lower.includes('ffmpeg')) {
    return <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-900/50 text-blue-300 font-medium shrink-0">ffmpeg</span>
  }
  if (lower.includes('transcode') || lower.includes('nvenc') || lower.includes('cuda')) {
    return <span className="text-[10px] px-1.5 py-0.5 rounded bg-violet-900/50 text-violet-300 font-medium shrink-0">GPU</span>
  }
  return null
}

// Drives this server used to have that are gone now (server/driveWatch.js).
function MissingDrives({ serverId, drives }: { serverId: string; drives: MissingDrive[] }) {
  const queryClient = useQueryClient()
  const forget = useMutation({
    mutationFn: (mount: string) => api.delete(`/system/servers/${encodeURIComponent(serverId)}/drives`, { params: { mount } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['system'] })
      queryClient.invalidateQueries({ queryKey: ['health'] })
    },
  })
  return (
    <div className="space-y-2 mb-3">
      {drives.map((d) => (
        <div key={d.mount} className="rounded-md border border-red-900/60 bg-red-950/40 p-2.5 text-xs">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="font-medium text-red-300">
                Missing: {d.label} <span className="text-red-400/70 font-normal">({d.mount}, {formatBytes(d.total)})</span>
              </p>
              <p className="text-red-400/70 mt-0.5">Last seen {new Date(d.lastSeen).toLocaleString()}</p>
            </div>
            <button
              onClick={() => {
                if (window.confirm(`Stop tracking ${d.mount}? Only do this if the drive was removed on purpose.`)) forget.mutate(d.mount)
              }}
              disabled={forget.isPending}
              className="shrink-0 px-2 py-1 rounded border border-red-800 text-red-300 hover:bg-red-900/50 disabled:opacity-50"
            >
              Forget
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}

function ServerCard({ server }: { server: ServerStats }) {
  // No CPU and no memory means Glances didn't answer at all. Say so, rather than
  // showing an empty column, and keep any missing-drive warning visible.
  if (!server.cpu && !server.mem) {
    return (
      <div className="space-y-4">
        <div className="bg-amber-950/30 border border-amber-800/60 rounded-lg p-4 text-sm">
          <p className="text-amber-300 font-medium">No stats from this server</p>
          <p className="text-gray-400 mt-1">
            Glances isn't answering
            {server.host ? <> at <span className="font-mono text-gray-300">{server.host}:{server.glancesPort ?? 61208}</span></> : ''}.
            It may be stopped or crashing on start; <span className="font-mono text-gray-300">systemctl status glances</span> on
            the server shows why. Drive alerts for this server are paused until it answers.
          </p>
        </div>
        {(server.missingDrives?.length ?? 0) > 0 && <MissingDrives serverId={server.id} drives={server.missingDrives!} />}
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {/* CPU */}
      {server.cpu && (
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">CPU</h3>
            <span className="text-lg font-bold text-white tabular-nums">{server.cpu.percent}%</span>
          </div>
          <GaugeBar percent={server.cpu.percent} />
          <div className="flex gap-4 mt-2 text-xs text-gray-600">
            <span>{server.cpu.cores} cores</span>
            <span>User {server.cpu.user}%</span>
            <span>Sys {server.cpu.system}%</span>
          </div>
        </div>
      )}

      {/* RAM */}
      {server.mem && (
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Memory</h3>
            <span className="text-lg font-bold text-white tabular-nums">{server.mem.percent}%</span>
          </div>
          <GaugeBar percent={server.mem.percent} color="green" />
          <div className="flex gap-4 mt-2 text-xs text-gray-600">
            <span>{formatBytes(server.mem.used)} used</span>
            <span>{formatBytes(server.mem.total)} total</span>
            <span>{formatBytes(server.mem.free)} free</span>
          </div>
        </div>
      )}

      {/* GPU */}
      {server.gpu && (
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">GPU</h3>
            <span className="text-xs text-gray-500 truncate ml-2 max-w-[140px]">{server.gpu.name}</span>
          </div>
          <div className="space-y-2">
            <div>
              <div className="flex justify-between text-xs text-gray-500 mb-0.5">
                <span>GPU Load</span>
                <span className="text-white">{gpuLoad(server.gpu).toFixed(0)}%</span>
              </div>
              <GaugeBar percent={gpuLoad(server.gpu)} color="purple" />
              {(server.gpu.enc_util != null || server.gpu.dec_util != null) && (
                <div className="flex gap-3 text-[11px] text-gray-600 mt-1">
                  <span>3D {server.gpu.gpu_util.toFixed(0)}%</span>
                  {server.gpu.enc_util != null && <span>Encode {server.gpu.enc_util.toFixed(0)}%</span>}
                  {server.gpu.dec_util != null && <span>Decode {server.gpu.dec_util.toFixed(0)}%</span>}
                </div>
              )}
            </div>
            <div>
              <div className="flex justify-between text-xs text-gray-500 mb-0.5">
                <span>VRAM</span>
                <span className="text-white">{server.gpu.mem_used.toFixed(0)} / {server.gpu.mem_total.toFixed(0)} MB</span>
              </div>
              <GaugeBar
                percent={server.gpu.mem_total > 0 ? (server.gpu.mem_used / server.gpu.mem_total) * 100 : server.gpu.mem_util}
                color="purple"
              />
            </div>
            <div className="flex gap-4 text-xs text-gray-600 mt-1">
              <span>🌡 {server.gpu.temp.toFixed(0)}°C</span>
              <span>⚡ {server.gpu.power_draw.toFixed(0)}W / {server.gpu.power_limit.toFixed(0)}W</span>
            </div>

            {/* GPU process list */}
            {server.processList?.length > 0 && (
              <div className="mt-3 pt-3 border-t border-gray-800">
                <p className="text-[10px] font-semibold text-gray-600 uppercase tracking-wider mb-2">
                  Active Processes
                </p>
                <div className="space-y-1">
                  {server.processList.map((p) => (
                    <div key={p.pid} className="flex items-center gap-2 text-xs">
                      <GpuProcessBadge name={p.name} />
                      <span className={`flex-1 truncate font-mono text-[11px] ${p.gpuRelated ? 'text-white' : 'text-gray-400'}`}>
                        {p.name}
                      </span>
                      <span className="tabular-nums text-gray-500 shrink-0">{p.cpu.toFixed(1)}%</span>
                      <span className="tabular-nums text-gray-600 shrink-0 hidden sm:block">{p.memMb} MB</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Disks */}
      {(server.disks.length > 0 || !!server.missingDrives?.length) && (
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
          <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">Storage</h3>
          {!!server.missingDrives?.length && <MissingDrives serverId={server.id} drives={server.missingDrives} />}
          <div className="space-y-3">
            {server.disks.map((disk, i) => (
              <div key={i} className={disk.pool ? 'pb-3 mb-0.5 border-b border-gray-800' : ''}>
                <div className="flex justify-between text-xs mb-0.5">
                  <span className={disk.pool ? 'text-gray-300 font-medium' : 'text-gray-400'}>
                    {disk.label}
                    {disk.pool
                      ? <span className="ml-1.5 text-[10px] text-gray-600 font-normal">mergerfs</span>
                      : <span className="text-gray-700"> ({disk.mount})</span>
                    }
                  </span>
                  <span className={`font-medium ${disk.percent >= 90 ? 'text-red-400' : disk.percent >= 70 ? 'text-yellow-400' : 'text-gray-400'}`}>
                    {disk.percent}%
                  </span>
                </div>
                <GaugeBar percent={disk.percent} />
                <div className="flex gap-3 text-xs text-gray-700 mt-0.5">
                  <span>{formatBytes(disk.used)} used</span>
                  <span>{formatBytes(disk.free)} free</span>
                  <span>{formatBytes(disk.total)} total</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Disk activity */}
      {!!server.diskActivity?.length && <DiskActivity disks={server.diskActivity} />}

      {/* Network */}
      {server.network.length > 0 && (
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
          <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">Network</h3>
          <div className="space-y-2">
            {server.network.map((n, i) => (
              <div key={i} className="flex items-center justify-between gap-3">
                <span className="text-xs text-gray-500 font-mono">{n.iface}</span>
                <div className="flex gap-4 text-xs tabular-nums">
                  <span className="text-green-400">↓ {formatSpeed(n.rx)}</span>
                  <span className="text-blue-400">↑ {formatSpeed(n.tx)}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Speed Test */}
      {server.hasSpeedtest && <SpeedtestCard serverId={server.id} />}
    </div>
  )
}

// Anything under this counts as idle (background journal writes and the like).
const DISK_IDLE_BPS = 64 * 1024

function DiskActivity({ disks }: { disks: DiskIoInfo[] }) {
  const totalRead = disks.reduce((s, d) => s + d.read, 0)
  const totalWrite = disks.reduce((s, d) => s + d.write, 0)
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
      <div className="flex items-baseline justify-between gap-3 mb-3">
        <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Disk Activity</h3>
        {disks.length > 1 && (
          <div className="flex gap-4 text-[11px] tabular-nums text-gray-600">
            <span>R {formatSpeed(totalRead)}</span>
            <span>W {formatSpeed(totalWrite)}</span>
          </div>
        )}
      </div>
      <div className="space-y-2">
        {disks.map((d) => {
          const busy = d.read + d.write >= DISK_IDLE_BPS
          return (
            <div key={d.disk} className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${busy ? 'bg-amber-400' : 'bg-gray-700'}`}
                  title={busy ? 'Active' : 'Idle'}
                />
                <span className={`text-xs truncate ${busy ? 'text-gray-300' : 'text-gray-500'}`}>
                  {d.mounts.length ? d.mounts.join(', ') : d.disk}
                  {d.mounts.length > 0 && <span className="text-gray-700 font-mono"> ({d.disk})</span>}
                </span>
              </div>
              <div
                className="flex gap-4 text-xs tabular-nums shrink-0"
                title={`${d.readOps} reads/s · ${d.writeOps} writes/s`}
              >
                <span className={d.read >= DISK_IDLE_BPS ? 'text-green-400' : 'text-gray-600'}>R {formatSpeed(d.read)}</span>
                <span className={d.write >= DISK_IDLE_BPS ? 'text-orange-400' : 'text-gray-600'}>W {formatSpeed(d.write)}</span>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function SpeedtestCard({ serverId }: { serverId: string }) {
  const speedtest = useMutation({
    mutationFn: async () => (await api.get<SpeedtestResult>(`/system/servers/${serverId}/speedtest`)).data,
  })

  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Speed Test</h3>
        <button
          onClick={() => speedtest.mutate()}
          disabled={speedtest.isPending}
          className="text-xs px-2.5 py-1 rounded bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 hover:text-white transition-colors disabled:opacity-50"
        >
          {speedtest.isPending ? 'Testing…' : speedtest.isSuccess ? 'Run again' : 'Run test'}
        </button>
      </div>

      {speedtest.isPending && (
        <p className="text-xs text-gray-600">Running — this can take up to a minute…</p>
      )}

      {speedtest.isError && (
        <p className="text-xs text-red-400">{extractErrorMessage(speedtest.error) ?? 'Speed test failed'}</p>
      )}

      {speedtest.data && (
        <div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <p className="text-lg font-bold text-green-400 tabular-nums">{speedtest.data.download.toFixed(0)}</p>
              <p className="text-[10px] text-gray-600">Mbps ↓ down</p>
            </div>
            <div>
              <p className="text-lg font-bold text-blue-400 tabular-nums">{speedtest.data.upload.toFixed(0)}</p>
              <p className="text-[10px] text-gray-600">Mbps ↑ up</p>
            </div>
            <div>
              <p className="text-lg font-bold text-white tabular-nums">{speedtest.data.ping.toFixed(0)}</p>
              <p className="text-[10px] text-gray-600">ms ping</p>
            </div>
          </div>
          {(speedtest.data.server || speedtest.data.isp) && (
            <p className="text-[10px] text-gray-700 mt-2 truncate">
              {[speedtest.data.server, speedtest.data.isp].filter(Boolean).join(' · ')}
            </p>
          )}
        </div>
      )}

      {!speedtest.isPending && !speedtest.isError && !speedtest.data && (
        <p className="text-xs text-gray-600">Not run yet</p>
      )}
    </div>
  )
}

function extractErrorMessage(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'response' in err
    ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
    : undefined
}

function LogsModal({ id, name, server, onClose }: { id: string; name: string; server?: string; onClose: () => void }) {
  const { data, isLoading, error, refetch, isFetching } = useQuery<{ logs: string }>({
    queryKey: ['container-logs', server ?? 'local', id],
    queryFn: async () => (await api.get<{ logs: string }>(`/system/containers/${id}/logs`, { params: { tail: 300, server } })).data,
  })

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div
        className="bg-gray-900 border border-gray-700 rounded-xl w-full max-w-3xl shadow-2xl flex flex-col max-h-[85vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-800 shrink-0">
          <h3 className="text-white font-semibold">{name} — last 300 lines</h3>
          <div className="flex items-center gap-2">
            <button
              onClick={() => refetch()}
              disabled={isFetching}
              className="text-xs px-2 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-400 hover:text-white transition-colors disabled:opacity-50"
            >
              {isFetching ? 'Refreshing…' : 'Refresh'}
            </button>
            <button onClick={onClose} className="text-gray-500 hover:text-white transition-colors">✕</button>
          </div>
        </div>
        <div className="overflow-y-auto p-4">
          {isLoading && <p className="text-gray-600 text-sm">Loading…</p>}
          {error && <p className="text-red-400 text-sm">Failed to load logs: {extractErrorMessage(error) ?? (error as Error).message}</p>}
          {data && (
            <pre className="text-xs text-gray-400 font-mono whitespace-pre-wrap break-all">{data.logs || '(no output)'}</pre>
          )}
        </div>
      </div>
    </div>
  )
}

function ContainerSection({ title, containers, server, error }: {
  title: string
  containers: ContainerInfo[] | null
  server?: string        // monitored server id; undefined = this machine
  error?: string | null
}) {
  const queryClient = useQueryClient()
  const [confirmTarget, setConfirmTarget] = useState<string | null>(null)
  const [restartError, setRestartError] = useState<{ id: string; message: string } | null>(null)

  const restartContainer = useMutation({
    mutationFn: (id: string) => api.post(`/system/containers/${id}/restart`, null, { params: { server } }),
    onSuccess: () => {
      setConfirmTarget(null)
      queryClient.invalidateQueries({ queryKey: ['system'] })
    },
    onError: (err: unknown, id) => {
      setConfirmTarget(null)
      setRestartError({ id, message: extractErrorMessage(err) || 'Restart failed' })
      setTimeout(() => setRestartError(null), 5000)
    },
  })

  // Pull + recreate through a one-off Watchtower run; can take a few minutes.
  const [updateConfirm, setUpdateConfirm] = useState<string | null>(null)
  const [updateOutcome, setUpdateOutcome] = useState<Record<string, { ok: boolean; message: string }>>({})
  const updateContainer = useMutation({
    mutationFn: async (id: string) =>
      (await api.post<{ ok: boolean; updated: boolean; message: string }>(`/system/containers/${id}/update`, null, { params: { server } })).data,
    onMutate: () => setUpdateConfirm(null),
    onSuccess: (result, id) => {
      setUpdateOutcome((prev) => ({ ...prev, [id]: { ok: result.ok, message: result.message } }))
      if (result.ok) setUpdateResults((prev) => { const next = { ...prev }; delete next[id]; return next })
      queryClient.invalidateQueries({ queryKey: ['system'] })
    },
    onError: (err: unknown, id) =>
      setUpdateOutcome((prev) => ({ ...prev, [id]: { ok: false, message: extractErrorMessage(err) || 'Update failed' } })),
  })

  const [logsTarget, setLogsTarget] = useState<{ id: string; name: string } | null>(null)
  const [updateResults, setUpdateResults] = useState<Record<string, { updateAvailable: boolean | null; reason?: string }>>({})

  const checkUpdate = useMutation({
    mutationFn: async (id: string) =>
      (await api.get<{ updateAvailable: boolean | null; reason?: string }>(`/system/containers/${id}/update-check`, { params: { server } })).data,
    onSuccess: (result, id) => setUpdateResults((prev) => ({ ...prev, [id]: result })),
    onError: (err: unknown, id) =>
      setUpdateResults((prev) => ({ ...prev, [id]: { updateAvailable: null, reason: extractErrorMessage(err) || 'Check failed' } })),
  })

  if (!containers) {
    return (
      <section className="mb-6">
        <h2 className="section-label">{title}</h2>
        <div className="bg-gray-900 border border-red-900/60 rounded-lg px-4 py-3 text-xs text-red-400">
          Couldn't reach the Docker sidecar{error ? `: ${error}` : ''}
        </div>
      </section>
    )
  }

  return (
    <section className="mb-6">
      <div className="flex items-center justify-between mb-3">
        <h2 className="section-label mb-0">{title}</h2>
        <span className="text-xs text-gray-600">
          {containers.filter(c => c.state === 'running').length} running
          {containers.filter(c => c.state !== 'running').length > 0 &&
            ` · ${containers.filter(c => c.state !== 'running').length} stopped`}
        </span>
      </div>
      <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800">
        {containers.map((c) => {
          const stateColor =
            c.state === 'running'    ? 'bg-green-400' :
            c.state === 'paused'     ? 'bg-yellow-400' :
            c.state === 'restarting' ? 'bg-blue-400 animate-pulse' :
                                       'bg-red-500'
          // A check made by hand wins; otherwise show an update the daily check found.
          const update = updateResults[c.id] ?? (c.update?.updateAvailable && !updateOutcome[c.id]?.ok ? c.update : undefined)
          const isRestarting = restartContainer.isPending && restartContainer.variables === c.id
          return (
            <div key={c.id} className="px-4 py-2.5 flex items-center gap-3 group">
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${isRestarting ? 'bg-blue-400 animate-pulse' : stateColor}`} />
              <div className="flex-1 min-w-0 flex items-center gap-3">
                <span className="text-sm text-white font-medium truncate">{c.name}</span>
                <span className="text-xs text-gray-600 truncate hidden sm:block">{c.image}</span>
                {update?.updateAvailable === true && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-yellow-900/50 text-yellow-300 font-medium shrink-0">
                    Update available
                  </span>
                )}
                {update?.updateAvailable === true && !c.sharedNetwork && (
                  updateContainer.isPending && updateContainer.variables === c.id ? (
                    <span className="text-[10px] text-blue-300 shrink-0 animate-pulse">Updating… (pulling the new image)</span>
                  ) : updateConfirm === c.id ? (
                    <span className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => updateContainer.mutate(c.id)}
                        className="text-[10px] px-2 py-0.5 rounded bg-yellow-700 hover:bg-yellow-600 text-white font-medium"
                      >
                        Recreate with new image
                      </button>
                      <button onClick={() => setUpdateConfirm(null)} className="text-[10px] px-1.5 py-0.5 rounded bg-gray-700 text-gray-400 hover:text-white">✕</button>
                    </span>
                  ) : (
                    <button
                      onClick={() => setUpdateConfirm(c.id)}
                      disabled={updateContainer.isPending}
                      title="Pull the new image and recreate this container with the same settings (via a one-off Watchtower run)"
                      className="text-[10px] px-2 py-0.5 rounded bg-yellow-800/70 hover:bg-yellow-700 text-yellow-100 font-medium shrink-0 disabled:opacity-50"
                    >
                      Update
                    </button>
                  )
                )}
                {update?.updateAvailable === true && c.sharedNetwork && (
                  <span className="text-[10px] text-gray-600 truncate" title="Other containers use its network, so recreating it alone would cut them off">
                    Update with docker compose
                  </span>
                )}
                {updateOutcome[c.id] && (
                  <span className={`text-[10px] truncate ${updateOutcome[c.id].ok ? 'text-green-400' : 'text-red-400'}`} title={updateOutcome[c.id].message}>
                    {updateOutcome[c.id].message}
                  </span>
                )}
                {update?.updateAvailable === false && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-green-900/40 text-green-400 font-medium shrink-0">
                    Up to date
                  </span>
                )}
                {update?.updateAvailable === null && (
                  <span
                    className="text-[10px] text-gray-600 truncate"
                    title={update?.reason}
                  >
                    {update?.reason}
                  </span>
                )}
                {restartError?.id === c.id && (
                  <span className="text-xs text-red-400 truncate" title={restartError.message}>
                    Restart failed: {restartError.message}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-3 shrink-0">
                {c.ports.length > 0 && (
                  <span className="text-xs text-gray-600 font-mono hidden md:block">
                    :{c.ports.join(' :')}
                  </span>
                )}
                <span className={`text-xs tabular-nums ${
                  c.state === 'running' ? 'text-gray-500' : 'text-red-400'
                }`}>
                  {isRestarting ? 'Restarting…' : c.status}
                </span>
                <button
                  onClick={() => checkUpdate.mutate(c.id)}
                  disabled={checkUpdate.isPending && checkUpdate.variables === c.id}
                  title="Check for a newer image on the registry"
                  className="text-xs px-2 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-500 hover:text-white transition-colors opacity-0 group-hover:opacity-100 disabled:opacity-50"
                >
                  {checkUpdate.isPending && checkUpdate.variables === c.id ? '…' : 'Check update'}
                </button>
                <button
                  onClick={() => setLogsTarget({ id: c.id, name: c.name })}
                  title="View recent logs"
                  className="text-xs px-2 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-500 hover:text-white transition-colors opacity-0 group-hover:opacity-100"
                >
                  Logs
                </button>
                {confirmTarget === c.id ? (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => restartContainer.mutate(c.id)}
                      className="text-xs px-2 py-1 rounded bg-blue-700 hover:bg-blue-600 text-white transition-colors"
                    >
                      Confirm
                    </button>
                    <button
                      onClick={() => setConfirmTarget(null)}
                      className="text-xs px-1.5 py-1 rounded bg-gray-700 text-gray-400 hover:text-white transition-colors"
                    >
                      ✕
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => setConfirmTarget(c.id)}
                    disabled={isRestarting}
                    title="Restart container"
                    className="text-xs px-2 py-1 rounded bg-gray-800 hover:bg-blue-900/60 text-gray-500 hover:text-blue-300 transition-colors opacity-0 group-hover:opacity-100 disabled:opacity-50"
                  >
                    Restart
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
      {logsTarget && (
        <LogsModal id={logsTarget.id} name={logsTarget.name} server={server} onClose={() => setLogsTarget(null)} />
      )}
    </section>
  )
}

export default function System() {
  const { data, isLoading, error, dataUpdatedAt } = useQuery<SystemData>({
    queryKey: ['system'],
    queryFn: async () => (await api.get<SystemData>('/system')).data,
    refetchInterval: 15_000,
  })

  function timeAgo(ts: number) {
    const diff = Math.floor((Date.now() - ts) / 1000)
    if (diff < 5) return 'just now'
    if (diff < 60) return `${diff}s ago`
    return `${Math.floor(diff / 60)}m ago`
  }

  return (
    <div className="p-6 max-w-5xl">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold text-white mb-1">System Stats</h1>
          <p className="text-sm text-gray-500">CPU, RAM, storage, disk activity, and network for whatever servers you've configured</p>
        </div>
        {dataUpdatedAt > 0 && (
          <span className="text-xs text-gray-600">Updated {timeAgo(dataUpdatedAt)}</span>
        )}
      </div>

      {isLoading && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {[0, 1].map(i => (
            <div key={i} className="space-y-4">
              {[0, 1, 2].map(j => (
                <div key={j} className="bg-gray-900 border border-gray-800 rounded-lg h-24 animate-pulse" />
              ))}
            </div>
          ))}
        </div>
      )}

      {error && (
        <div className="bg-red-900/20 border border-red-800/50 rounded-lg px-4 py-3 text-sm text-red-400">
          Failed to load system stats
        </div>
      )}

      {data && (
        <>
          {data.servers.length === 0 ? (
            <div className="bg-gray-900 border border-gray-800 rounded-lg px-4 py-8 text-center text-sm text-gray-500 mb-6">
              No servers configured yet — add one in Settings → Monitored Servers to see live CPU/RAM/disk/network stats here.
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
              {data.servers.map((server) => (
                <div key={server.id}>
                  <h2 className="section-label">{server.name}</h2>
                  {server.host && (
                    <p className="text-xs text-gray-600 mb-3 font-mono">{server.host}</p>
                  )}
                  <ServerCard server={server} />
                </div>
              ))}
            </div>
          )}

          {/* Docker Containers: this machine's, then each server with a Docker sidecar */}
          {data.containers && (
            <ContainerSection
              title={data.remoteContainers?.length ? 'Docker Containers — MediaOps host' : 'Docker Containers'}
              containers={data.containers}
            />
          )}
          {data.remoteContainers?.map((r) => (
            <ContainerSection
              key={r.serverId}
              title={`Docker Containers — ${r.name}`}
              server={r.serverId}
              containers={r.containers}
              error={r.error}
            />
          ))}
        </>
      )}

    </div>
  )
}
