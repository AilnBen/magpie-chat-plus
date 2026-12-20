// magpie-chat-plus：在 magpie 窗口里加一个「对话+」页面（基于 Magiczerowxy/magpie-chat 增强）。
// 使用独立插件 ID、独立端口（默认 3478）与独立数据目录，可与原版 Chat 插件同时共存。

import { startServer } from "./lib/server.mjs";

let started = null;

function ensureStarted(options = {}) {
  if (!started) {
    started = startServer({ configDir: process.env.MAGPIE_CHAT_CONFIG || "", options })
      .then((info) => {
        console.log(`[magpie-chat-plus] listening on http://127.0.0.1:${info.port}`);
        return info;
      })
      .catch((err) => {
        console.error("[magpie-chat-plus] could not start:", err?.message || err);
        started = null;
        return null;
      });
  }
  return started;
}

// magpie 会把每个导出的函数当成一个插件调用；用 OpenCode v1 的形式只导出服务器。
export default {
  id: "magpie-chat-plus",
  server: async (input, options) => {
    const opts = options && typeof options === "object" ? options : {};
    await ensureStarted(opts);
    return {};
  },
};
