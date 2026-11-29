// Library entry: embed a host or talk to one from your own scripts.
export { AextingServer, type ServerOptions } from './server/index.js';
export { AextingDatabase } from './server/db.js';
export { AextingApi, AextingApiError } from './client/api.js';
export { AextingSocket, type ToolHandler } from './client/socket.js';
export { resolveConnection, saveConnection, type Connection } from './client/config.js';
export { ToolProvider } from './tools/provider.js';
export { startMcpServer } from './mcp/index.js';
export * from './shared/types.js';
export * from './shared/util.js';
