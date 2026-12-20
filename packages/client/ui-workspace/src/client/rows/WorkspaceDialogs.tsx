/** Workspace rename, relocation, and removal dialogs, keyed by their captured request. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceActionRequest, WorkspaceBrowserProps } from '../contract/slots.ts'
import { computeSiblingRelocations } from '../relocate-siblings.ts'
import css from './WorkspaceBrowser.module.css'

type Props = Pick<
  WorkspaceBrowserProps,
  'renameWorkspace' | 'relocateWorkspace' | 'relocateWorkspaces' | 'deleteWorkspace' | 'settleWorkspaceAction' | 't'
> & {
  request: WorkspaceActionRequest
  workspaces: readonly WorkspaceView[]
}

/** @param props - captured request, current Workspace list, and existing mutations. @returns the active dialog. */
export function WorkspaceDialogs({
  request,
  workspaces,
  renameWorkspace,
  relocateWorkspace,
  relocateWorkspaces,
  deleteWorkspace,
  settleWorkspaceAction,
  t,
}: Props) {
  const composingRef = useRef(false)
  const renameTarget = request.action === 'rename' ? request : null
  const [renameDraft, setRenameDraft] = useState(request.displayTitle)
  const [renaming, setRenaming] = useState(false)
  const [renameError, setRenameError] = useState<string | null>(null)
  const renameTrimmed = renameDraft.trim()
  // Self is excluded by identity, not by title: the draft is seeded with the
  // localized label, which for an automatically titled Workspace equals its
  // own displayed title without being a conflict with itself.
  const renameDuplicate = renameTarget !== null && renameTrimmed !== ''
    && workspaces.some(w => w.workspaceId !== renameTarget.workspaceId && w.title === renameTrimmed)
  const renameBlocked = renaming || renameTrimmed === ''
    || renameTarget === null || renameTrimmed === renameTarget.storedTitle || renameDuplicate
  const closeRename = useCallback((): void => {
    if (renaming) return
    settleWorkspaceAction()
    setRenameError(null)
  }, [renaming, settleWorkspaceAction])
  const confirmRename = useCallback((): void => {
    if (renameBlocked) return
    setRenaming(true)
    setRenameError(null)
    renameWorkspace(renameTarget.workspaceId, renameTrimmed).then(() => {
      setRenaming(false)
      settleWorkspaceAction()
    }).catch((reason: unknown) => {
      setRenaming(false)
      setRenameError(reason instanceof Error ? reason.message : String(reason))
    })
  }, [renameBlocked, renameTarget, renameTrimmed, renameWorkspace, settleWorkspaceAction])

  const relocateTarget = request.action === 'relocate' ? request : null
  const relocateOriginPath = relocateTarget?.currentPath ?? ''
  const [relocateDraft, setRelocateDraft] = useState(relocateOriginPath)
  const [includeSiblings, setIncludeSiblings] = useState(true)
  const [relocating, setRelocating] = useState(false)
  const [relocateError, setRelocateError] = useState<string | null>(null)
  const relocateTrimmed = relocateDraft.trim()
  const siblingPlan = useMemo(
    () => relocateTarget === null
      ? null
      : computeSiblingRelocations(relocateTarget.workspaceId, relocateOriginPath, relocateTrimmed, workspaces),
    [relocateTarget, relocateOriginPath, relocateTrimmed, workspaces],
  )
  const activeSiblings = includeSiblings && siblingPlan !== null ? siblingPlan.siblings : []
  const batchIds = useMemo(
    () => new Set<WorkspaceId>(
      relocateTarget === null ? [] : [relocateTarget.workspaceId, ...activeSiblings.map(s => s.workspaceId)],
    ),
    [relocateTarget, activeSiblings],
  )
  const relocateDuplicate = relocateTarget !== null && relocateTrimmed !== ''
    && workspaces.some(w => !batchIds.has(w.workspaceId) && w.path === relocateTrimmed)
  const relocateBlocked = relocating || relocateTrimmed === ''
    || relocateTarget === null || relocateTrimmed === relocateOriginPath || relocateDuplicate
  const closeRelocate = useCallback((): void => {
    if (relocating) return
    settleWorkspaceAction()
    setRelocateError(null)
  }, [relocating, settleWorkspaceAction])
  const confirmRelocate = useCallback((): void => {
    if (relocateBlocked) return
    setRelocating(true)
    setRelocateError(null)
    const operation = activeSiblings.length > 0
      ? relocateWorkspaces([
        { workspaceId: relocateTarget.workspaceId, path: relocateTrimmed },
        ...activeSiblings.map(sibling => ({ workspaceId: sibling.workspaceId, path: sibling.toPath })),
      ])
      : relocateWorkspace(relocateTarget.workspaceId, relocateTrimmed)
    operation.then(() => {
      setRelocating(false)
      settleWorkspaceAction()
    }).catch((reason: unknown) => {
      setRelocating(false)
      setRelocateError(reason instanceof Error ? reason.message : String(reason))
    })
  }, [
    relocateBlocked,
    activeSiblings,
    relocateTarget,
    relocateTrimmed,
    relocateWorkspace,
    relocateWorkspaces,
    settleWorkspaceAction,
  ])

  const deleteTarget = request.action === 'delete' ? request : null
  const [deleting, setDeleting] = useState(false)
  const [deleteCommittedId, setDeleteCommittedId] = useState<WorkspaceId | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  useEffect(() => {
    if (deleteCommittedId === null
      || workspaces.some(workspace => workspace.workspaceId === deleteCommittedId)) return
    setDeleting(false)
    setDeleteCommittedId(null)
    settleWorkspaceAction()
  }, [deleteCommittedId, workspaces, settleWorkspaceAction])
  const closeDelete = useCallback((): void => {
    if (deleting) return
    settleWorkspaceAction()
    setDeleteError(null)
  }, [deleting, settleWorkspaceAction])
  const confirmDelete = useCallback((): void => {
    /* v8 ignore next -- the Modal is absent without a target and its button is disabled while deleting. */
    if (deleting || deleteTarget === null) return
    setDeleting(true)
    setDeleteCommittedId(null)
    setDeleteError(null)
    deleteWorkspace(deleteTarget.workspaceId).then(() => {
      // Keep the confirmation pending until this component has rendered the
      // committed list projection without the deleted id. Closing earlier
      // exposes one stale React frame to the next Create Workspace gesture.
      setDeleteCommittedId(deleteTarget.workspaceId)
    }).catch((reason: unknown) => {
      setDeleting(false)
      setDeleteError(reason instanceof Error ? reason.message : String(reason))
    })
  }, [deleteTarget, deleteWorkspace, deleting])

  const siblingCount = siblingPlan?.siblings.length ?? 0
  const siblingLabelKey = siblingCount === 1 ? 'relocate.siblings.one' : 'relocate.siblings.other'

  return <>
    <Modal
      open={renameTarget !== null}
      onClose={closeRename}
      closeLabel={t('close')}
      title={t('rename.workspace.title')}
      footer={(
        <>
          <Button variant="outline" disabled={renaming} onClick={closeRename}>{t('cancel')}</Button>
          <Button variant="primary" disabled={renameBlocked} onClick={confirmRename}>{t('rename')}</Button>
        </>
      )}
    >
      <input
        className={css.renameInput}
        value={renameDraft}
        aria-label={t('field.workspaceName')}
        data-modal-autofocus
        disabled={renaming}
        onFocus={(e) => { e.target.select() }}
        onChange={(e) => { setRenameDraft(e.target.value); setRenameError(null) }}
        onCompositionStart={() => { composingRef.current = true }}
        onCompositionEnd={() => { composingRef.current = false }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !composingRef.current) {
            e.preventDefault()
            confirmRename()
          }
        }}
      />
      {renameDuplicate && (
        <div className={css.renameError} role="alert">{t('conflict.named', { name: renameTrimmed })}</div>
      )}
      {renameError !== null && <div className={css.renameError} role="alert">{renameError}</div>}
    </Modal>

    <Modal
      open={relocateTarget !== null}
      onClose={closeRelocate}
      closeLabel={t('close')}
      title={t('relocate.workspace.title')}
      {...relocateTarget === null
        ? {}
        : { description: t('relocate.desc', { name: relocateTarget.displayTitle }) }}
      footer={(
        <>
          <Button variant="outline" disabled={relocating} onClick={closeRelocate}>{t('cancel')}</Button>
          <Button variant="primary" disabled={relocateBlocked} onClick={confirmRelocate}>{t('relocate')}</Button>
        </>
      )}
    >
      <input
        className={css.renameInput}
        value={relocateDraft}
        aria-label={t('field.workspacePath')}
        data-modal-autofocus
        disabled={relocating}
        onFocus={(e) => { e.target.select() }}
        onChange={(e) => { setRelocateDraft(e.target.value); setRelocateError(null) }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            confirmRelocate()
          }
        }}
      />
      {siblingPlan !== null && (
        <label className={css.relocateBatchOption}>
          <input
            type="checkbox"
            checked={includeSiblings}
            disabled={relocating}
            onChange={(e) => { setIncludeSiblings(e.target.checked); setRelocateError(null) }}
          />
          <span>{t(siblingLabelKey, { n: siblingCount })}</span>
        </label>
      )}
      {relocateDuplicate && (
        <div className={css.renameError} role="alert">{t('conflict.path')}</div>
      )}
      {relocateError !== null && <div className={css.renameError} role="alert">{relocateError}</div>}
    </Modal>

    <Modal
      open={deleteTarget !== null}
      onClose={closeDelete}
      closeLabel={t('close')}
      title={t('delete.workspace')}
      {...deleteTarget === null
        ? {}
        : { description: t('delete.desc', { name: deleteTarget.displayTitle }) }}
      footer={(
        <>
          <Button variant="outline" disabled={deleting} onClick={closeDelete}>{t('cancel')}</Button>
          <Button
            variant="outline"
            className={css.deleteAction}
            disabled={deleting}
            onClick={confirmDelete}
          >
            {t('delete.workspace')}
          </Button>
        </>
      )}
    >
      {deleting && <div className={css.deleteStatus} role="status">{t('delete.pending')}</div>}
      {deleteError !== null && <div className={css.renameError} role="alert">{deleteError}</div>}
    </Modal>
  </>
}
