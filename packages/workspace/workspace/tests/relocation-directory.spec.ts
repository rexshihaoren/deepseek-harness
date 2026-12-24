import { realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { relocationDirectory, WorkspaceInvalidPathError } from '../src/paths.ts'

vi.mock('node:fs/promises', { spy: true })

describe('relocation destination', () => {
  const path = resolve('destination')

  it.each(['relative', `${path}\0`])('rejects invalid input %j before filesystem access', async (invalid) => {
    await expect(relocationDirectory(invalid)).rejects.toBeInstanceOf(WorkspaceInvalidPathError)
    expect(realpath).not.toHaveBeenCalled()
  })

  it.each(['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG', 'EINVAL'])('preserves %s as the cause of an invalid destination', async (code) => {
    const cause = Object.assign(new Error(code), { code })
    vi.mocked(realpath).mockRejectedValueOnce(cause)
    await expect(relocationDirectory(path)).rejects.toMatchObject({ name: 'WorkspaceInvalidPathError', path, cause })
  })

  it('rejects a non-directory path with WorkspaceInvalidPathError', async () => {
    vi.mocked(realpath).mockResolvedValueOnce(path)
    vi.mocked(stat).mockResolvedValueOnce({ isDirectory: () => false } as never)
    await expect(relocationDirectory(path)).rejects.toMatchObject({
      name: 'WorkspaceInvalidPathError',
      path,
    })
  })

  it('propagates a filesystem outage inspecting a valid path', async () => {
    vi.mocked(realpath).mockResolvedValueOnce(path)
    const failure = Object.assign(new Error('metadata unavailable'), { code: 'EIO' })
    vi.mocked(stat).mockRejectedValueOnce(failure)
    await expect(relocationDirectory(path)).rejects.toBe(failure)
  })
})
