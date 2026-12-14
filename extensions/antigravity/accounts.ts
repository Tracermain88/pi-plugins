/**
 * Antigravity 多账号池主入口：聚合账号存储、隔离环境、引导登录、冷却选择与故障分类。
 * 划分后的子模块保持单向依赖，公开导出与原 `accounts.ts` 完全兼容。
 */

export {
  addAccount,
  clearCooldowns,
  getAccount,
  listAccounts,
  loadPoolState,
  removeAccount,
  resolveAccountIsolationDirs,
  setAccountEnabled,
  setAccountProxy,
  setPreferredAccount,
  updateAccountQuota,
} from "./account-store";
export { buildAccountEnv } from "./account-env";
export {
  recordAccountFailure,
  recordAccountSuccess,
  selectAccount,
} from "./account-selection";
export { classifyFailure } from "./failure-classifier";
export { launchGuidedLogin } from "./account-login";
export type {
  GuidedLoginPromptHandler,
  GuidedLoginPromptInfo,
  LaunchGuidedLoginDeps,
} from "./account-login";
