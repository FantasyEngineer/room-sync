'use strict';

const $ = (s) => document.querySelector(s);

const els = {
  conn: $('#conn'),
  presence: $('#presence'),
  room: $('#room'),
  reconnect: $('#reconnect'),
  shared: $('#shared'),
  clear: $('#clear'),
  syncStatus: $('#syncStatus'),
  drop: $('#drop'),
  picker: $('#picker'),
  status: $('#status'),
  fileCount: $('#fileCount'),
  table: $('table'),
  rows: $('#rows'),
  empty: $('#empty'),
  history: $('#history'),
  historyEmpty: $('#historyEmpty'),
  clearHistory: $('#clearHistory'),
  logout: $('#logout'),
};

const clientId = (() => {
  let id = sessionStorage.getItem('sync-client-id');
  if (!id) {
    id = crypto.randomUUID ? crypto.randomUUID() : 'c' + Date.now() + Math.random().toString(16).slice(2);
    sessionStorage.setItem('sync-client-id', id);
  }
  return id;
})();

let room = (localStorage.getItem('sync-room') || '').trim();
let version = 0;
let stream = null;
let sendTimer = null;
let roomTimer = null;
let lastSent = null;

// ───────── 小工具 ─────────

function clock() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function setConn(text, kind) {
  els.conn.textContent = text;
  els.conn.className = 'pill' + (kind ? ' ' + kind : '');
}

function setSyncHint(text, kind) {
  els.syncStatus.textContent = text;
  els.syncStatus.className = 'hint' + (kind ? ' ' + kind : '');
}

function setStatus(text, kind) {
  els.status.textContent = text;
  els.status.className = 'hint' + (kind ? ' ' + kind : '');
}

function size(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Number(n) || 0;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return value.toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
}

function jsend(url, options) {
  return fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options && options.headers) },
  }).then(async (res) => {
    if (res.status === 401) {
      location.replace('/login');
      throw new Error('未登录');
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'HTTP ' + res.status);
    }
    return res.json();
  });
}

// ───────── 房间同步 ─────────

function closeStream() {
  if (stream) {
    stream.close();
    stream = null;
  }
}

async function connect() {
  closeStream();
  room = els.room.value.trim();
  localStorage.setItem('sync-room', room);

  if (!room) {
    els.shared.value = '';
    lastSent = '';
    els.presence.textContent = '0 台在线';
    setConn('未连接');
    setSyncHint('先填一个房间号，两台电脑填一样的就能同步');
    renderHistory([]);
    return;
  }

  setConn('连接中…');
  setSyncHint('正在读取房间内容…');
  try {
    const data = await jsend('/api/sync?room=' + encodeURIComponent(room));
    version = data.version;
    lastSent = data.text;
    els.shared.value = data.text;
    openStream(room);
    loadHistory(room);
    setSyncHint('已连接「' + room + '」');
  } catch (e) {
    setConn('连接失败', 'err');
    setSyncHint('连接失败：' + e.message, 'err');
  }
}

function openStream(name) {
  stream = new EventSource('/api/stream?room=' + encodeURIComponent(name));

  stream.onopen = () => setConn('已连接', 'ok');

  stream.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === 'snapshot') {
      applyRemote(msg.text, msg.version, true);
    } else if (msg.type === 'update') {
      if (msg.from === clientId) {
        version = msg.version;
        return;
      }
      applyRemote(msg.text, msg.version, false);
    } else if (msg.type === 'history') {
      loadHistory(name);
    } else if (msg.type === 'presence') {
      els.presence.textContent = (msg.clients || 0) + ' 台在线';
    }
  };

  stream.onerror = () => setConn('连接断开', 'err');
}

function applyRemote(text, nextVersion, force) {
  if (typeof nextVersion === 'number') version = nextVersion;
  if (!force && text === els.shared.value) return;
  const focused = document.activeElement === els.shared;
  const start = els.shared.selectionStart;
  const end = els.shared.selectionEnd;
  els.shared.value = text;
  lastSent = text;
  if (focused) {
    els.shared.setSelectionRange(Math.min(start, text.length), Math.min(end, text.length));
  }
  setSyncHint('已同步 ' + clock() + ' · ' + text.length + ' 字符', 'ok');
}

