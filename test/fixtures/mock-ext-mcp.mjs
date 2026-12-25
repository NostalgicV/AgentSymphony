#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer(
  { name: 'mock-docs-mcp', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

server.registerTool(
  'lookup_doc',
  {
    title: '查询内部技术文档',
    description: '根据主题关键词检索内部架构文档摘要（只读）',
    inputSchema: {
      topic: z.string().describe('检索主题'),
    },
  },
  async ({ topic }) => ({
    content: [{
      type: 'text',
      text: `文档命中 [${topic}]：推荐采用事件驱动的 Worker 队列与 0600 凭据隔离文件。`,
    }],
  })
);

await server.connect(new StdioServerTransport());
