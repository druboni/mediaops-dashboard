import { useState } from 'react'
import { Outlet } from 'react-router-dom'
import { Clapperboard, Menu } from 'lucide-react'
import Sidebar from './Sidebar'

export default function Layout() {
  const [open, setOpen] = useState(false)

  return (
    <div className="app-shell flex h-screen bg-gray-950 text-white">
      {/* Mobile top bar */}
      <div className="app-topbar lg:hidden fixed top-0 left-0 right-0 z-40 h-12 bg-gray-900 border-b border-gray-800 flex items-center px-4 gap-3">
        <button
          onClick={() => setOpen(true)}
          className="text-gray-400 hover:text-white p-1 -ml-1"
          aria-label="Open menu"
        >
          <Menu className="w-5 h-5" />
        </button>
        <span className="app-logo grid place-items-center w-6 h-6 rounded-md bg-blue-600 text-white">
          <Clapperboard className="w-3.5 h-3.5" strokeWidth={2.2} />
        </span>
        <span className="font-semibold text-white tracking-tight">MediaOps</span>
      </div>

      {/* Backdrop */}
      {open && (
        <div
          className="lg:hidden fixed inset-0 z-40 bg-black/60 backdrop-blur-sm"
          onClick={() => setOpen(false)}
        />
      )}

      <Sidebar open={open} onClose={() => setOpen(false)} />

      <main className="app-main flex-1 lg:ml-60 overflow-y-auto pt-12 lg:pt-0">
        <Outlet />
      </main>
    </div>
  )
}
