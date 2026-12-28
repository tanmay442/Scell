import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, FilePlus, FolderPlus, ListCollapse, RefreshCw, Check, X } from 'lucide-react'
import { platform } from '../platform'
import { vfsPath } from '../vfs/types'
import { downloadVfsFile } from './download'
import { workspaceActions } from './workspace-store'
import { FileIcon } from './file-icon'
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from './ContextMenu'
import { GitPanel } from './GitPanel'

type TreeFile = { name: string; path: string; dir: false }
type TreeDir = { name: string; path: string; dir: true; children: TreeEntry[] }
type TreeEntry = TreeFile | TreeDir

/** Build ONLY currently visible (root + expanded) directories directly from VFS.
 * Avoids enumerating and sorting 10,000+ collapsed node_modules/.git files on every mutation. */
function buildVisibleTree(vfs: ReturnType<typeof platform>['vfs'], expanded: ReadonlySet<string>): TreeDir {
  const buildDir = (path: string, name: string): TreeDir => {
    const children: TreeEntry[] = []
    if (path === '/' || expanded.has(path)) {
      let names: string[]
      try {
        names = vfs.readDir(path)
      } catch {
        names = []
      }
      const base = path === '/' ? '' : path
      for (let i = 0; i < names.length; i++) {
        const childName = names[i]
        const childPath = `${base}/${childName}`
        if (vfs.isDir(childPath)) {
          children.push(buildDir(childPath, childName))
        } else {
          children.push({ name: childName, path: childPath, dir: false })
        }
      }
      children.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
    }
    return { name, path, dir: true, children }
  }
  return buildDir('/', '')
}

type Editing =
  | { mode: 'create-file'; dir: string }
  | { mode: 'create-dir'; dir: string }
  | { mode: 'rename'; path: string; dir: boolean }
  | null

export function Sidebar({ view }: { view: 'explorer' | 'git' | 'agent' }) {
  if (view === 'git') {
    return (
      <aside className="sidebar">
        <GitPanel />
      </aside>
    )
  }
  return <Explorer />
}

const HOME = '/home/user'
const PROJECT = `${HOME}/project`