function push() {
  if (!room) return;
  const text = els.shared.value;
  if (text === lastSent) return;
  lastSent = text;
  setSyncHint('同步中…');
  jsend('/api/sync', {
    method: 'POST',
    body: JSON.stringify({ room, text, clientId }),
  })
    .then((data) => {
      version = data.version;
      setSyncHint('已同步 ' + clock() + ' · ' + text.length + ' 字符', 'ok');
    })
    .catch((e) => {
      lastSent = null; // 允许下次输入重试
      setSyncHint('同步失败：' + e.message, 'err');
    });
}

// ───────── 历史 ─────────

async function loadHistory(name) {
  if (!name) return;
  try {
    const data = await jsend('/api/history?room=' + encodeURIComponent(name));
    if (name !== room) return; // 已经切房间了，丢弃旧响应
    renderHistory(data.history || []);
  } catch (e) {
    setSyncHint('读取历史失败：' + e.message, 'err');
  }
}

function renderHistory(items) {
  els.history.textContent = '';
  els.historyEmpty.hidden = items.length !== 0;
  for (const item of items) {
    const li = document.createElement('li');

    const meta = document.createElement('div');
    meta.className = 'meta';

    const when = document.createElement('div');
    when.className = 'when';
    when.textContent = new Date(item.ts).toLocaleString('zh-CN', { hour12: false }) + ' · ' + item.chars + ' 字符';

    const preview = document.createElement('div');
    preview.className = 'preview';
    preview.textContent = (item.preview || '').replace(/\s+/g, ' ').trim() || '（空内容）';
    preview.title = item.preview || '';

    meta.append(when, preview);

    const actions = document.createElement('div');
    actions.className = 'actions';
    const btn = document.createElement('button');
    btn.className = 'mini';
    btn.textContent = '恢复';
    btn.addEventListener('click', () => restore(item.id, btn));
    actions.append(btn);

    li.append(meta, actions);
    els.history.appendChild(li);
  }
}

async function restore(id, btn) {
  btn.disabled = true;
  try {
    const data = await jsend('/api/history/restore', {
      method: 'POST',
      body: JSON.stringify({ room, id, clientId }),
    });
    applyRemote(data.text, data.version, true);
    setSyncHint('已恢复到 ' + clock() + ' 的内容', 'ok');
  } catch (e) {
    setSyncHint('恢复失败：' + e.message, 'err');
  }
  btn.disabled = false;
}

// ───────── 文件 ─────────

async function loadFiles() {
  try {
    const data = await jsend('/api/files');
    renderFiles(data.files || []);
  } catch (e) {
    setStatus('读取列表失败：' + e.message, 'err');
  }
}

function renderFiles(files) {
  els.rows.textContent = '';
  els.table.hidden = files.length === 0;
  els.empty.hidden = files.length !== 0;
  els.fileCount.textContent = files.length + ' 个文件';

  for (const file of files) {
    const tr = document.createElement('tr');

    const name = document.createElement('td');
    name.className = 'name';
    name.textContent = file.name;

    const bytes = document.createElement('td');
    bytes.className = 'num';
    bytes.textContent = size(file.size);

    const time = document.createElement('td');
    time.className = 'num';
    time.textContent = new Date(file.mtime).toLocaleString('zh-CN', { hour12: false });

    const act = document.createElement('td');
    act.className = 'act';
    const link = document.createElement('a');
    link.textContent = '下载';
    link.href = '/api/files/download?name=' + encodeURIComponent(file.name);
    const del = document.createElement('button');
    del.className = 'danger mini';
    del.textContent = '删除';
    del.addEventListener('click', () => removeFile(file.name, del));
    act.append(link, ' ', del);

    tr.append(name, bytes, time, act);
    els.rows.appendChild(tr);
  }
}

