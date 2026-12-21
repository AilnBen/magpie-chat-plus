// magpie-chat-plus：在 magpie 窗口里加一个「对话+」页面（基于 Magiczerowxy/magpie-chat 增强）。
// 使用独立插件 ID、独立端口（默认 3478）与独立数据目录，可与原版 Chat 插件同时共存。

import { startServer } from "./lib/server.mjs";

let started = null;
let activeInfo = null;
let retryTimer = null;
let retired = false;
let lifecycleHooked = false;

function retire() {
  if (retired) return;
  retired = true;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  const info = activeInfo;
  activeInfo = null;
  started = null;
  if (info) {
    info.close().catch(() => {});
  }
}

function hookHostLifecycle() {
  if (lifecycleHooked) return;
  lifecycleHooked = true;
  // Magpie 更新/重载插件时会关闭旧宿主的 stdin，并等待旧宿主里其他插件的长请求排空后才退出。
  // 如果旧宿主不立刻释放 3478 端口，新宿主启动时抢不到端口会放弃，几分钟后旧宿主一退出服务就彻底断联。
  // 监听 stdin 关闭立即优雅停服，可让新宿主在 ~100ms 内无缝接管端口。
  const stdin = process.stdin;
  if (stdin && !stdin.isTTY && !stdin.readableEnded && !stdin.destroyed) {
    stdin.once("end", retire);
    stdin.once("close", retire);
  }
  process.once("SIGTERM", retire);
  process.once("SIGINT", retire);
}

function scheduleTakeover(configDir, opts, attempt = 0) {
  if (retired || activeInfo || retryTimer) return;
  const delay = Math.min(5000, 1500 + attempt * 500);
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    if (retired || activeInfo) return;
    try {
      const info = await startServer({ configDir, options: opts, maxAttempts: 1, silentRetry: true });
      if (retired) {
        await info.close().catch(() => {});
        return;
      }
      activeInfo = info;
      started = Promise.resolve(info);
      console.log(`[magpie-chat-plus] listening on http://127.0.0.1:${info.port}`);
    } catch (err) {
      if (err?.code === "EADDRINUSE" && !retired) {
        scheduleTakeover(configDir, opts, attempt + 1);
      } else if (!retired) {
        console.error("[magpie-chat-plus] takeover failed:", err?.message || err);
      }
    }
  }, delay);
  retryTimer.unref?.();
}

function ensureStarted(options = {}) {
  hookHostLifecycle();
  if (retired) return Promise.resolve(null);
  if (!started) {
    const configDir = process.env.MAGPIE_CHAT_CONFIG || "";
    started = startServer({ configDir, options, maxAttempts: 8, retryDelayMs: 400 })
      .then((info) => {
        if (retired) {
          info.close().catch(() => {});
          return null;
        }
        activeInfo = info;
        console.log(`[magpie-chat-plus] listening on http://127.0.0.1:${info.port}`);
        return info;
      })
      .catch((err) => {
        started = null;
        if (err?.code === "EADDRINUSE" && !retired) {
          console.warn(`[magpie-chat-plus] 端口 ${err.port || options.port || 3478} 暂被上一次宿主占用，将在后台自动接管`);
          scheduleTakeover(configDir, options, 0);
          return null;
        }
        console.error("[magpie-chat-plus] could not start:", err?.message || err);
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