function Explorer() {
  const { vfs, bus } = platform()
  const [vfsVersion, setVfsVersion] = useState(0)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['/home', HOME, PROJECT]))
  const [editing, setEditing] = useState<Editing>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [menu, setMenu] = useState<ContextMenuState | null>(null)

  useEffect(() => {
    return bus.on('vfs:changed', () => setVfsVersion((v) => v + 1))
  }, [bus])

  const tree = useMemo(() => buildVisibleTree(vfs, expanded), [vfs, expanded, vfsVersion])

  const toggleDir = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const beginCreate = (dir: string, kind: 'file' | 'dir') => {
    setExpanded((prev) => new Set(prev).add(dir))
    setEditing(kind === 'file' ? { mode: 'create-file', dir } : { mode: 'create-dir', dir })
  }

  const commitCreate = (dir: string, kind: 'file' | 'dir', name: string): boolean => {
    const trimmed = name.trim()
    if (!trimmed) return true
    const path = vfsPath.join(dir, trimmed)
    if (vfs.exists(path)) {
      // never truncate: keep the input open and say why
      platform().bus.emit('app:status', { message: `'${trimmed}' already exists`, tone: 'error' })
      return false
    }
    try {
      if (kind === 'file') {
        vfs.write(path, '')
        workspaceActions.openFile(path)
      } else {
        vfs.mkdir(path)
      }
    } catch (err) {
      platform().bus.emit('app:status', { message: `cannot create '${trimmed}': ${err instanceof Error ? err.message : String(err)}`, tone: 'error' })
      return false
    }
    return true
  }

  const commitRename = (path: string, name: string): boolean => {
    const trimmed = name.trim()
    if (!trimmed) return true
    const to = vfsPath.join(vfsPath.dirname(path), trimmed)
    if (to === path) return true
    try {
      vfs.rename(path, to)
    } catch (err) {
      platform().bus.emit('app:status', { message: `cannot rename: ${err instanceof Error ? err.message : String(err)}`, tone: 'error' })
      return false
    }
    return true
  }

  const confirmDeleteRow = (
    <span className="row-confirm">
      <button className="confirm-yes" title="Confirm delete" onClick={() => { if (confirmDelete) vfs.delete(confirmDelete); setConfirmDelete(null) }}>
        <Check size={13} />
      </button>
      <button className="confirm-no" title="Cancel" onClick={() => setConfirmDelete(null)}>
        <X size={13} />
      </button>
    </span>
  )

  const itemMenu = (entry: TreeEntry): ContextMenuItem[] => {
    const parentDir = vfsPath.dirname(entry.path)
    return entry.dir
      ? [
          { label: 'New File', onClick: () => beginCreate(entry.path, 'file') },
          { label: 'New Folder', onClick: () => beginCreate(entry.path, 'dir') },
          { label: 'Rename', onClick: () => setEditing({ mode: 'rename', path: entry.path, dir: true }) },
          { label: 'Delete', danger: true, onClick: () => setConfirmDelete(entry.path) },
          { label: 'Copy Path', onClick: () => void navigator.clipboard?.writeText(entry.path).catch(() => {}) },
        ]
      : [
          { label: 'New File', onClick: () => beginCreate(parentDir, 'file') },
          { label: 'Rename', onClick: () => setEditing({ mode: 'rename', path: entry.path, dir: false }) },
          { label: 'Download', onClick: () => downloadVfsFile(entry.path) },
          { label: 'Delete', danger: true, onClick: () => setConfirmDelete(entry.path) },
          { label: 'Copy Path', onClick: () => void navigator.clipboard?.writeText(entry.path).catch(() => {}) },
        ]
  }

  const renderEntry = (entry: TreeEntry, depth: number) => {
    const isExpanded = expanded.has(entry.path)
    const isRenameTarget = editing !== null && editing.mode === 'rename' && editing.path === entry.path

    if (isRenameTarget) {
      return (
        <NameInput
          key={`edit-${entry.path}`}
          depth={depth}
          defaultValue={entry.name}
          placeholder={editing!.dir ? 'folder name' : 'file name'}
          onCommit={(name) => {
            if (commitRename(entry.path, name) !== false) setEditing(null)
          }}
          onCancel={() => setEditing(null)}
        />
      )
    }

    return (
      <div key={entry.path}>
        <div
          className={`tree-row ${entry.dir ? 'is-dir' : 'is-file'}`}
          style={{ paddingLeft: 8 + depth * 14 }}
          onClick={() => (entry.dir ? toggleDir(entry.path) : workspaceActions.openFile(entry.path))}
          onContextMenu={(e) => {
            e.preventDefault()
            setMenu({ x: e.clientX, y: e.clientY, items: itemMenu(entry) })
          }}
        >
          <span className="tree-chevron">
            {entry.dir ? (isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />) : null}
          </span>
          {entry.dir ? (
            <span className="tree-folder-name">{entry.name}</span>
          ) : (
            <>
              <FileIcon path={entry.path} />
              <span className="tree-file-name">{entry.name}</span>
            </>
          )}
          {confirmDelete === entry.path ? confirmDeleteRow : null}
        </div>
        {entry.dir && isExpanded ? (
          <div className="tree-children">
            {entry.children.map((child) => renderEntry(child, depth + 1))}
            {editing !== null && (editing.mode === 'create-file' || editing.mode === 'create-dir') && editing.dir === entry.path ? (
              <NameInput
                depth={depth + 1}
                defaultValue=""
                placeholder={editing.mode === 'create-file' ? 'file name' : 'folder name'}
                onCommit={(name) => {
                  if (commitCreate(entry.path, editing.mode === 'create-file' ? 'file' : 'dir', name) !== false) {
                    setEditing(null)
                  }
                }}
                onCancel={() => setEditing(null)}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <aside
      className="sidebar"
      onContextMenu={(e) => {
        if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('sidebar-body')) {
          e.preventDefault()
          setMenu({
            x: e.clientX,
            y: e.clientY,
            items: [
              { label: 'New File', onClick: () => beginCreate(PROJECT, 'file') },
              { label: 'New Folder', onClick: () => beginCreate(PROJECT, 'dir') },
            ],
          })
        }
      }}
    >
      <div className="sidebar-header">
        <span>EXPLORER</span>
        <span className="sidebar-actions">
          <button title="New File" onClick={() => beginCreate(PROJECT, 'file')}>
            <FilePlus size={14} />
          </button>
          <button title="New Folder" onClick={() => beginCreate(PROJECT, 'dir')}>
            <FolderPlus size={14} />
          </button>
          <button title="Collapse All" onClick={() => setExpanded(new Set())}>
            <ListCollapse size={14} />
          </button>
          <button title="Refresh" onClick={() => setVfsVersion((v) => v + 1)}>
            <RefreshCw size={14} />
          </button>
        </span>
      </div>
      <div className="sidebar-body">
        {tree.children.length === 0 && editing === null ? (
          <div className="sidebar-empty">
            Empty workspace — create a file
            <button className="linkish" onClick={() => beginCreate(PROJECT, 'file')}>
              here
            </button>
            , or right-click for more.
          </div>
        ) : null}
        {tree.children.map((child) => renderEntry(child, 0))}
        {editing !== null && (editing.mode === 'create-file' || editing.mode === 'create-dir') && editing.dir === PROJECT ? (
          <NameInput
            depth={0}
            defaultValue=""
            placeholder={editing.mode === 'create-file' ? 'file name' : 'folder name'}
            onCommit={(name) => {
              if (commitCreate('/', editing.mode === 'create-file' ? 'file' : 'dir', name) !== false) {
                setEditing(null)
              }
            }}
            onCancel={() => setEditing(null)}
          />
        ) : null}
      </div>
      {menu ? <ContextMenu state={menu} onClose={() => setMenu(null)} /> : null}
    </aside>
  )
}

function NameInput({
  depth,
  defaultValue,
  placeholder,
  onCommit,
  onCancel,
}: {
  depth: number
  defaultValue: string
  placeholder: string
  onCommit(name: string): void
  onCancel(): void
}) {
  const ref = useRef<HTMLInputElement>(null)
  const done = useRef(false)
  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])
  // Enter/Escape/blur can all fire for one dismissal (Escape then blur is
  // the classic double-fire that created stray files) — run exactly once
  const commit = (value: string) => {
    if (done.current) return
    done.current = true
    onCommit(value)
  }
  const cancel = () => {
    if (done.current) return
    done.current = true
    onCancel()
  }
  return (
    <div className="tree-row name-input-row" style={{ paddingLeft: 8 + depth * 14 }}>
      <input
        ref={ref}
        className="name-input"
        defaultValue={defaultValue}
        placeholder={placeholder}
        spellCheck={false}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit((e.target as HTMLInputElement).value)
          if (e.key === 'Escape') cancel()
        }}
        onBlur={(e) => commit(e.target.value)}
        onClick={(e) => e.stopPropagation()}
      />
    </div>
  )
}
