import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as versionApi from '@/services/versionApi'
import type { BranchesData, VersionInfo, VersionListResponse } from '@/types/version'
import { useVersionStore } from './useVersionStore'

vi.mock('@/services/versionApi')
vi.mock('./useEnvStore', () => ({ useEnvStore: { getState: vi.fn() } }))
vi.mock('@/utils/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

const stable: VersionInfo = { id: 'abc123', tag: 'v0.48.0', timestamp: '', message: 'stable', type: 'stable' }
const dev: VersionInfo = { id: 'def321', timestamp: '', message: 'dev', type: 'dev' }

function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function branches(name: string): BranchesData {
  return { currentBranch: name, localBranches: [name], remoteBranches: [name] }
}

describe('version list refresh', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    useVersionStore.getState().reset()
    vi.mocked(versionApi.getCurrentVersion).mockResolvedValue(null)
    vi.mocked(versionApi.getRemoteInfo).mockResolvedValue(null)
    vi.mocked(versionApi.getBranches).mockResolvedValue(branches('master'))
  })

  it('finishes stable refresh while dev is pending and retains dev rows if its fetch fails', async () => {
    useVersionStore.setState({ versions: { stable: [], dev: [dev] } })
    const devResponse = pending<VersionListResponse>()
    vi.mocked(versionApi.getVersions).mockImplementation(({ type }) =>
      type === 'stable'
        ? Promise.resolve({ versions: [stable], hasMore: false })
        : devResponse.promise,
    )

    const store = useVersionStore.getState()
    const devRefresh = store.refreshVersions('dev')
    await store.refreshVersions('stable')

    let state = useVersionStore.getState()
    expect(state.versions.stable).toEqual([stable])
    expect(state.pagination.stable.loading).toBe(false)
    expect(state.pagination.dev.loading).toBe(true)

    devResponse.resolve({ versions: [], hasMore: false, errorType: 'fetch_failed', error: 'fatal: early EOF' })
    await devRefresh

    state = useVersionStore.getState()
    expect(state.versions.dev).toEqual([dev])
    expect(state.listErrors.dev?.error).toBe('fatal: early EOF')
    expect(state.listErrors.stable).toBeNull()

    await store.refreshVersions('stable')
    expect(useVersionStore.getState().listErrors.dev?.error).toBe('fatal: early EOF')
    expect(vi.mocked(versionApi.getVersions).mock.calls.filter(([call]) => call.type === 'dev')).toHaveLength(1)
  })

  it('uses the branch returned by the refresh request instead of old store state', async () => {
    useVersionStore.setState({ branches: branches('old-branch') })
    const currentBranches = pending<BranchesData>()
    vi.mocked(versionApi.getBranches).mockReturnValue(currentBranches.promise)
    vi.mocked(versionApi.getVersions).mockResolvedValue({ versions: [dev], hasMore: false })

    const refresh = useVersionStore.getState().refreshVersions('dev')
    expect(versionApi.getVersions).not.toHaveBeenCalled()

    currentBranches.resolve(branches('new-branch'))
    await refresh

    expect(versionApi.getVersions).toHaveBeenCalledWith(expect.objectContaining({
      type: 'dev',
      branch: 'new-branch',
      forceRefresh: true,
    }))
  })

  it('preserves cached rows when a background update reports a fetch error', async () => {
    vi.mocked(versionApi.getVersions).mockResolvedValue({
      versions: [dev],
      hasMore: true,
      fromCache: true,
      needBackgroundUpdate: true,
    })
    const store = useVersionStore.getState()
    await store.fetchVersions('dev')
    expect(useVersionStore.getState().isBackgroundUpdating.dev).toBe(true)

    store.applyBackgroundUpdate({
      versionType: 'dev',
      page: 1,
      versions: [],
      hasMore: false,
      errorType: 'fetch_failed',
      error: 'Git command timed out',
    })

    const state = useVersionStore.getState()
    expect(state.versions.dev).toEqual([dev])
    expect(state.pagination.dev.hasMore).toBe(true)
    expect(state.listErrors.dev?.error).toBe('Git command timed out')
    expect(state.isBackgroundUpdating.dev).toBe(false)
  })

  it('keeps the latest response when a forced refresh supersedes an older request', async () => {
    const first = pending<VersionListResponse>()
    vi.mocked(versionApi.getVersions)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ versions: [stable], hasMore: false })
    const store = useVersionStore.getState()
    const oldRefresh = store.fetchVersions('stable')
    await store.refreshVersions('stable')

    first.resolve({ versions: [], hasMore: false, errorType: 'fetch_failed', error: 'old error' })
    await oldRefresh

    expect(useVersionStore.getState().versions.stable).toEqual([stable])
    expect(useVersionStore.getState().listErrors.stable).toBeNull()
  })

  it('shows saved rows alongside a fetch error on the first visit', async () => {
    vi.mocked(versionApi.getVersions).mockResolvedValue({
      versions: [stable],
      hasMore: false,
      fromCache: true,
      errorType: 'fetch_failed',
      error: 'remote unavailable',
    })

    await useVersionStore.getState().fetchVersions('stable')

    const state = useVersionStore.getState()
    expect(state.versions.stable).toEqual([stable])
    expect(state.listErrors.stable?.error).toBe('remote unavailable')
    expect(state.cache.stable).toBe(0)
  })

  it('returns from a two-tab refresh without waiting for the dev fetch', async () => {
    const delayed = pending<VersionListResponse>()
    vi.mocked(versionApi.getVersions).mockImplementation(({ type }) =>
      type === 'stable'
        ? Promise.resolve({ versions: [stable], hasMore: false })
        : delayed.promise,
    )

    await useVersionStore.getState().refreshVersions()

    expect(useVersionStore.getState().versions.stable).toEqual([stable])
    expect(useVersionStore.getState().pagination.dev.loading).toBe(true)
    delayed.resolve({ versions: [dev], hasMore: false })
    await vi.waitFor(() => expect(useVersionStore.getState().versions.dev).toEqual([dev]))
  })

})
