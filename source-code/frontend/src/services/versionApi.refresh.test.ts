import { afterEach, describe, expect, it, vi } from 'vitest'
import { getVersions } from './versionApi'

describe('version list bridge failures', () => {
  afterEach(() => vi.unstubAllGlobals())

  function mockBridge(get_versions: ReturnType<typeof vi.fn>) {
    vi.stubGlobal('window', { location: { port: '8188' }, pywebview: { api: { get_versions } } })
  }

  it('preserves the Git failure returned by the bridge', async () => {
    mockBridge(vi.fn().mockResolvedValue({
      success: false,
      errorType: 'fetch_failed',
      error: 'fatal: early EOF',
      versions: [],
    }))

    await expect(getVersions({ type: 'dev', page: 1, pageSize: 35 })).resolves.toMatchObject({
      errorType: 'fetch_failed',
      error: 'fatal: early EOF',
    })
  })

  it('reports a rejected bridge call as an error with its original message', async () => {
    mockBridge(vi.fn().mockRejectedValue(new Error('bridge disconnected')))

    await expect(getVersions({ type: 'stable', page: 1, pageSize: 35 })).resolves.toMatchObject({
      errorType: 'unknown',
      error: 'bridge disconnected',
    })
  })
})
