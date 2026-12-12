import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogClose } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import api from '@/lib/api'
import {
  RefreshCw, Trash2, Plus, Edit3, GripVertical, AlertTriangle, X,
  ChevronsUpDown, SearchIcon,
} from 'lucide-react'

interface Group {
  name: string
  provider?: string
  display_name: string
  description: string
  max_models: number
  models: string[]
}

interface UnifiedModel {
  id: string
  display_name: string
  providers: string[]
  provider_count: number
}

function MultiModelSelect({
  models,
  selected,
  onChange,
}: {
  models: UnifiedModel[]
  selected: string[]
  onChange: (selected: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  const filtered = useMemo(() => {
    if (!search.trim()) return models
    const q = search.toLowerCase()
    return models.filter(m =>
      m.id.toLowerCase().includes(q) ||
      m.display_name.toLowerCase().includes(q)
    )
  }, [models, search])

  const toggle = (id: string) => {
    const next = selected.includes(id)
      ? selected.filter(s => s !== id)
      : [...selected, id]
    onChange(next)
  }

  const selectAll = () => onChange(filtered.map(m => m.id))
  const deselectAll = () => onChange(selected.filter(s => !filtered.find(m => m.id === s)))

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className="w-full justify-between h-auto min-h-9 px-3 py-2"
        >
          <div className="flex flex-wrap gap-1 items-center flex-1 min-w-0">
            {selected.length === 0 ? (
              <span className="text-muted-foreground text-sm">Select models...</span>
            ) : (
              <>
                {selected.slice(0, 3).map(id => (
                  <Badge key={id} variant="secondary" className="text-[10px] px-1 py-0 font-mono truncate max-w-[120px]">{id}</Badge>
                ))}
                {selected.length > 3 && (
                  <Badge variant="outline" className="text-[10px]">+{selected.length - 3} more</Badge>
                )}
              </>
            )}
          </div>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[400px] p-0" align="start">
        <div className="flex items-center border-b px-3 py-2">
          <SearchIcon className="mr-2 h-4 w-4 shrink-0 opacity-50" />
          <input
            ref={inputRef}
            className="flex h-8 w-full rounded-md bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            placeholder="Search models..."
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </div>
        <div className="flex items-center gap-2 px-3 py-1.5 border-b">
          <Button variant="ghost" size="sm" className="h-6 text-[10px]" onClick={selectAll}>Select all</Button>
          <Button variant="ghost" size="sm" className="h-6 text-[10px]" onClick={deselectAll}>Clear</Button>
          <span className="ml-auto text-[10px] text-muted-foreground">{selected.length} selected</span>
        </div>
        <ScrollArea className="h-[250px]">
          <div className="p-1">
            {filtered.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-4">No models found.</p>
            ) : (
              filtered.map(m => {
                const isSelected = selected.includes(m.id)
                return (
                  <div
                    key={m.id}
                    className="flex items-center gap-2 rounded-sm px-2 py-1.5 cursor-pointer hover:bg-accent text-sm"
                    onClick={() => toggle(m.id)}
                  >
                    <Checkbox checked={isSelected} className="pointer-events-none" />
                    <span className="font-mono text-xs flex-1 truncate">{m.display_name || m.id}</span>
                    <Badge variant="outline" className="text-[9px] px-1 py-0">{m.provider_count}p</Badge>
                  </div>
                )
              })
            )}
          </div>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}

export function GroupsPage() {
  const [groups, setGroups] = useState<Group[]>([])
  const [unifiedModels, setUnifiedModels] = useState<UnifiedModel[]>([])
  const [allProviders, setAllProviders] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [version, setVersion] = useState(0)

  // Create dialog
  const [createOpen, setCreateOpen] = useState(false)
  const [createName, setCreateName] = useState('')
  const [createDisplay, setCreateDisplay] = useState('')
  const [createDesc, setCreateDesc] = useState('')
  const [createSelected, setCreateSelected] = useState<string[]>([])
  const [createProviders, setCreateProviders] = useState<Record<string, string>>({})
  const [creating, setCreating] = useState(false)

  // Edit dialog
  const [editOpen, setEditOpen] = useState(false)
  const [editName, setEditName] = useState('')
  const [editDisplay, setEditDisplay] = useState('')
  const [editDesc, setEditDesc] = useState('')
  const [editSelected, setEditSelected] = useState<string[]>([])
  const [editProviders] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState(false)

  // Delete confirm
  const [deleteName, setDeleteName] = useState<string | null>(null)

  // Visibility toggle for group details
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})

  // Build model lookup map for provider info
  const modelMap = useMemo(() => {
    const map: Record<string, UnifiedModel> = {}
    for (const m of unifiedModels) {
      map[m.id] = m
    }
    return map
  }, [unifiedModels])

  const fetch = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [gr, mr, pr] = await Promise.all([
        api.get('/admin/groups'),
        api.get('/admin/models/unified'),
        api.get('/admin/providers'),
      ])
      setVersion(gr.data?.version ?? 0)
      const groupMap = gr.data?.groups ?? {}
      const arr = Object.entries(groupMap).map(([name, g]: [string, any]) => ({
        name,
        ...g,
      })) as Group[]
      setGroups(arr)
      setUnifiedModels(mr.data?.models ?? [])
      setAllProviders((pr.data?.providers ?? []).map((p: any) => p.name))
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { fetch() }, [])

  const handleCreate = async () => {
    if (!createName.trim()) return
    setCreating(true)
    try {
      const modelEntries = createSelected.map(id =>
        createProviders[id] ? `${createProviders[id]}/${id}` : id
      )
      await api.post('/admin/groups', {
        name: createName.trim(),
        display_name: createDisplay.trim() || createName.trim(),
        description: createDesc.trim(),
        models: modelEntries,
      })
      setCreateOpen(false)
      setCreateName(''); setCreateDisplay(''); setCreateDesc(''); setCreateSelected([]); setCreateProviders({})
      fetch()
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    } finally {
      setCreating(false)
    }
  }

  const openEdit = (g: Group) => {
    setEditName(g.name)
    setEditDisplay(g.display_name || g.name)
    setEditDesc(g.description || '')
    setEditSelected(g.models || [])
    setEditOpen(true)
  }

  const handleEdit = async () => {
    setEditing(true)
    try {
      const modelEntries = editSelected.map(id =>
        editProviders[id] ? `${editProviders[id]}/${id}` : id
      )
      await api.put(`/admin/groups/${editName}`, {
        expected_version: version,
        display_name: editDisplay.trim(),
        description: editDesc.trim(),
        models: modelEntries,
      })
      setEditOpen(false)
      fetch()
    } catch (e: any) {
      if (e?.response?.status === 409) {
        await fetch()
        setError('Version conflict — reloaded. Please try editing again.')
      } else {
        setError(e?.response?.data?.error?.message ?? e.message)
      }
    } finally {
      setEditing(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteName) return
    try {
      await api.delete(`/admin/groups/${deleteName}`)
      setDeleteName(null)
      fetch()
    } catch (e: any) {
      setError(e?.response?.data?.error?.message ?? e.message)
    }
  }

  const toggleExpand = (name: string) => {
    setExpandedGroups(prev => ({ ...prev, [name]: !prev[name] }))
  }

  return (
    <>
      <Header>
        <div className="flex-1" />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>
      <Main>
        <div className="flex items-center justify-between mb-4">
          <h1 className="text-2xl font-bold tracking-tight">Groups</h1>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => {
              setCreateName(''); setCreateDisplay(''); setCreateDesc(''); setCreateSelected([]); setCreateOpen(true)
            }}>
              <Plus className="h-4 w-4 mr-1" /> Create Group
            </Button>
            <Button size="sm" variant="outline" onClick={fetch} disabled={loading}>
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </Button>
          </div>
        </div>

        {error && (
          <Card className="border-destructive mb-4">
            <CardContent className="flex items-center justify-between py-3 text-destructive text-sm">
              <div className="flex items-center gap-2"><AlertTriangle className="h-4 w-4" />{error}</div>
              <Button variant="ghost" size="icon" onClick={() => setError(null)}><X className="h-4 w-4" /></Button>
            </CardContent>
          </Card>
        )}

        <div className="text-xs text-muted-foreground mb-3">Version: {version}</div>

        {loading ? (
          <p className="text-muted-foreground text-sm">Loading…</p>
        ) : groups.length === 0 ? (
          <p className="text-muted-foreground text-sm">No groups defined yet.</p>
        ) : (
          <div className="space-y-2">
            {groups.map((g) => {
              const isExpanded = expandedGroups[g.name] ?? false
              return (
                <Card key={g.name} className="cursor-pointer" onClick={() => toggleExpand(g.name)}>
                  <CardContent className="py-3 px-4">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2 min-w-0">
                        <GripVertical className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                        <div>
                          <span className="font-medium text-sm">{g.display_name || g.name}</span>
                          <span className="text-xs text-muted-foreground ml-2">({g.name})</span>
                        </div>
                        <Badge variant="secondary" className="text-[10px]">{g.models?.length ?? 0} models</Badge>
                      </div>
                      <div className="flex items-center gap-1" onClick={e => e.stopPropagation()}>
                        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => openEdit(g)}>
                          <Edit3 className="h-3 w-3 mr-1" /> Edit
                        </Button>
                        <Button size="sm" variant="ghost" className="h-7 text-xs text-destructive hover:text-destructive"
                          onClick={() => setDeleteName(g.name)}>
                          <Trash2 className="h-3 w-3" />
                        </Button>
                      </div>
                    </div>
                    {g.description && (
                      <p className="text-xs text-muted-foreground mt-1 ml-6">{g.description}</p>
                    )}
                    {isExpanded && g.models?.length > 0 && (
                      <div className="mt-2 ml-6 space-y-1">
                        {g.models.map(modelId => {
                          const info = modelMap[modelId]
                          return (
                            <div key={modelId} className="flex items-center gap-2 text-xs">
                              <Badge variant="outline" className="text-[10px] px-1 py-0 font-mono">{modelId}</Badge>
                              {info && (
                                <span className="text-muted-foreground">
                                  {info.provider_count} provider{info.provider_count !== 1 ? 's' : ''}
                                  {info.providers && info.providers.length > 0 && (
                                    <span className="ml-1">
                                      ({info.providers.slice(0, 3).join(', ')}{info.providers.length > 3 ? '...' : ''})
                                    </span>
                                  )}
                                </span>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </CardContent>
                </Card>
              )
            })}
          </div>
        )}

        {/* Create Group Dialog */}
        <Dialog open={createOpen} onOpenChange={setCreateOpen}>
          <DialogContent className="max-w-lg">
            <DialogHeader><DialogTitle>Create Group</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div>
                <Label>Name (slug)</Label>
                <Input value={createName} onChange={e => setCreateName(e.target.value)} placeholder="my-group" />
              </div>
              <div>
                <Label>Display Name</Label>
                <Input value={createDisplay} onChange={e => setCreateDisplay(e.target.value)} placeholder="My Group" />
              </div>
              <div>
                <Label>Description</Label>
                <Input value={createDesc} onChange={e => setCreateDesc(e.target.value)} placeholder="Optional description" />
              </div>
              <div>
                <Label>Models</Label>
                <MultiModelSelect
                  models={unifiedModels}
                  selected={createSelected}
                  onChange={(sel) => {
                    setCreateSelected(sel)
                    // Remove provider selections for unselected models
                    const next = { ...createProviders }
                    for (const k of Object.keys(next)) {
                      if (!sel.includes(k)) delete next[k]
                    }
                    setCreateProviders(next)
                  }}
                />
                {createSelected.length > 0 && (
                  <div className="mt-2 space-y-2 max-h-40 overflow-y-auto border rounded-md p-2">
                    <Label className="text-xs text-muted-foreground">Provider per model (optional)</Label>
                    {createSelected.map(id => (
                      <div key={id} className="flex items-center gap-2">
                        <span className="text-xs font-mono flex-1 truncate">{id}</span>
                        <Select value={createProviders[id] || ''} onValueChange={v => setCreateProviders(prev => ({ ...prev, [id]: v || '' }))}>
                          <SelectTrigger className="h-7 text-xs w-[160px]">
                            <SelectValue placeholder="All providers" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="">All providers</SelectItem>
                            {(modelMap[id]?.providers || allProviders).map(p => (
                              <SelectItem key={p} value={p}>{p}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <DialogFooter>
              <DialogClose asChild><Button variant="outline" size="sm">Cancel</Button></DialogClose>
              <Button size="sm" onClick={handleCreate} disabled={creating || !createName.trim()}>
                {creating ? 'Creating...' : 'Create'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Edit Group Dialog */}
        <Dialog open={editOpen} onOpenChange={setEditOpen}>
          <DialogContent className="max-w-lg">
            <DialogHeader><DialogTitle>Edit Group: {editName}</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div>
                <Label>Display Name</Label>
                <Input value={editDisplay} onChange={e => setEditDisplay(e.target.value)} />
              </div>
              <div>
                <Label>Description</Label>
                <Input value={editDesc} onChange={e => setEditDesc(e.target.value)} />
              </div>
              <div>
                <Label>Models</Label>
                <MultiModelSelect
                  models={unifiedModels}
                  selected={editSelected}
                  onChange={setEditSelected}
                />
              </div>
            </div>
            <DialogFooter>
              <DialogClose asChild><Button variant="outline" size="sm">Cancel</Button></DialogClose>
              <Button size="sm" onClick={handleEdit} disabled={editing}>
                {editing ? 'Saving...' : 'Save Changes'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Delete Confirmation */}
        <Dialog open={!!deleteName} onOpenChange={() => setDeleteName(null)}>
          <DialogContent>
            <DialogHeader><DialogTitle>Delete Group</DialogTitle></DialogHeader>
            <p className="text-sm">
              Are you sure you want to delete <strong>{deleteName}</strong>? This cannot be undone.
            </p>
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setDeleteName(null)}>Cancel</Button>
              <Button variant="destructive" size="sm" onClick={handleDelete}>Delete</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </Main>
    </>
  )
}