/**
 * ws.js — WebSocket connection manager
 *
 * Auto-reconnects. Dispatches events to update stores.
 */

import { getToken } from './api.js';
import {
  wsStatus, appState, messages, llmLogs, llmStats,
  addMessage, handleLLMCall, handleLLMResponse, handleLLMRetry, handleLLMInit, setTokenPricing,
  handleCodeActProgress, handleRecordingEvent,
} from './stores.js';
import { get } from 'svelte/store';

const BASE_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 15000;

let ws = null;
let reconnectTimer = null;
let reconnectDelay = BASE_RECONNECT_DELAY_MS;

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWS();
  }, delay);
}

export function connectWS() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const token = getToken();
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${protocol}//${location.host}/ws?token=${token}`;

  const socket = new WebSocket(url);
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    reconnectDelay = BASE_RECONNECT_DELAY_MS;
    wsStatus.set('connected');
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    wsStatus.set('disconnected');
    scheduleReconnect();
  };

  socket.onerror = () => {
    try { socket.close(); } catch { /* ignore */ }
  };

  socket.onmessage = (ev) => {
    try {
      const event = JSON.parse(ev.data);
      handleEvent(event);
    } catch { /* ignore */ }
  };
}

/** 发送命令到服务端（如 llm:cancel） */
export function sendCommand(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function handleEvent(event) {
  switch (event.type) {
    case 'snapshot': {
      const data = event.data;
      appState.set(data);
      // Token pricing config
      if (data.tokenPricing) {
        setTokenPricing(data.tokenPricing);
      }
      break;
    }
    case 'nc:message':
      addMessage(event.data, event.timestamp);
      break;
    case 'queue:update': {
      appState.update(s => {
        s.queue = event.data;
        return s;
      });
      break;
    }
    case 'access-control:update': {
      appState.update(s => {
        const group = s.groups.find(g => g.chatId === event.data.chatId);
        if (group) {
          group.accessControlBlocked = !!event.data.blocked;
          group.pendingBlockedMessages = event.data.pendingMessageCount ?? 0;
        }
        return s;
      });
      break;
    }
    case 'adapters:connection': {
      appState.update(s => {
        s.adapters = event.data.adapters;
        return s;
      });
      break;
    }
    case 'llm:call':
      handleLLMCall(event.data);
      break;
    case 'llm:response':
      handleLLMResponse(event.data);
      break;
    case 'llm:retry':
      handleLLMRetry(event.data);
      break;
    case 'llm:init':
      handleLLMInit(event.data);
      break;
    case 'codeact:progress':
      handleCodeActProgress(event.data);
      break;
    case 'recording:flush-start':
    case 'recording:flush-complete':
    case 'recording:flush-error':
    case 'recording:topics-signaled':
      handleRecordingEvent({ ...event.data, _type: event.type, _timestamp: event.timestamp });
      break;
  }
}
