/**
 * 版本管理状态管理 Store
 */

import { create } from 'zustand'
import {
  VersionInfo,
  RemoteInfo,
  BranchesData,
  SwitchProgress,
  VersionListResponse,
} from '@/types/version'
import * as versionApi from '@/services/versionApi'
import { toast } from '@/utils/toast'
import { useEnvStore } from './useEnvStore'

type VersionType = VersionInfo['type']
type VersionListError = Pick<VersionListResponse, 'errorType' | 'error' | 'branch' | 'repoPath'>
type VersionListUpdate = VersionListResponse & { versionType: VersionType; page: number }

interface VersionStore {
  // 状态
  versions: {
    stable: VersionInfo[]
    dev: VersionInfo[]
  }
  currentVersion: VersionInfo | null
  remoteInfo: RemoteInfo | null
  branches: BranchesData | null
  loading: boolean
  error: string | null
  
  listErrors: Record<VersionType, VersionListError | null>
  isFixing: boolean
  
  // 后台更新状态
  isBackgroundUpdating: {
    stable: boolean
    dev: boolean
  }
  
  // 分页状态
  pagination: {
    stable: { page: number; hasMore: boolean; loading: boolean; totalCached?: number }
    dev: { page: number; hasMore: boolean; loading: boolean; totalCached?: number }
  }
  
  // 缓存
  cache: {
    stable: number
    dev: number
  }
  
  // 版本切换卡片状态
  showSwitchCard: boolean
  switchProgress: SwitchProgress
  switchingVersion: VersionInfo | null
  
  // 操作
  fetchVersions: (type: 'stable' | 'dev', page?: number, forceRefresh?: boolean) => Promise<void>
  fetchCurrentVersion: () => Promise<void>
  fetchRemoteInfo: () => Promise<void>
  fetchBranches: () => Promise<BranchesData | null>
  switchVersion: (version: VersionInfo) => Promise<void>
  switchBranch: (branchName: string) => Promise<void>
  updateRemoteUrl: (url: string) => Promise<void>
  refreshVersions: (type?: VersionType) => Promise<void>
  applyBackgroundUpdate: (update: VersionListUpdate) => void
  loadMore: (type: 'stable' | 'dev') => Promise<void>
  reset: () => void
  
  // Git 所有权相关操作
  fixGitOwnership: () => Promise<void>
  
  // 版本切换卡片操作
  openSwitchCard: (version: VersionInfo) => void
  closeSwitchCard: () => void
  executeSwitchVersion: (force?: boolean) => Promise<void>
}

const CACHE_DURATION = 5 * 60 * 1000 // 5分钟
const PAGE_SIZE = 35
const versionRequests = { stable: 0, dev: 0 }
let branchRequest = 0

function applyListResponse(
  state: VersionStore,
  type: VersionType,
  page: number,
  response: VersionListResponse,
): Partial<VersionStore> {
  const { errorType, error, branch, repoPath } = response
  const listError = errorType && errorType !== 'no_environment'
    ? { errorType, error: error || '获取版本列表失败', branch, repoPath }
    : null
  const status = {
    listErrors: { ...state.listErrors, [type]: listError },
    isBackgroundUpdating: {
      ...state.isBackgroundUpdating,
      [type]: !errorType && Boolean(response.needBackgroundUpdate),
    },
  }

  if (listError) {
    const showCachedPage = page === 1 && !state.versions[type].length && response.versions.length > 0
    return {
      ...status,
      versions: showCachedPage ? { ...state.versions, [type]: response.versions } : state.versions,
      pagination: {
        ...state.pagination,
        [type]: showCachedPage
          ? { page, hasMore: response.hasMore, totalCached: response.totalCached, loading: false }
          : { ...state.pagination[type], loading: false },
      },
    }
  }

  return {
    ...status,
    versions: {
      ...state.versions,
      [type]: [...state.versions[type].slice(0, (page - 1) * PAGE_SIZE), ...response.versions],
    },
    pagination: {
      ...state.pagination,
      [type]: {
        page,
        hasMore: response.hasMore,
        loading: false,
        totalCached: response.totalCached ?? (page > 1 ? state.pagination[type].totalCached : undefined),
      },
    },
    cache: { ...state.cache, [type]: page === 1 ? Date.now() : state.cache[type] },
  }
}

