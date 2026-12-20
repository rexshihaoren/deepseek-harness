// Web e2e integration proof for Discussion #14969: physically renaming a parent
// folder containing sibling Workspaces, refusing missing-directory Session
// creation instead of creating an empty twin folder (#14511), relocating both
// sibling Workspaces in one batch through the real Workspace menu & modal,
// recovering the existing Session's working directory and cold file scope,
// forking cleanly onto the relocated Workspace, and surviving browser reload.
import { access, mkdir, realpath, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import {
  acknowledgeReloadConnectionLoss,
  launchWebScaffold,
  watchConsole,
  type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    // Missing path is expected after moving the folder on disk.
    return false
  }
}

describe('web e2e: workspace relocation after folder move (Discussion #14969)', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  let oldParent: string
  let newParent: string
  let oldAlpha: string
  let oldBeta: string
  let newAlpha: string
  let newBeta: string
  const seededId = brandString<SessionId>('reloc-web-e2e-main')

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const base = await realpath(scaffold.workspaceCwd)
    oldParent = join(base, 'old-parent')
    newParent = join(base, 'new-parent')
    oldAlpha = join(oldParent, 'alpha')
    oldBeta = join(oldParent, 'beta')
    newAlpha = join(newParent, 'alpha')
    newBeta = join(newParent, 'beta')

    await mkdir(oldAlpha, { recursive: true })
    await mkdir(oldBeta, { recursive: true })
    await writeFile(join(oldAlpha, 'notes.md'), '# relocated vault\n')
    await writeFile(join(oldBeta, 'readme.md'), '# sibling project\n')

    const wsAlpha = await scaffold.ctx.workspaceRegistry.create(oldAlpha)
    await scaffold.ctx.workspaceRegistry.create(oldBeta)

    // Persist a genuinely cold zstd-compressed JSONL Session inside oldAlpha (never opened live).
    const now = Date.now() - 60_000
    const handle = await scaffold.ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: seededId,
      createdAt: now,
      isSeeded: false,
      cwd: oldAlpha,
      delegationDepth: 0,
    })
    const events: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(0), time: now + 1, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: SessionSeq(1),
        time: now + 2,
        data: createUserMessage({ content: [{ type: 'text', text: 'do step 2' }], source: { kind: 'user' } }),
        surfaceOp: 'append',
      },
      { type: 'turn/end', seq: SessionSeq(2), time: now + 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    await handle.append(events)
    await handle.close()
    await wsAlpha.attachSession(seededId)

    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await page.locator('[data-row-key^="workspace:"]').filter({ hasText: 'alpha' }).first().waitFor({ timeout: 10_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('refuses creating a session in a moved workspace, relocates sibling workspaces in one UI batch, and recovers live/cold/fork flows', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-workspace-relocate'))

    const alphaBefore = scaffold.ctx.workspaceRegistry.list().find(w => w.path === oldAlpha)
    const betaBefore = scaffold.ctx.workspaceRegistry.list().find(w => w.path === oldBeta)
    expect(alphaBefore).toBeDefined()
    expect(betaBefore).toBeDefined()

    // 1. Physically move the parent folder on disk (the exact real-world trigger).
    await rename(oldParent, newParent)
    expect(await exists(oldAlpha)).toBe(false)
    expect(await exists(newAlpha)).toBe(true)

    // 2. Starting a new Session in the moved Workspace rejects with workspace/directory-missing
    //    and never silently recreates an empty twin folder at oldAlpha (#14511).
    await expect(
      scaffold.ctx.sessionController.create({ workspaceId: alphaBefore!.id }),
    ).rejects.toMatchObject({ code: 'workspace/directory-missing' })
    expect(await exists(oldAlpha)).toBe(false)

    // 3. Relocate via the real UI context menu on alpha; sibling beta under oldParent is offered in one batch.
    const alphaRow = page.locator('[data-row-key^="workspace:"]').filter({ hasText: 'alpha' }).first()
    await alphaRow.click({ button: 'right' })
    const menu = page.getByRole('menu')
    await menu.getByRole('menuitem', { name: 'Relocate folder', exact: true }).click()

    const dialog = page.getByRole('dialog', { name: 'Relocate workspace folder' })
    await dialog.waitFor({ timeout: 10_000 })
    const input = dialog.getByLabel('Workspace folder path')
    await input.fill(newAlpha)

    const siblingCheckbox = dialog.getByRole('checkbox')
    await siblingCheckbox.waitFor({ timeout: 5_000 })
    expect(await siblingCheckbox.isChecked()).toBe(true)
    await dialog.getByRole('button', { name: 'Relocate folder', exact: true }).click()
    await dialog.waitFor({ state: 'hidden', timeout: 10_000 })

    // 4. Both workspaces moved durably on the Host and retain previousPaths + accounted sessions.
    await expect.poll(
      () => scaffold.ctx.workspaceRegistry.get(alphaBefore!.id)?.path,
      { timeout: 10_000 },
    ).toBe(newAlpha)
    expect(scaffold.ctx.workspaceRegistry.get(betaBefore!.id)?.path).toBe(newBeta)
    expect(scaffold.ctx.workspaceRegistry.get(alphaBefore!.id)?.previousPaths).toEqual([oldAlpha])
    expect(scaffold.ctx.workspaceRegistry.get(alphaBefore!.id)?.sessionIds).toContain(seededId)

    // 5. Cold workspace-files scope resolves to newAlpha without activating the Session.
    expect(scaffold.ctx.agents.get(seededId) === undefined).toBe(true)
    await expect(scaffold.ctx.workspaceFiles.scopeOf(seededId)).resolves.toEqual({
      sessionId: seededId,
      workspaceRoot: newAlpha,
    })

    // 6. Resuming the original Session and running workingDirectory.ensure recovers to newAlpha
    //    instead of throwing WORKING_DIRECTORY_UNAVAILABLE.
    const resolved = await scaffold.ctx.sessionController.resolveAgent(seededId)
    expect('agent' in resolved).toBe(true)
    if (!('agent' in resolved)) return
    await expect(scaffold.ctx.workingDirectory.ensure(resolved.agent)).resolves.toBe(newAlpha)
    expect(scaffold.ctx.workingDirectory.get(resolved.agent.session)).toBe(newAlpha)
    expect(scaffold.ctx.sandboxPolicy.resolve({ session: resolved.agent.session }).workspaceRoot).toBe(newAlpha)

    // 7. Forking ("Continue") the relocated Session seeds the child's header.cwd to newAlpha and attaches cleanly.
    const forked = await scaffold.ctx.sessionController.fork({ sessionId: seededId })
    const child = scaffold.ctx.agents.get(forked.sessionId)
    expect(child?.session.header.cwd).toBe(newAlpha)
    expect(scaffold.ctx.workspaceRegistry.get(alphaBefore!.id)?.sessionIds).toContain(forked.sessionId)

    // 8. Browser reload keeps both relocated Workspaces and their sessions visible with zero console/page errors.
    const warningStart = tripwire.warnings.length
    await page.reload({ waitUntil: 'load' })
    acknowledgeReloadConnectionLoss(tripwire, warningStart)
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await page.locator('[data-row-key^="workspace:"]').filter({ hasText: 'alpha' }).first().waitFor({ timeout: 10_000 })
    await page.locator('[data-row-key^="workspace:"]').filter({ hasText: 'beta' }).first().waitFor({ timeout: 10_000 })
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)
})
