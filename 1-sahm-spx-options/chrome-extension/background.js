/**
 * Prime | SPX Options Terminal - Background Service Worker (Manifest V3)
 * Manages extension state, badge status, remote app config, and communications.
 */

const DEFAULT_CONFIG = {
  backendWsUrl: "ws://localhost:8000/ws",
  autoSync: true,
  scanIntervalMs: 1500,
  minConfidence: 70,
  soundAlerts: false
};

// Initialize settings on installation
chrome.runtime.onInstalled.addListener(async (details) => {
  console.log("[Prime] Extension installed/updated:", details.reason);
  const stored = await chrome.storage.local.get("copilot_settings");
  if (!stored.copilot_settings) {
    await chrome.storage.local.set({ copilot_settings: DEFAULT_CONFIG });
  }
  updateBadge("OFF", "#64748b");
});

// Update badge utility
function updateBadge(text, color) {
  chrome.action.setBadgeText({ text: text });
  chrome.action.setBadgeBackgroundColor({ color: color });
}

// Derive candidate HTTP base URLs from optional WS/HTTP URL
function getBackendHttpUrls(customBaseUrl) {
  const candidates = [];
  if (customBaseUrl && typeof customBaseUrl === "string") {
    const clean = customBaseUrl
      .replace(/^ws:/i, "http:")
      .replace(/^wss:/i, "https:")
      .replace(/\/ws\/?$/i, "")
      .replace(/\/+$/, "");
    if (clean.startsWith("http://") || clean.startsWith("https://")) {
      candidates.push(clean);
    }
  }
  if (!candidates.includes("http://127.0.0.1:8000")) candidates.push("http://127.0.0.1:8000");
  if (!candidates.includes("http://localhost:8000")) candidates.push("http://localhost:8000");
  return candidates;
}

// Listen for messages from content scripts and popup
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "STATUS_UPDATE") {
    if (message.connected) {
      updateBadge("ON", "#10b981"); // Emerald green
    } else {
      updateBadge("ERR", "#ef4444"); // Crimson red
    }
    sendResponse({ ack: true });
    return true;
  }

  if (message.type === "GET_CONFIG") {
    chrome.storage.local.get("copilot_settings", (data) => {
      sendResponse(data.copilot_settings || DEFAULT_CONFIG);
    });
    return true;
  }

  if (message.type === "FETCH_APP_CONFIG") {
    const baseUrls = getBackendHttpUrls(message.baseUrl);
    const tryFetchAppConfig = async () => {
      for (const base of baseUrls) {
        try {
          const resp = await fetch(`${base}/api/app-config`, {
            method: "GET",
            cache: "no-store"
          });
          if (resp.ok) {
            const data = await resp.json();
            return { success: true, data };
          }
        } catch (e) {
          // Try next candidate URL
        }
      }
      return { success: false, error: "Backend /api/app-config unreachable" };
    };

    tryFetchAppConfig().then((res) => {
      sendResponse(res);
    });
    return true;
  }

  if (message.type === "HTTP_ANALYZE") {
    const urls = ["http://127.0.0.1:8000/analyze", "http://localhost:8000/analyze"];

    const tryFetch = async () => {
      for (const url of urls) {
        try {
          const resp = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json"
            },
            body: JSON.stringify(message.payload || {})
          });
          if (resp.ok) {
            const data = await resp.json();
            updateBadge("ON", "#10b981");
            return { success: true, data: data };
          }
        } catch (e) {
          // Continue to next URL
        }
      }
      return { success: false, error: "Backend HTTP unreachable" };
    };

    tryFetch().then((res) => {
      sendResponse(res);
    });

    return true; // Keep message channel open for async response
  }

  if (message.type === "SAVE_CONFIG") {
    chrome.storage.local.set({ copilot_settings: message.config }, () => {
      // Notify active tabs of config update
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        tabs.forEach((tab) => {
          chrome.tabs.sendMessage(tab.id, {
            type: "CONFIG_UPDATED",
            config: message.config
          }, () => {
            const err = chrome.runtime?.lastError;
          });
        });
      });
      sendResponse({ success: true });
    });
    return true;
  }
});

// ============================================================================
// Persistent Background Port Connection for TradingView-to-Sahm Bridge
// Prevents Chrome from throttling or suspending the background TradingView tab
// ============================================================================
let tvBridgePort = null;
let tvBridgeInterval = null;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "tv_spx_bridge_port") {
    console.log("[Prime] TradingView bridge persistent port connected");
    tvBridgePort = port;

    // Send active scrape tick every 700ms to drive background tab scraping
    if (tvBridgeInterval) {
      clearInterval(tvBridgeInterval);
    }
    tvBridgeInterval = setInterval(() => {
      try {
        if (tvBridgePort) {
          tvBridgePort.postMessage({ type: "SCRAPE_TICK", timestamp: Date.now() });
        }
      } catch (err) {
        clearInterval(tvBridgeInterval);
        tvBridgeInterval = null;
      }
    }, 700);

    port.onMessage.addListener((msg) => {
      if (msg && msg.type === "TV_BRIDGE_DATA" && msg.payload) {
        // 1. Direct storage update from background service worker
        chrome.storage.local.set({ tv_spx_bridge: msg.payload });

        // 2. Broadcast directly to all open Sahm tabs for 0ms latency
        chrome.tabs.query({ url: ["*://*.sahmcapital.com/*", "*://app.sahmcapital.com/*", "*://*.sahmholding.com/*", "*://trade.sahmholding.com/*"] }, (tabs) => {
          if (tabs && tabs.length > 0) {
            tabs.forEach((tab) => {
              chrome.tabs.sendMessage(tab.id, {
                type: "TV_BRIDGE_STREAM",
                payload: msg.payload
              }, () => {
                const err = chrome.runtime?.lastError;
              });
            });
          }
        });
      }
    });

    port.onDisconnect.addListener(() => {
      console.log("[Prime] TradingView bridge port disconnected");
      if (tvBridgePort === port) {
        tvBridgePort = null;
      }
      if (tvBridgeInterval) {
        clearInterval(tvBridgeInterval);
        tvBridgeInterval = null;
      }
    });
  }
});
