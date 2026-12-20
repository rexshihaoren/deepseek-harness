import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { describe, expect, it } from 'vitest'
import { computeSiblingRelocations } from '../src/client/relocate-siblings.ts'

const ws = (id: string, path: string): WorkspaceView => ({
  workspaceId: id as WorkspaceId,
  path,
  title: id,
  sessionIds: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
})

describe('computeSiblingRelocations', () => {
  it('detects sibling workspaces sharing a moved POSIX parent folder', () => {
    const workspaces = [
      ws('alpha', '/old-parent/alpha'),
      ws('beta', '/old-parent/beta'),
      ws('nested', '/old-parent/sub/gamma'),
      ws('other', '/elsewhere/delta'),
    ]
    expect(computeSiblingRelocations('alpha' as WorkspaceId, '/old-parent/alpha/', '/new-parent/alpha', workspaces)).toEqual({
      oldParent: '/old-parent',
      newParent: '/new-parent',
      siblings: [
        { workspaceId: 'beta', title: 'beta', fromPath: '/old-parent/beta', toPath: '/new-parent/beta' },
        { workspaceId: 'nested', title: 'nested', fromPath: '/old-parent/sub/gamma', toPath: '/new-parent/sub/gamma' },
      ],
    })
  })

  it('detects sibling workspaces sharing a moved Windows parent folder', () => {
    const workspaces = [
      ws('alpha', 'D:\\old-parent\\alpha'),
      ws('beta', 'D:\\old-parent\\beta'),
    ]
    expect(computeSiblingRelocations('alpha' as WorkspaceId, 'D:\\old-parent\\alpha', 'E:\\new-parent\\alpha', workspaces)).toEqual({
      oldParent: 'D:\\old-parent',
      newParent: 'E:\\new-parent',
      siblings: [
        { workspaceId: 'beta', title: 'beta', fromPath: 'D:\\old-parent\\beta', toPath: 'E:\\new-parent\\beta' },
      ],
    })
  })

  it('returns null for roots, unchanged parents, renamed leaf folders, or workspaces with no siblings', () => {
    const single = [ws('alpha', '/old/alpha')]
    expect(computeSiblingRelocations('alpha' as WorkspaceId, '/', '/new', single)).toBeNull()
    expect(computeSiblingRelocations('alpha' as WorkspaceId, 'C:\\', 'D:\\', single)).toBeNull()
    expect(computeSiblingRelocations('alpha' as WorkspaceId, '/old/alpha', '/old/alpha', single)).toBeNull()
    expect(computeSiblingRelocations('alpha' as WorkspaceId, '/old/alpha', '/new/renamed', single)).toBeNull()
    expect(computeSiblingRelocations('alpha' as WorkspaceId, '/old/alpha', '/new/alpha', single)).toBeNull()
  })
})
