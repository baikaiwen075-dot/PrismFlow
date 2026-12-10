import { useState, type FormEvent } from 'react'
import { ArrowDown, ArrowUp, Check, FolderPlus, Pencil, Trash2, X } from 'lucide-react'
import { MANUAL_GROUP_ID, type SubscriptionGroup } from '@prismflow/core'
import { groupName, id } from '../model'
import { usePrism } from '../usePrism'
import { Button, Modal } from './ui'

export function GroupManagerDialog({ onClose }: { onClose: () => void }) {
  const { state, t, busy, saveGroups, deleteGroup, setNotice } = usePrism()
  const [newName, setNewName] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingName, setEditingName] = useState('')
  const [pendingDelete, setPendingDelete] = useState<SubscriptionGroup | null>(null)

  function createGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = newName.trim()
    if (!trimmed) return
    const next: SubscriptionGroup = {
      id: id(),
      name: trimmed,
      enabled: true,
      autoUpdateIntervalHours: 0,
      lastUpdatedAt: null,
    }
    saveGroups((groups) => [...groups, next])
    setNewName('')
    setNotice({ key: 'saved' })
  }

  function startRename(group: SubscriptionGroup) {
    setEditingId(group.id)
    setEditingName(groupName(group, t('manual')))
  }

  function commitRename(groupId: string) {
    const trimmed = editingName.trim()
    if (!trimmed) return
    saveGroups((groups) => groups.map((item) => item.id === groupId ? { ...item, name: trimmed } : item))
    setEditingId(null)
    setEditingName('')
    setNotice({ key: 'saved' })
  }

  function move(groupId: string, offset: number) {
    saveGroups((groups) => {
      const list = [...groups]
      const index = list.findIndex((item) => item.id === groupId)
      if (index < 0 || !list[index + offset]) return groups
      const [item] = list.splice(index, 1)
      list.splice(index + offset, 0, item)
      return list
    })
  }

  async function confirmDelete(removeContainedNodes: boolean) {
    if (!pendingDelete) return
    const target = pendingDelete
    setPendingDelete(null)
    await deleteGroup(target.id, removeContainedNodes)
  }

  return <Modal title={t('manageGroups')} onClose={onClose}>
    <form className="group-create-row" onSubmit={createGroup}>
      <input
        value={newName}
        placeholder={t('newGroupPlaceholder')}
        aria-label={t('newGroupPlaceholder')}
        onChange={(event) => setNewName(event.target.value)}
      />
      <Button type="submit" className="primary" disabled={!newName.trim()}>
        <FolderPlus size={15} />{t('addGroup')}
      </Button>
    </form>

    <ul className="group-manager-list" aria-label={t('manageGroups')}>
      {state.groups.map((group, index) => {
        const count = state.nodes.filter((node) => node.groupId === group.id).length
        const isEditing = editingId === group.id
        const isManual = group.id === MANUAL_GROUP_ID
        const label = groupName(group, t('manual'))

        return <li key={group.id} className="group-manager-row">
          <div className="group-manager-main">
            {isEditing ? (
              <form className="group-rename-form" onSubmit={(event) => { event.preventDefault(); commitRename(group.id) }}>
                <input
                  value={editingName}
                  autoFocus
                  aria-label={t('rename')}
                  onChange={(event) => setEditingName(event.target.value)}
                  onKeyDown={(event) => { if (event.key === 'Escape') setEditingId(null) }}
                />
                <Button type="submit" className="icon-button" title={t('save')} aria-label={t('save')}><Check size={15} /></Button>
                <Button className="icon-button" title={t('cancel')} aria-label={t('cancel')} onClick={() => setEditingId(null)}><X size={15} /></Button>
              </form>
            ) : (
              <>
                <strong>{label}</strong>
                <span className="pill neutral">{count}</span>
                <span className="group-kind">{t(group.url ? 'subscriptionGroup' : 'localGroup')}</span>
              </>
            )}
          </div>
          {!isEditing && <div className="toolbar nowrap">
            <Button className="icon-button" title={t('up')} aria-label={t('up')} disabled={index === 0}
              onClick={() => move(group.id, -1)}><ArrowUp size={15} /></Button>
            <Button className="icon-button" title={t('down')} aria-label={t('down')} disabled={index === state.groups.length - 1}
              onClick={() => move(group.id, 1)}><ArrowDown size={15} /></Button>
            <Button className="icon-button" title={t('rename')} aria-label={t('rename')}
              onClick={() => startRename(group)}><Pencil size={15} /></Button>
            {!isManual && <Button className="icon-button danger" title={t('delete')} aria-label={t('delete')} disabled={busy}
              onClick={() => setPendingDelete(group)}><Trash2 size={15} /></Button>}
          </div>}
        </li>
      })}
    </ul>

    {pendingDelete && (
      <div className="group-delete-box" role="alertdialog" aria-label={t('delete')}>
        <p>{t('deleteGroupPrompt')} <strong>{groupName(pendingDelete, t('manual'))}</strong></p>
        <div className="form-actions">
          <Button onClick={() => setPendingDelete(null)}>{t('cancel')}</Button>
          <Button onClick={() => void confirmDelete(false)}>{t('deleteGroupKeepNodes')}</Button>
          <Button className="danger" onClick={() => void confirmDelete(true)}>{t('deleteGroupAndNodes')}</Button>
        </div>
      </div>
    )}

    <div className="form-actions">
      <Button className="primary" onClick={onClose}>{t('close')}</Button>
    </div>
  </Modal>
}
