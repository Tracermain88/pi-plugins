/**
 * Antigravity ACP（agy acp --stdio）持久传输模块入口：
 * 由协议层、权限层、单连接层与连接池层组成，公开导出保持向后兼容。
 */

export {
  AcpPreStreamError,
  isAcpPreStreamError,
  buildAcpSpawnArgs,
  mapAcpStopReason,
  mapAcpUsage,
  AcpUpdateMapper,
  AcpRpcError,
  type AcpKnownTool,
} from "./acp-protocol";
export {
  selectAcpPermissionOutcome,
  isReadOnlyAcpTool,
  detectDangerousCommand,
  type AcpPermissionOutcome,
  type AcpPermissionWorkspace,
} from "./acp-permissions";
export {
  AcpConnection,
  type AcpActiveRunState,
  type AcpConnectionOptions,
} from "./acp-connection";
export {
  AcpClientPool,
  buildAcpPoolKey,
  type AcpPromptOptions,
  type AcpClientPoolOptions,
  type AcpPoolKeyOptions,
} from "./acp-pool";