// 初始进度状态
const initialProgress: SwitchProgress = {
  currentStep: 'idle',
  steps: {
    git: { status: 'pending', message: '等待中' },
    dependencyCheck: { status: 'pending', message: '等待中' },
    dependencyInstall: { status: 'pending', message: '等待中' },
    restart: { status: 'pending', message: '等待中' },
  },
  success: null,
  message: '',
}

export const useVersionStore = create<VersionStore>((set, get) => ({
  // 初始状态
  versions: {
    stable: [],
    dev: [],
  },
  currentVersion: null,
  remoteInfo: null,
  branches: null,
  loading: false,
  error: null,
  listErrors: { stable: null, dev: null },
  isFixing: false,
  isBackgroundUpdating: {
    stable: false,
    dev: false,
  },
  
  pagination: {
    stable: { page: 1, hasMore: true, loading: false },
    dev: { page: 1, hasMore: true, loading: false },
  },
  
  cache: { stable: 0, dev: 0 },
  
  // 版本切换卡片状态
  showSwitchCard: false,
  switchProgress: initialProgress,
  switchingVersion: null,
  
  // 修复所有权问题
  fixGitOwnership: async () => {
    try {
      set({ isFixing: true })
      
      const result = await versionApi.fixGitOwnership()
      
      if (result.success) {
        toast.success('Git 权限问题已修复')
        await get().refreshVersions()
      } else {
        toast.error(result.message || '修复失败')
      }
    } catch (error) {
      console.error('[useVersionStore] 修复 Git 权限失败:', error)
      toast.error('修复失败，请稍后重试')
    } finally {
      set({ isFixing: false })
    }
  },
  
  // 获取版本列表
  fetchVersions: async (type, page = 1, forceRefresh = false) => {
    const state = get()
    if (!forceRefresh && (
      state.pagination[type].loading ||
      (page === 1 && state.versions[type].length > 0 && Date.now() - state.cache[type] < CACHE_DURATION)
    )) {
      return
    }

    const request = ++versionRequests[type]
    set((state) => ({
      listErrors: { ...state.listErrors, [type]: null },
      pagination: { ...state.pagination, [type]: { ...state.pagination[type], loading: true } },
      isBackgroundUpdating: { ...state.isBackgroundUpdating, [type]: false },
    }))

    let response: VersionListResponse
    try {
      const branches = type === 'dev' && page === 1 ? await get().fetchBranches() : get().branches
      if (request !== versionRequests[type]) return

      response = await versionApi.getVersions({
        type,
        page,
        pageSize: PAGE_SIZE,
        branch: type === 'dev' ? branches?.currentBranch || undefined : undefined,
        forceRefresh,
      })
    } catch (error) {
      response = {
        versions: [],
        hasMore: false,
        errorType: 'unknown',
        error: error instanceof Error ? error.message : String(error),
      }
    }

    if (request === versionRequests[type]) {
      set((state) => applyListResponse(state, type, page, response))
    }
  },

  applyBackgroundUpdate: ({ versionType, page, ...response }) => {
    if (get().isBackgroundUpdating[versionType]) {
      set((state) => applyListResponse(state, versionType, page, response))
    }
  },

  // 获取当前版本
  fetchCurrentVersion: async () => {
    try {
      const currentVersion = await versionApi.getCurrentVersion()
      set({ currentVersion })
    } catch (error) {
      console.error('[useVersionStore] 获取当前版本失败:', error)
    }
  },
  
  // 获取远端信息
  fetchRemoteInfo: async () => {
    try {
      const remoteInfo = await versionApi.getRemoteInfo()
      set({ remoteInfo })
    } catch (error) {
      console.error('[useVersionStore] 获取远端信息失败:', error)
    }
  },
  
  // 获取分支列表
  fetchBranches: async () => {
    const request = ++branchRequest
    try {
      const branches = await versionApi.getBranches()
      if (request === branchRequest) set({ branches })
      return branches
    } catch (error) {
      console.error('[useVersionStore] 获取分支列表失败:', error)
      return null
    }
  },

  // 切换版本（打开卡片）
  switchVersion: async (version: VersionInfo) => {
    // 打开切换卡片
    get().openSwitchCard(version)
  },
  
  // 打开切换卡片
  openSwitchCard: (version: VersionInfo) => {
    set({
      showSwitchCard: true,
      switchingVersion: version,
      switchProgress: initialProgress,
    })
  },
  
  // 关闭切换卡片
  closeSwitchCard: () => {
    set({
      showSwitchCard: false,
      switchingVersion: null,
      switchProgress: initialProgress,
    })
  },
  
  // 执行版本切换
  executeSwitchVersion: async (force = false) => {
    const { switchingVersion, currentVersion } = get()
    if (!switchingVersion) return
    
    console.log('[useVersionStore] 开始执行版本切换:', switchingVersion, 'force:', force)
    
    // 保存原始版本信息（用于回退）
    const originalVersion = currentVersion
    let originalCommit: string | null = null
    
    try {
      // 步骤 1: 检查进程状态
      console.log('[useVersionStore] 步骤 1: 检查进程状态')
      const processStatus = await versionApi.checkProcessStatus()
      console.log('[useVersionStore] 进程状态:', processStatus)
      
      if (processStatus.hasTask) {
        set({
          switchProgress: {
            ...get().switchProgress,
            currentStep: 'complete',
            success: false,
            message: '请等待当前任务完成',
          },
        })
        return
      }
      
      // 步骤 2: Git 切换
      console.log('[useVersionStore] 步骤 2: Git 切换')
      set({
        switchProgress: {
          ...get().switchProgress,
          currentStep: 'git',
          steps: {
            ...get().switchProgress.steps,
            git: { status: 'running', message: '正在切换版本...' },
          },
        },
      })
      
      const switchResult = await versionApi.switchVersion({
        versionId: switchingVersion.type === 'stable'
          ? switchingVersion.fullHash || switchingVersion.id
          : switchingVersion.id,
        type: switchingVersion.type,
        force,
      })
      console.log('[useVersionStore] Git 切换结果:', switchResult)
      
      // 保存原始 commit（用于回退）
      if (switchResult.success && switchResult.originalCommit) {
        originalCommit = switchResult.originalCommit
        console.log('[useVersionStore] 保存原始版本:', originalCommit)
      }
      
      // 检查是否需要强制切换
      if (!switchResult.success && switchResult.requiresForce) {
        console.log('[useVersionStore] 检测到本地修改，需要强制切换')
        set({
          switchProgress: {
            ...get().switchProgress,
            currentStep: 'idle', // 回到初始状态，等待用户确认强制切换
            steps: {
              ...get().switchProgress.steps,
              git: { 
                status: 'error', 
                message: '检测到本地修改，需要强制切换' 
              },
            },
            success: null,
            message: switchResult.message,
            requiresForce: true, // 标记需要强制切换
          },
        })
        return
      }
      
      if (!switchResult.success) {
        set({
          switchProgress: {
            ...get().switchProgress,
            currentStep: 'complete',
            steps: {
              ...get().switchProgress.steps,
              git: { status: 'error', message: switchResult.message },
            },
            success: false,
            message: `Git 切换失败: ${switchResult.message}`,
          },
        })
        return
      }
      
      set({
        switchProgress: {
          ...get().switchProgress,
          steps: {
            ...get().switchProgress.steps,
            git: { 
              status: 'success', 
              message: switchResult.stashed 
                ? 'Git 切换成功（已暂存本地文件）' 
                : 'Git 切换成功'
            },
          },
          stashed: switchResult.stashed,
        },
      })
      
      // 步骤 3: 依赖检测
      console.log('[useVersionStore] 步骤 3: 依赖检测')
      set({
        switchProgress: {
          ...get().switchProgress,
          currentStep: 'dependency-check',
          steps: {
            ...get().switchProgress.steps,
            dependencyCheck: { status: 'running', message: '正在检测依赖...' },
          },
        },
      })
      
      const needUpdate = switchResult.needDependencyUpdate
      console.log('[useVersionStore] 是否需要更新依赖:', needUpdate)
      
      set({
        switchProgress: {
          ...get().switchProgress,
          steps: {
            ...get().switchProgress.steps,
            dependencyCheck: { 
              status: 'success', 
              message: needUpdate ? '检测到依赖变更' : '依赖无变更' 
            },
          },
        },
      })
      
      // 步骤 4: 依赖安装（如需要）
      if (needUpdate) {
        console.log('[useVersionStore] 步骤 4: 依赖安装')
        set({
          switchProgress: {
            ...get().switchProgress,
            currentStep: 'dependency-install',
            steps: {
              ...get().switchProgress.steps,
              dependencyInstall: { status: 'running', message: '正在安装依赖...' },
            },
          },
        })
        
        const updateResult = await versionApi.updateDependencies()
        console.log('[useVersionStore] 依赖安装结果:', updateResult)
        
        if (!updateResult.success) {
          // 依赖安装失败，尝试回退
          console.error('[useVersionStore] 依赖安装失败，开始回退')
          
          if (originalCommit) {
            console.log('[useVersionStore] 回退到原始版本:', originalCommit)
            const rollbackResult = await versionApi.rollbackVersion(originalCommit, switchingVersion.type)
            
            if (rollbackResult.success) {
              console.log('[useVersionStore] 回退成功')
              set({
                switchProgress: {
                  ...get().switchProgress,
                  currentStep: 'complete',
                  steps: {
                    ...get().switchProgress.steps,
                    dependencyInstall: { status: 'error', message: '安装失败' },
                  },
                  success: false,
                  message: '版本已自动回退到切换前的状态。请查看安装日志了解详情，检查依赖配置后重试。',
                  logFile: updateResult.logFile,
                },
                currentVersion: originalVersion, // 恢复原始版本信息
              })
            } else {
              console.error('[useVersionStore] 回退失败:', rollbackResult.message)
              set({
                switchProgress: {
                  ...get().switchProgress,
                  currentStep: 'complete',
                  steps: {
                    ...get().switchProgress.steps,
                    dependencyInstall: { status: 'error', message: '安装失败' },
                  },
                  success: false,
                  message: '⚠️ 版本回退失败，系统可能处于不一致状态。请查看安装日志，并手动检查当前版本。',
                  logFile: updateResult.logFile,
                },
              })
            }
          } else {
            // 没有原始 commit 信息，无法回退
            console.warn('[useVersionStore] 无原始版本信息，无法回退')
            set({
              switchProgress: {
                ...get().switchProgress,
                currentStep: 'complete',
                steps: {
                  ...get().switchProgress.steps,
                  dependencyInstall: { status: 'error', message: '安装失败' },
                },
                success: false,
                message: '⚠️ 无法自动回退版本。请查看安装日志，并手动检查当前版本。',
                logFile: updateResult.logFile,
              },
            })
          }
          return
        }
        
        set({
          switchProgress: {
            ...get().switchProgress,
            steps: {
              ...get().switchProgress.steps,
              dependencyInstall: { status: 'success', message: '依赖安装成功' },
            },
            logFile: updateResult.logFile,
          },
        })
      } else {
        // 跳过依赖安装
        set({
          switchProgress: {
            ...get().switchProgress,
            currentStep: 'dependency-install',
            steps: {
              ...get().switchProgress.steps,
              dependencyInstall: { status: 'skipped', message: '无需安装依赖' },
            },
          },
        })
      }
      
      // 步骤 5: 进程重启（如需要）
      console.log('[useVersionStore] 步骤 5: 进程重启')
      if (processStatus.isRunning) {
        set({
          switchProgress: {
            ...get().switchProgress,
            currentStep: 'restart',
            steps: {
              ...get().switchProgress.steps,
              restart: { status: 'running', message: '正在重启进程...' },
            },
          },
        })
        
        const restartResult = await versionApi.restartProcess()
        console.log('[useVersionStore] 重启结果:', restartResult)
        
        if (!restartResult.success) {
          set({
            switchProgress: {
              ...get().switchProgress,
              currentStep: 'complete',
              steps: {
                ...get().switchProgress.steps,
                restart: { status: 'error', message: '重启失败' },
              },
              success: false,
              message: '版本切换成功，但进程重启失败，请手动重启',
            },
          })
          return
        }
        
        set({
          switchProgress: {
            ...get().switchProgress,
            steps: {
              ...get().switchProgress.steps,
              restart: { status: 'success', message: '进程重启成功' },
            },
          },
        })
      } else {
        // 跳过重启
        set({
          switchProgress: {
            ...get().switchProgress,
            currentStep: 'restart',
            steps: {
              ...get().switchProgress.steps,
              restart: { status: 'skipped', message: '进程未运行，无需重启' },
            },
          },
        })
      }
      
      // 完成
      set({
        switchProgress: {
          ...get().switchProgress,
          currentStep: 'complete',
          success: true,
          message: '版本切换成功',
        },
        currentVersion: switchingVersion,
      })
      
      // 刷新版本列表
      console.log('[useVersionStore] 刷新版本列表')
      get().refreshVersions()
      
      // 刷新环境信息（更新工作台引导页面的版本信息）
      console.log('[useVersionStore] 刷新环境信息')
      useEnvStore.getState().fetchEnvironments(true)
    } catch (error) {
      console.error('[useVersionStore] 版本切换失败:', error)
      
      // 尝试回退
      if (originalCommit) {
        console.log('[useVersionStore] 异常情况，尝试回退到:', originalCommit)
        try {
          const rollbackResult = await versionApi.rollbackVersion(originalCommit, switchingVersion.type)
          if (rollbackResult.success) {
            console.log('[useVersionStore] 回退成功')
            set({
              switchProgress: {
                ...get().switchProgress,
                currentStep: 'complete',
                success: false,
                message: '版本切换过程中出现异常，已自动回退到切换前的状态。',
              },
              currentVersion: originalVersion,
            })
            return
          }
        } catch (rollbackError) {
          console.error('[useVersionStore] 回退失败:', rollbackError)
        }
      }
      
      set({
        switchProgress: {
          ...get().switchProgress,
          currentStep: 'complete',
          success: false,
          message: '版本切换失败。请检查网络连接和系统状态后重试。',
        },
      })
    }
  },
  
  // 切换分支
  switchBranch: async (branchName: string) => {
    set({ loading: true, error: null })
    
    try {
      const result = await versionApi.switchBranch(branchName)
      
      if (!result.success) {
        set({ loading: false, error: result.message })
        toast.error(result.message)
        return
      }
      
      toast.success('分支切换成功')
      
      await get().refreshVersions()
      
      // 刷新环境信息（更新工作台引导页面的版本信息）
      useEnvStore.getState().fetchEnvironments(true)
      
      set({ loading: false })
    } catch (error) {
      console.error('[useVersionStore] 切换分支失败:', error)
      set({ loading: false, error: '分支切换失败' })
      toast.error('分支切换失败')
    }
  },
  
  // 更新远端地址
  updateRemoteUrl: async (url: string) => {
    set({ loading: true, error: null })
    
    try {
      const result = await versionApi.updateRemoteUrl(url)
      
      if (!result.success) {
        set({ loading: false, error: result.message })
        return
      }
      
      await get().refreshVersions()
      
      set({ loading: false })
    } catch (error) {
      console.error('[useVersionStore] 更新远端地址失败:', error)
      set({ loading: false, error: '更新远端地址失败' })
    }
  },
  
  // 刷新当前标签页。远端或分支变更时，在后台同时刷新开发版。
  refreshVersions: async (type) => {
    void get().fetchCurrentVersion()
    void get().fetchRemoteInfo()
    if (type === 'dev') {
      await get().fetchVersions('dev', 1, true)
      return
    }

    if (type === 'stable') {
      void get().fetchBranches()
    } else {
      void get().fetchVersions('dev', 1, true)
    }
    await get().fetchVersions('stable', 1, true)
  },


  // 加载更多
  loadMore: async (type: 'stable' | 'dev') => {
    const state = get()
    const currentPage = state.pagination[type].page
    const hasMore = state.pagination[type].hasMore
    
    if (!hasMore || state.pagination[type].loading) {
      return
    }
    
    await get().fetchVersions(type, currentPage + 1)
  },
  
  // 重置状态
  reset: () => {
    versionRequests.stable++
    versionRequests.dev++
    branchRequest++
    set({
      versions: {
        stable: [],
        dev: [],
      },
      currentVersion: null,
      remoteInfo: null,
      branches: null,
      loading: false,
      error: null,
      pagination: {
        stable: { page: 1, hasMore: true, loading: false },
        dev: { page: 1, hasMore: true, loading: false },
      },
      cache: { stable: 0, dev: 0 },
      listErrors: { stable: null, dev: null },
      isBackgroundUpdating: { stable: false, dev: false },
    })
  },
}))