function upload(file) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', '/api/files?name=' + encodeURIComponent(file.name));
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        const percent = Math.round((event.loaded / event.total) * 100);
        setStatus('上传中 ' + file.name + '：' + percent + '%');
      }
    };
    xhr.onload = () => {
      if (xhr.status === 201) {
        setStatus('已上传 ' + file.name, 'ok');
      } else {
        let message = 'HTTP ' + xhr.status;
        try {
          message = JSON.parse(xhr.responseText).error || message;
        } catch {
          /* 非 JSON 响应，沿用状态码 */
        }
        setStatus('上传失败（' + file.name + '）：' + message, 'err');
      }
      resolve();
    };
    xhr.onerror = () => {
      setStatus('上传中断：' + file.name, 'err');
      resolve();
    };
    xhr.send(file);
  });
}

async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  for (const file of files) {
    setStatus('准备上传 ' + file.name);
    await upload(file);
  }
  await loadFiles();
}

async function removeFile(name, btn) {
  if (!confirm('删除 ' + name + '？文件会从磁盘移除，不可恢复。')) return;
  btn.disabled = true;
  try {
    await jsend('/api/files?name=' + encodeURIComponent(name), { method: 'DELETE' });
    setStatus('已删除 ' + name, 'ok');
    await loadFiles();
  } catch (e) {
    setStatus('删除失败：' + e.message, 'err');
    btn.disabled = false;
  }
}

// ───────── 事件绑定 ─────────

els.room.addEventListener('input', () => {
  clearTimeout(roomTimer);
  roomTimer = setTimeout(connect, 400);
});

els.reconnect.addEventListener('click', connect);

els.shared.addEventListener('input', () => {
  clearTimeout(sendTimer);
  sendTimer = setTimeout(push, 300);
});

els.clear.addEventListener('click', async () => {
  if (!room) return;
  if (!confirm('清空这个房间当前的内容？历史记录里仍可以找回。')) return;
  els.shared.value = '';
  lastSent = '';
  try {
    await jsend('/api/sync/clear', { method: 'POST', body: JSON.stringify({ room, clientId }) });
    setSyncHint('已清空 ' + clock(), 'ok');
  } catch (e) {
    setSyncHint('清空失败：' + e.message, 'err');
  }
});

els.clearHistory.addEventListener('click', async () => {
  if (!room) return;
  if (!confirm('清空这个房间的全部历史记录？此操作不可恢复。')) return;
  try {
    await jsend('/api/history?room=' + encodeURIComponent(room), { method: 'DELETE' });
    renderHistory([]);
    setSyncHint('历史已清空', 'ok');
  } catch (e) {
    setSyncHint('清空历史失败：' + e.message, 'err');
  }
});

els.logout.addEventListener('click', async () => {
  try {
    await fetch('/api/logout', { method: 'POST' });
  } catch {
    /* 失败也照样跳走 */
  }
  location.replace('/login');
});

els.drop.addEventListener('click', () => els.picker.click());
els.picker.addEventListener('change', (event) => {
  handleFiles(event.target.files);
  event.target.value = '';
});
els.drop.addEventListener('dragover', (event) => {
  event.preventDefault();
  els.drop.classList.add('active');
});
els.drop.addEventListener('dragleave', () => els.drop.classList.remove('active'));
els.drop.addEventListener('drop', (event) => {
  event.preventDefault();
  els.drop.classList.remove('active');
  handleFiles(event.dataTransfer.files);
});

window.addEventListener('pagehide', () => {
  if (!room) return;
  const text = els.shared.value;
  if (text === lastSent) return;
  lastSent = text;
  fetch('/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ room, text, clientId }),
    keepalive: true,
  }).catch(() => {});
});

// ───────── 启动 ─────────

els.room.value = room;
if (room) {
  connect();
} else {
  setConn('未连接');
  setSyncHint('先填一个房间号，两台电脑填一样的就能同步');
}
loadFiles();
