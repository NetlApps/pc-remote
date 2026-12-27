(() => {
  'use strict';

  const STORAGE_KEY = 'pcremote.settings.v1';
  const HOTKEYS_KEY = 'pcremote.hotkeys.v1';
  const UPDATE_KEY = 'pcremote.update.v1';
  const SHUTDOWN_KEY = 'pcremote.shutdown.v1';
  const DEFAULTS = { ip: '', mac: '', port: 8765, token: '', name: '', lastIp: '' };
  const hasNativeBridge = Boolean(window.PcBridge);

  const DEFAULT_HOTKEYS = [
    { id: 'desktop', name: 'Свернуть всё', combo: 'win+d' },
    { id: 'taskmgr', name: 'Диспетчер задач', combo: 'ctrl+shift+esc' },
    { id: 'explorer', name: 'Проводник', combo: 'win+e' },
    { id: 'switch', name: 'Переключить окно', combo: 'alt+tab' },
    { id: 'close', name: 'Закрыть окно', combo: 'alt+f4' },
    { id: 'copy', name: 'Копировать', combo: 'ctrl+c' },
    { id: 'paste', name: 'Вставить', combo: 'ctrl+v' },
  ];

  const MODIFIERS = new Set(['ctrl', 'control', 'alt', 'shift', 'win', 'windows', 'meta']);
  const SPECIAL_KEYS = new Set([
    'enter', 'return', 'esc', 'escape', 'tab', 'space', 'backspace', 'delete', 'del',
    'insert', 'ins', 'home', 'end', 'pageup', 'pgup', 'pagedown', 'pgdn', 'up', 'down',
    'left', 'right', 'printscreen', 'prtsc', 'pause', 'capslock', 'numlock', 'scrolllock',
    'minus', '-', 'plus', '=', 'comma', ',', 'period', '.', 'slash', '/', 'backslash', '\\',
    'semicolon', ';', 'quote', "'", 'bracketleft', '[', 'bracketright', ']', 'grave', '`',
  ]);

  const Bridge =
    window.PcBridge ||
    {
      getVersion: () => 'web',
      getVersionCode: () => 0,
      getNetworkInfo: () => JSON.stringify({ ip: '', broadcast: '' }),
      wake: () => showToast('Wake-on-LAN работает только в приложении', 'error'),
      httpRequest: (url, method, token, body, callbackId, timeoutMs) => {
        setTimeout(
          () => window.__nativeHttp(callbackId, false, 'Это предпросмотр в браузере. Откройте приложение'),
          250
        );
      },
      discover: (callbackId) => {
        setTimeout(
          () => window.__nativeDiscover(callbackId, false, 'Поиск работает только в приложении'),
          250
        );
      },
      checkUpdate: (callbackId) => {
        setTimeout(
          () => window.__nativeUpdate(callbackId, false, 'Обновления работают только в приложении'),
          250
        );
      },
      downloadUpdate: (versionName, callbackId) => {
        setTimeout(
          () => window.__nativeDownload(callbackId, false, 'Обновления работают только в приложении'),
          250
        );
      },
      pickFile: (callbackId) => {
        setTimeout(
          () => window.__nativeFilePick(callbackId, false, 'Выбор файла работает только в приложении'),
          250
        );
      },
      downloadPcFile: (url, token, name, callbackId) => {
        setTimeout(
          () => window.__nativeFileDownload(callbackId, false, 'Скачивание работает только в приложении'),
          250
        );
      },
      uploadFileToPc: (uri, url, token, callbackId) => {
        setTimeout(
          () => window.__nativeFileUpload(callbackId, false, 'Отправка работает только в приложении'),
          250
        );
      },
      cancelFileTransfer: () => {},
      openDownloadedFile: () => {},
      vibrate: () => {},
      toast: () => {},
    };

  const CONFIRM = {
    shutdown: {
      title: 'Выключить ПК?',
      text: 'Все программы будут закрыты. Включить компьютер обратно можно этой же кнопкой через Wake-on-LAN.',
      button: 'Выключить',
      danger: true,
      icon: '!',
    },
    abort: {
      title: 'Отменить выключение?',
      text: 'Таймер будет снят, компьютер продолжит работать.',
      button: 'Отменить',
      danger: false,
      icon: '↺',
    },
    restart: {
      title: 'Перезагрузить ПК?',
      text: 'Компьютер перезагрузится. Через некоторое время он снова появится в сети.',
      button: 'Перезагрузить',
      danger: false,
      icon: '↻',
    },
    sleep: {
      title: 'Отправить ПК в сон?',
      text: 'Компьютер уснёт. Разбудить его можно кнопкой питания через Wake-on-LAN.',
      button: 'В сон',
      danger: false,
      icon: '☾',
    },
  };

  const els = {};
  const pending = new Map();
  let sequence = 0;
  let toastTimer = null;
  let appsSearchTimer = null;

  const state = {
    settings: loadSettings(),
    online: false,
    checking: false,
    busy: false,
    info: null,
    activeIp: '',
    lastError: '',
    net: { ip: '', broadcast: '' },
    lastHostname: '',
    bootWatch: null,
    bootStartedAt: 0,
    pendingAction: null,
    sheetOpen: false,
    confirmOpen: false,
    appVisible: true,
    pollTimer: null,
    currentVersion: '1.1.9',
    currentVersionCode: 0,
    shotOpen: false,
    shotBusy: false,
    shotData: null,
    remote: {
      open: false,
      starting: false,
      streaming: false,
      firstFrameShown: false,
      streamToken: 0,
      streamAbort: null,
      reconnectTimer: null,
      latestFrame: null,
      decodeWake: null,
      frameWidth: 0,
      frameHeight: 0,
      backend: '',
      received: 0,
      drawn: 0,
      fpsReceived: 0,
      fpsDrawn: 0,
      lastReceived: 0,
      lastDrawn: 0,
      statsAt: 0,
      statsTimer: null,
      streamError: '',
      lastNorm: null,
      inputQueue: [],
      inputBusy: false,
      inputErrorAt: 0,
      pointers: new Map(),
      gesture: null,
    },
    shutdownChoice: 0,
    shutdown: loadShutdown(),
    monitor: {
      known: false,
      on: true,
      explicitOff: false,
      idleSeconds: 0,
      timeoutSeconds: 900,
      checking: false,
      busy: false,
      lastAt: 0,
    },
    appsOpen: false,
    appsBusy: false,
    apps: [],
    appsError: '',
    appsLoadedAt: 0,
    appsRequest: 0,
    hotkeysOpen: false,
    hotkeys: loadHotkeys(),
    editingHotkey: '',
    files: {
      open: false,
      loading: false,
      requestId: 0,
      path: '',
      parent: '',
      roots: [],
      entries: [],
      truncated: false,
      showHidden: false,
      error: '',
      selected: null,
      transfer: null,
      result: null,
    },
    bt: {
      loading: false,
      checked: false,
      running: false,
      state: '',
      openEnabled: false,
      closeEnabled: false,
      error: '',
      lastAt: 0,
    },
    warp: {
      loading: false,
      busy: false,
      pending: '',
      known: false,
      installed: false,
      connected: false,
      status: '',
      reason: '',
      mode: '',
      modeLabel: '',
      modes: [],
      error: '',
    },
    update: {
      checking: false,
      downloading: false,
      checked: false,
      available: false,
      info: null,
      error: '',
    },
  };

  // ------------------------------------------------------------------
  // Настройки
  // ------------------------------------------------------------------

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULTS };
      const parsed = JSON.parse(raw);
      return {
        ip: String(parsed.ip || '').trim(),
        mac: normalizeMac(parsed.mac || ''),
        port: Number(parsed.port) || 8765,
        token: String(parsed.token || '').trim(),
        name: String(parsed.name || '').trim(),
        lastIp: String(parsed.lastIp || '').trim(),
      };
    } catch (error) {
      return { ...DEFAULTS };
    }
  }

  function saveSettings(settings) {
    state.settings = settings;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch (error) {
      // Приватный режим WebView может запрещать запись — настройки останутся в памяти.
    }
  }

  function loadShutdown() {
    try {
      const raw = localStorage.getItem(SHUTDOWN_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const at = Number(parsed.at) || 0;
        if (at > Date.now()) {
          return { at, seconds: Number(parsed.seconds) || 0 };
        }
      }
      localStorage.removeItem(SHUTDOWN_KEY);
    } catch (error) {
      // Некорректная запись не должна мешать запуску.
    }
    return { at: 0, seconds: 0 };
  }

  function saveShutdown() {
    try {
      if (state.shutdown.at > Date.now()) {
        localStorage.setItem(SHUTDOWN_KEY, JSON.stringify(state.shutdown));
      } else {
        localStorage.removeItem(SHUTDOWN_KEY);
      }
    } catch (error) {
      // Таймер останется в памяти.
    }
  }

  function formatDelay(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    if (total < 60) return total + ' с';
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return minutes + ' мин';
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? hours + ' ч ' + rest + ' мин' : hours + ' ч';
  }

  function versionAtLeast(actual, required) {
    const left = String(actual || '').split('.').map((part) => parseInt(part, 10) || 0);
    const right = String(required || '').split('.').map((part) => parseInt(part, 10) || 0);
    for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
      const a = left[index] || 0;
      const b = right[index] || 0;
      if (a > b) return true;
      if (a < b) return false;
    }
    return true;
  }

  function agentSupportsShutdownTimer() {
    return Boolean(state.info && versionAtLeast(state.info.agent_version, '1.1.4'));
  }

  function setShutdownTimer(seconds) {
    const delay = Math.max(1, Math.min(86400, Math.round(Number(seconds) || 0)));
    state.shutdown = { at: Date.now() + delay * 1000, seconds: delay };
    saveShutdown();
    renderShutdownTimer();
  }

  function clearShutdownTimer() {
    state.shutdown = { at: 0, seconds: 0 };
    saveShutdown();
    renderShutdownTimer();
  }

  function renderShutdownTimer() {
    if (!els.shutdownStatus) return;
    const left = state.shutdown.at - Date.now();
    if (left <= 0) {
      els.shutdownStatus.hidden = true;
      return;
    }
    els.shutdownStatus.hidden = false;
    els.shutdownStatusText.textContent = 'Выключение через ' + formatDelay(Math.ceil(left / 1000));
  }

  function normalizeMac(value) {
    const hex = String(value || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    if (hex.length !== 12) return '';
    return hex.match(/.{2}/g).join(':');
  }

  function isValidIp(value) {
    const parts = String(value || '').trim().split('.');
    if (parts.length !== 4) return false;
    return parts.every((part) => {
      if (!/^\d{1,3}$/.test(part)) return false;
      const number = Number(part);
      return number >= 0 && number <= 255;
    });
  }

  function isValidHost(value) {
    const text = String(value || '').trim();
    if (!text || text.length > 253) return false;
    if (isValidIp(text)) return true;
    return /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*$/.test(
      text
    );
  }

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  // ------------------------------------------------------------------
  // Горячие клавиши
  // ------------------------------------------------------------------

  function loadHotkeys() {
    try {
      const raw = localStorage.getItem(HOTKEYS_KEY);
      if (!raw) return DEFAULT_HOTKEYS.map((item) => ({ ...item }));
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return DEFAULT_HOTKEYS.map((item) => ({ ...item }));
      const result = parsed
        .filter((item) => item && item.name && item.combo)
        .slice(0, 12)
        .map((item) => ({
          id: String(item.id || uid()),
          name: String(item.name).slice(0, 40),
          combo: normalizeCombo(item.combo),
        }))
        .filter((item) => !validateCombo(item.combo));
      return result.length ? result : DEFAULT_HOTKEYS.map((item) => ({ ...item }));
    } catch (error) {
      return DEFAULT_HOTKEYS.map((item) => ({ ...item }));
    }
  }

  function saveHotkeys() {
    try {
      localStorage.setItem(HOTKEYS_KEY, JSON.stringify(state.hotkeys));
    } catch (error) {
      // Настройки останутся в памяти.
    }
  }

  function normalizeCombo(value) {
    return String(value || '')
      .trim()
      .toLowerCase()
      .split('+')
      .map((part) => part.trim())
      .filter(Boolean)
      .join('+');
  }

  function comboParts(combo) {
    return String(combo || '')
      .split('+')
      .map((part) => part.trim())
      .filter(Boolean);
  }

  function validateCombo(combo) {
    const parts = comboParts(combo);
    if (!parts.length) return 'Введите сочетание';
    if (parts.length > 5) return 'Слишком много клавиш';
    let mainToken = '';
    let mainCount = 0;
    let modifierCount = 0;
    for (const part of parts) {
      if (MODIFIERS.has(part)) {
        modifierCount += 1;
        continue;
      }
      if (SPECIAL_KEYS.has(part) || /^f([1-9]|1[0-9]|2[0-4])$/.test(part) || (part.length === 1 && /[a-z0-9]/.test(part))) {
        mainToken = part;
        mainCount += 1;
        continue;
      }
      return 'Неизвестная клавиша: ' + part;
    }
    if (mainCount !== 1) return 'Нужна одна основная клавиша';
    if (modifierCount === 0 && !/^f([1-9]|1[0-9]|2[0-4])$/.test(mainToken)) {
      return 'Добавьте Ctrl, Alt, Shift или Win';
    }
    return '';
  }

  function formatCombo(combo) {
    return comboParts(combo)
      .map((part) => {
        if (part.length === 1) return part.toUpperCase();
        return part.charAt(0).toUpperCase() + part.slice(1);
      })
      .join(' + ');
  }

  // ------------------------------------------------------------------
  // Сетевой мост Java ↔ JavaScript
  // ------------------------------------------------------------------

  function activeConfig() {
    if (!state.activeIp) return state.settings;
    return { ...state.settings, ip: state.activeIp };
  }

  function apiRequest(config, path, method = 'GET', body = null, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      if (!config || !config.ip || !config.token) {
        reject(new Error('Заполните IP и токен'));
        return;
      }
      const id = 'http' + ++sequence;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('ПК не отвечает (таймаут)'));
        }
      }, timeoutMs + 1500);
      pending.set(id, { resolve, reject, timer });
      const url = 'http://' + config.ip + ':' + (config.port || 8765) + path;
      const payload = body == null ? '' : JSON.stringify(body);
      try {
        Bridge.httpRequest(url, method, config.token, payload, id, timeoutMs);
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error('Не удалось отправить запрос'));
      }
    });
  }

  window.__nativeHttp = (id, ok, payload) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    if (ok) {
      try {
        request.resolve(payload ? JSON.parse(payload) : {});
      } catch (error) {
        request.resolve({});
      }
    } else {
      request.reject(new Error(payload || 'Ошибка сети'));
    }
  };

  function discoverRequest() {
    return new Promise((resolve, reject) => {
      const id = 'discover' + ++sequence;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          resolve([]);
        }
      }, 7000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      });
      try {
        Bridge.discover(id);
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error('Поиск недоступен'));
      }
    });
  }

  window.__nativeDiscover = (id, ok, payload) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    if (!ok) {
      request.reject(new Error(payload || 'Ошибка поиска'));
      return;
    }
    try {
      request.resolve(JSON.parse(payload || '[]'));
    } catch (error) {
      request.resolve([]);
    }
  };

  function updateRequest() {
    return new Promise((resolve, reject) => {
      const id = 'update' + ++sequence;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('GitHub не ответил вовремя'));
        }
      }, 18000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      });
      try {
        Bridge.checkUpdate(id);
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error('Проверка обновлений недоступна'));
      }
    });
  }

  window.__nativeUpdate = (id, ok, payload) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    if (!ok) {
      request.reject(new Error(payload || 'Не удалось проверить обновления'));
      return;
    }
    try {
      request.resolve(JSON.parse(payload || '{}'));
    } catch (error) {
      request.reject(new Error('Некорректный ответ GitHub'));
    }
  };

  function downloadRequest(versionName) {
    return new Promise((resolve, reject) => {
      const id = 'download' + ++sequence;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('Скачивание обновления заняло слишком много времени'));
        }
      }, 90000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      });
      try {
        Bridge.downloadUpdate(versionName || '', id);
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error('Загрузка обновления недоступна'));
      }
    });
  }

  window.__nativeDownload = (id, ok, payload) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    if (ok) {
      request.resolve(payload || 'Установщик открыт');
    } else {
      request.reject(new Error(payload || 'Не удалось скачать обновление'));
    }
  };

  // ------------------------------------------------------------------
  // Статус
  // ------------------------------------------------------------------

  function sessionReady() {
    return Boolean(state.online && state.info && state.info.session && state.info.session.ok);
  }

  function statusCandidates() {
    const list = [];
    const seen = new Set();
    [state.settings.ip, state.activeIp, state.settings.lastIp].forEach((value) => {
      const address = String(value || '').trim();
      const key = address.toLowerCase();
      if (!address || seen.has(key)) return;
      seen.add(key);
      list.push(address);
    });
    return list;
  }

  async function refreshStatus(options = {}) {
    if (state.checking) return;
    if (!state.settings.ip || !state.settings.token) {
      state.online = false;
      state.info = null;
      state.activeIp = '';
      render();
      return;
    }

    state.checking = true;
    if (!options.silent) render();

    const candidates = statusCandidates();
    let data = null;
    let usedIp = '';
    let failure = null;
    try {
      for (const candidateIp of candidates) {
        try {
          data = await apiRequest(
            { ...state.settings, ip: candidateIp },
            '/status',
            'GET',
            null,
            candidates.length > 1 ? 6000 : 8000
          );
          usedIp = candidateIp;
          break;
        } catch (error) {
          failure = error;
        }
      }
      if (!data) throw failure || new Error('Нет связи');

      state.online = true;
      state.info = data;
      state.activeIp = String(data.ip || usedIp || '').trim();
      state.lastError = '';
      const lastIp = String(data.ip || '').trim();
      if (lastIp && lastIp !== state.settings.lastIp) {
        saveSettings({ ...state.settings, lastIp });
      }
      if (state.bootWatch) {
        stopBootWatch();
        showToast('ПК включился и на связи');
        vibrate(35);
      }
      if (sessionReady() && !state.monitor.known) {
        refreshMonitorState({ silent: true });
      }
      if (sessionReady() && !state.warp.known) {
        refreshWarp({ silent: true });
      }
    } catch (error) {
      state.online = false;
      state.info = null;
      state.activeIp = '';
      state.lastError = error.message || 'Нет связи';
      if (state.bootWatch && Date.now() - state.bootStartedAt > 120000) {
        stopBootWatch();
        showToast('ПК не ответил за 2 минуты. Проверьте Wake-on-LAN в BIOS', 'error', 5000);
      }
    } finally {
      state.checking = false;
      render();
    }
  }

  function startBootWatch() {
    stopBootWatch();
    state.bootStartedAt = Date.now();
    state.bootWatch = setInterval(() => {
      if (!state.appVisible || document.hidden) return;
      refreshStatus({ silent: true });
    }, 3000);
    render();
  }

  function stopBootWatch() {
    if (state.bootWatch) {
      clearInterval(state.bootWatch);
      state.bootWatch = null;
    }
  }

  // ------------------------------------------------------------------
  // Отрисовка
  // ------------------------------------------------------------------

  function render() {
    const configured = Boolean(state.settings.ip && state.settings.token);
    const online = state.online;
    const checking = state.checking;
    const ready = sessionReady();

    els.statusDot.className =
      'dot ' + (online ? 'online' : checking ? 'checking' : 'offline');
    els.statusText.textContent = !configured
      ? 'Не настроено'
      : checking && !online
        ? 'Проверяю…'
        : online
          ? 'ПК включён'
          : state.bootWatch
            ? 'ПК загружается…'
            : 'ПК не отвечает';

    els.pcName.textContent =
      (state.info && state.info.hostname) || state.settings.name || 'Ваш ПК';

    if (online && state.info) {
      els.pcMeta.textContent =
        (state.info.ip || state.settings.ip) + ' · ' + formatUptime(state.info.uptime_sec);
    } else if (configured) {
      els.pcMeta.textContent = state.settings.ip;
    } else {
      els.pcMeta.textContent = 'Укажите IP и токен в настройках';
    }

    els.pcBadge.textContent = online ? 'Онлайн' : configured ? 'Офлайн' : 'Не настроено';
    els.pcBadge.className = 'pc-badge' + (online ? ' on' : '');

    if (state.busy) {
      els.powerLabel.textContent = 'Отправляю…';
    } else {
      els.powerLabel.textContent = online ? 'Выключить' : 'Включить';
    }

    els.powerHint.textContent = online
      ? 'ПК в сети — нажмите, чтобы выключить'
      : state.bootWatch
        ? 'Ждём, пока ПК загрузится…'
        : 'Отправьте сигнал Wake-on-LAN';

    els.powerBtn.classList.toggle('online', online);
    els.powerBtn.classList.toggle('busy', state.busy);
    els.powerBtn.disabled = state.busy;

    document.querySelectorAll('[data-action]').forEach((button) => {
      button.disabled = !online || state.busy;
    });

    document.querySelectorAll('[data-session]').forEach((button) => {
      button.disabled = !ready;
    });
    if (els.filesBtn) els.filesBtn.disabled = !filesSupported();

    if (state.online && !ready) {
      els.sessionHint.hidden = false;
      els.sessionHint.textContent =
        'Помощник сессии не запущен. Громкость, медиа, скриншоты, управление ПК и программы недоступны — переустановите агент на ПК.';
    } else {
      els.sessionHint.hidden = true;
    }

    els.refreshBtn.classList.toggle('spinning', checking);

    const notes = [];
    if (state.lastError && !online && configured) notes.push(state.lastError);
    if (state.net.ip) notes.push('Телефон: ' + state.net.ip);
    if (configured && isValidIp(state.settings.ip) && state.net.ip) {
      const phoneSubnet = state.net.ip.split('.').slice(0, 3).join('.');
      const pcSubnet = state.settings.ip.split('.').slice(0, 3).join('.');
      if (phoneSubnet !== pcSubnet) notes.push('⚠ Телефон и ПК в разных подсетях');
    }
    els.netHint.textContent = notes.join(' · ');
    els.netHint.classList.toggle('warn', notes.some((note) => note.startsWith('⚠')));

    renderBt();
    renderWarp();
    renderUpdate();
    renderMonitor();
    updateRemoteUi();
  }

  function formatUptime(seconds) {
    const total = Math.max(0, Number(seconds) || 0);
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (days > 0) return days + ' д ' + hours + ' ч';
    if (hours > 0) return hours + ' ч ' + minutes + ' мин';
    return Math.max(1, minutes) + ' мин';
  }

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value >= 1024 * 1024 * 1024 * 1024) return (value / (1024 * 1024 * 1024 * 1024)).toFixed(2) + ' ТБ';
    if (value >= 1024 * 1024 * 1024) return (value / (1024 * 1024 * 1024)).toFixed(2) + ' ГБ';
    if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' МБ';
    if (value >= 1024) return Math.round(value / 1024) + ' КБ';
    return value + ' Б';
  }

  function refreshNetworkInfo() {
    try {
      const data = JSON.parse(Bridge.getNetworkInfo() || '{}');
      state.net = { ip: data.ip || '', broadcast: data.broadcast || '' };
    } catch (error) {
      state.net = { ip: '', broadcast: '' };
    }
    updateNetworkNote();
    render();
  }

  function updateNetworkNote() {
    if (!els.networkNote) return;
    if (state.net.ip) {
      els.networkNote.textContent =
        'Телефон в Wi-Fi: ' + state.net.ip + '. ПК должен быть в этой же сети.';
    } else {
      els.networkNote.textContent =
        'Телефон не в Wi-Fi. Для управления ПК подключитесь к домашней сети.';
    }
  }

  // ------------------------------------------------------------------
  // Power
  // ------------------------------------------------------------------

  function handlePower() {
    if (state.online) {
      openConfirm('shutdown');
      return;
    }
    wakePc();
  }

  function wakePc() {
    if (!state.settings.mac) {
      openSettings();
      showToast('Сначала укажите MAC-адрес ПК', 'error');
      return;
    }
    if (!hasNativeBridge) {
      showToast('Wake-on-LAN работает только в приложении', 'error');
      return;
    }
    Bridge.wake(state.settings.mac, state.settings.ip, state.net.broadcast || '');
    vibrate(40);
    showToast('Сигнал включения отправлен. Ждём ПК…');
    startBootWatch();
  }

  function openConfirm(action) {
    const config = CONFIRM[action];
    if (!config) return;
    state.pendingAction = action;
    state.confirmOpen = true;
    els.confirmTitle.textContent = config.title;
    els.confirmText.textContent = config.text;
    els.confirmIcon.textContent = config.icon;
    els.confirmIcon.className = 'modal-icon' + (config.danger ? '' : ' primary');
    els.okConfirm.textContent = config.button;
    els.okConfirm.className = config.danger ? 'danger-btn' : 'primary-btn';
    els.shutdownTimer.hidden = action !== 'shutdown';
    if (action === 'shutdown') {
      resetShutdownPicker();
      const timerReady = agentSupportsShutdownTimer();
      els.shutdownTimerNote.hidden = timerReady;
      document.querySelectorAll('[data-delay]').forEach((button) => {
        button.disabled = Number(button.dataset.delay) > 0 && !timerReady;
      });
      els.shutdownMinutes.disabled = !timerReady;
    }

    els.modalBackdrop.hidden = false;
    els.confirmModal.hidden = false;
    requestAnimationFrame(() => {
      els.modalBackdrop.classList.add('show');
      els.confirmModal.classList.add('show');
    });
  }

  function resetShutdownPicker() {
    state.shutdownChoice = 0;
    if (els.shutdownMinutes) els.shutdownMinutes.value = '';
    document.querySelectorAll('[data-delay]').forEach((button) => {
      button.classList.toggle('is-active', Number(button.dataset.delay) === 0);
    });
    updateShutdownConfirm();
  }

  function selectShutdownDelay(seconds) {
    state.shutdownChoice = Math.max(0, Math.min(86400, Math.round(Number(seconds) || 0)));
    if (els.shutdownMinutes) els.shutdownMinutes.value = '';
    document.querySelectorAll('[data-delay]').forEach((button) => {
      button.classList.toggle(
        'is-active',
        Number(button.dataset.delay) === state.shutdownChoice
      );
    });
    updateShutdownConfirm();
  }

  function updateShutdownConfirm() {
    if (state.pendingAction !== 'shutdown') return;
    const seconds = state.shutdownChoice;
    if (seconds > 0) {
      els.confirmText.textContent =
        'ПК выключится через ' + formatDelay(seconds) + '. Все программы будут закрыты.';
      els.okConfirm.textContent = 'Запланировать';
    } else {
      els.confirmText.textContent = CONFIRM.shutdown.text;
      els.okConfirm.textContent = CONFIRM.shutdown.button;
    }
  }

  function hideConfirm() {
    state.confirmOpen = false;
    state.pendingAction = null;
    els.modalBackdrop.classList.remove('show');
    els.confirmModal.classList.remove('show');
    setTimeout(() => {
      if (!state.confirmOpen) {
        els.modalBackdrop.hidden = true;
        els.confirmModal.hidden = true;
      }
    }, 240);
  }

  async function runAction(action) {
    state.busy = true;
    render();
    try {
      const delaySeconds =
        action === 'shutdown' ? Math.max(0, Number(state.shutdownChoice) || 0) : 0;
      const scheduled = action === 'shutdown' && delaySeconds > 0;
      const endpoint = scheduled ? '/shutdown_timer' : '/' + action;
      const body = scheduled ? { seconds: delaySeconds } : null;
      const result = await apiRequest(activeConfig(), endpoint, 'POST', body);
      vibrate(30);
      showToast(result.message || 'Команда выполнена');
      if (scheduled) {
        setShutdownTimer(delaySeconds);
      } else if (action === 'shutdown' || action === 'sleep') {
        if (action === 'shutdown') clearShutdownTimer();
        setTimeout(() => {
          if (state.online) {
            state.online = false;
            state.info = null;
            state.lastError = action === 'sleep' ? 'ПК спит' : 'ПК выключается';
            render();
          }
        }, 3500);
      } else if (action === 'abort') {
        clearShutdownTimer();
      }
    } catch (error) {
      showToast(error.message || 'Не удалось выполнить команду', 'error', 4500);
    } finally {
      state.busy = false;
      render();
    }
  }

  // ------------------------------------------------------------------
  // Команды в сессии пользователя
  // ------------------------------------------------------------------

  async function command(path, body, options = {}) {
    if (!state.online) {
      showToast('ПК не в сети', 'error');
      return null;
    }
    if (!sessionReady()) {
      showToast('Помощник сессии не запущен. Переустановите агент на ПК', 'error', 4500);
      return null;
    }
    try {
      const result = await apiRequest(
        activeConfig(),
        path,
        'POST',
        body || {},
        options.timeout || 12000
      );
      if (options.vibrate !== false) vibrate(22);
      if (!options.silent) {
        showToast(result.message || 'Готово', '', options.toastDuration || 2400);
      }
      return result;
    } catch (error) {
      showToast(error.message || 'Команда не выполнена', 'error', 4500);
      return null;
    }
  }

  async function sendVolume(steps) {
    const result = await command('/volume', { steps }, { silent: true, vibrate: false, timeout: 12000 });
    if (result) {
      vibrate(12);
      showToast(steps > 0 ? 'Громкость +' : 'Громкость −', '', 900);
    }
  }

  async function toggleMute() {
    await command('/volume', { mute: true }, { timeout: 12000 });
  }

  async function sendMedia(key) {
    await command('/media', { key }, { timeout: 12000 });
  }

  async function sendHotkey(combo) {
    await command('/hotkey', { combo }, { timeout: 12000 });
  }

  // ------------------------------------------------------------------
  // Скриншот
  // ------------------------------------------------------------------

  const SHOT_MAX_ZOOM = 10;
  const SHOT_DOUBLE_TAP_SCALE = 2.5;
  const shotView = {
    scale: 1,
    x: 0,
    y: 0,
    pointers: new Map(),
    pinch: null,
    pan: null,
    lastTap: 0,
    lastTapX: 0,
    lastTapY: 0,
  };

  function shotCenter() {
    const rect = els.shotFrame.getBoundingClientRect();
    return {
      cx: rect.left + rect.width / 2,
      cy: rect.top + rect.height / 2,
    };
  }

  function shotClamp() {
    const baseW = els.shotImage.offsetWidth || 0;
    const baseH = els.shotImage.offsetHeight || 0;
    if (!baseW || !baseH) return;
    const maxX = Math.max(0, (baseW * shotView.scale - els.shotFrame.clientWidth) / 2);
    const maxY = Math.max(0, (baseH * shotView.scale - els.shotFrame.clientHeight) / 2);
    shotView.x = Math.min(maxX, Math.max(-maxX, shotView.x));
    shotView.y = Math.min(maxY, Math.max(-maxY, shotView.y));
  }

  function shotApply() {
    if (!els.shotImage) return;
    els.shotImage.style.transform =
      'translate3d(' +
      shotView.x.toFixed(2) +
      'px, ' +
      shotView.y.toFixed(2) +
      'px, 0) scale(' +
      shotView.scale.toFixed(3) +
      ')';
    const rounded = Math.round(shotView.scale * 10) / 10;
    const label = String(rounded).replace('.', ',') + '×';
    els.shotZoomLevel.textContent = label;
    const atMin = shotView.scale <= 1.001;
    const atMax = shotView.scale >= SHOT_MAX_ZOOM - 0.001;
    els.shotZoomOut.disabled = atMin;
    els.shotZoomIn.disabled = atMax;
    els.shotZoomReset.disabled = atMin;
    els.shotZoomReset.setAttribute('aria-label', 'Сбросить масштаб, сейчас ' + label);
    els.shotFrame.classList.toggle('zoomed', !atMin);
  }

  function shotReset(apply = true) {
    shotView.scale = 1;
    shotView.x = 0;
    shotView.y = 0;
    shotView.pointers.clear();
    shotView.pinch = null;
    shotView.pan = null;
    shotView.lastTap = 0;
    if (apply && els.shotImage) {
      els.shotImage.style.transform = '';
      shotApply();
    }
  }

  function shotZoomAt(nextScale, clientX, clientY) {
    const scale = Math.min(SHOT_MAX_ZOOM, Math.max(1, nextScale));
    if (Math.abs(scale - shotView.scale) < 0.001) return;
    const center = shotCenter();
    const fx = clientX - center.cx;
    const fy = clientY - center.cy;
    const ratio = scale / shotView.scale;
    shotView.x = fx - (fx - shotView.x) * ratio;
    shotView.y = fy - (fy - shotView.y) * ratio;
    shotView.scale = scale;
    shotClamp();
    shotApply();
  }

  function shotZoomCenter(factor) {
    const center = shotCenter();
    shotZoomAt(shotView.scale * factor, center.cx, center.cy);
  }

  function shotPointerPoints() {
    return Array.from(shotView.pointers.values());
  }

  function shotStartPinch() {
    const points = shotPointerPoints();
    if (points.length < 2) return;
    const midX = (points[0].x + points[1].x) / 2;
    const midY = (points[0].y + points[1].y) / 2;
    const dx = points[0].x - points[1].x;
    const dy = points[0].y - points[1].y;
    const center = shotCenter();
    shotView.pan = null;
    shotView.pinch = {
      startDist: Math.max(1, Math.hypot(dx, dy)),
      startScale: shotView.scale,
      anchorX: (midX - center.cx - shotView.x) / shotView.scale,
      anchorY: (midY - center.cy - shotView.y) / shotView.scale,
    };
    shotView.lastTap = 0;
  }

  function onShotPointerDown(event) {
    if (els.shotImage.hidden) return;
    if (event.target.closest && event.target.closest('.shot-zoom-bar')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (shotView.pointers.size >= 2) return;
    event.preventDefault();
    try {
      els.shotFrame.setPointerCapture(event.pointerId);
    } catch (error) {
      // Захват не критичен.
    }
    shotView.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (shotView.pointers.size === 1) {
      shotView.pinch = null;
      shotView.pan = {
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startTx: shotView.x,
        startTy: shotView.y,
        moved: false,
        eligible: true,
        startedAt: Date.now(),
      };
    } else {
      shotStartPinch();
    }
  }

  function onShotPointerMove(event) {
    const point = shotView.pointers.get(event.pointerId);
    if (!point) return;
    point.x = event.clientX;
    point.y = event.clientY;
    event.preventDefault();
    if (shotView.pinch && shotView.pointers.size >= 2) {
      const points = shotPointerPoints();
      const dx = points[0].x - points[1].x;
      const dy = points[0].y - points[1].y;
      const midX = (points[0].x + points[1].x) / 2;
      const midY = (points[0].y + points[1].y) / 2;
      const center = shotCenter();
      const nextScale = Math.min(
        SHOT_MAX_ZOOM,
        Math.max(
          1,
          shotView.pinch.startScale *
            (Math.hypot(dx, dy) / shotView.pinch.startDist)
        )
      );
      shotView.scale = nextScale;
      shotView.x = midX - center.cx - shotView.pinch.anchorX * nextScale;
      shotView.y = midY - center.cy - shotView.pinch.anchorY * nextScale;
      shotClamp();
      shotApply();
      return;
    }
    if (shotView.pan && shotView.pan.id === event.pointerId) {
      const dx = event.clientX - shotView.pan.startX;
      const dy = event.clientY - shotView.pan.startY;
      if (Math.hypot(dx, dy) > 6) shotView.pan.moved = true;
      if (shotView.scale > 1.001) {
        shotView.x = shotView.pan.startTx + dx;
        shotView.y = shotView.pan.startTy + dy;
        shotClamp();
        shotApply();
      }
    }
  }

  function onShotPointerEnd(event, cancelled) {
    if (!shotView.pointers.delete(event.pointerId)) return;
    try {
      els.shotFrame.releasePointerCapture(event.pointerId);
    } catch (error) {
      // Захват уже снят.
    }
    if (shotView.pointers.size === 1) {
      if (shotView.pinch) {
        const points = shotPointerPoints();
        const pointerId = Array.from(shotView.pointers.keys())[0];
        shotView.pinch = null;
        shotView.pan = {
          id: pointerId,
          startX: points[0].x,
          startY: points[0].y,
          startTx: shotView.x,
          startTy: shotView.y,
          moved: true,
          eligible: false,
          startedAt: Date.now(),
        };
      }
      return;
    }
    if (shotView.pointers.size > 0) return;
    const pan = shotView.pan;
    shotView.pinch = null;
    shotView.pan = null;
    if (
      !cancelled &&
      pan &&
      pan.id === event.pointerId &&
      pan.eligible &&
      !pan.moved &&
      Date.now() - pan.startedAt < 320
    ) {
      handleShotTap(event.clientX, event.clientY);
    }
    if (shotView.scale <= 1.02) {
      shotReset();
    } else {
      shotClamp();
      shotApply();
    }
  }

  function handleShotTap(x, y) {
    const now = Date.now();
    const doubleTap =
      now - shotView.lastTap < 360 &&
      Math.hypot(x - shotView.lastTapX, y - shotView.lastTapY) < 44;
    if (!doubleTap) {
      shotView.lastTap = now;
      shotView.lastTapX = x;
      shotView.lastTapY = y;
      return;
    }
    shotView.lastTap = 0;
    if (shotView.scale > 1.02) {
      shotReset();
    } else {
      shotZoomAt(SHOT_DOUBLE_TAP_SCALE, x, y);
    }
    vibrate(10);
  }

  function onShotWheel(event) {
    if (els.shotImage.hidden) return;
    event.preventDefault();
    const factor = Math.exp(-event.deltaY * 0.0015);
    shotZoomAt(shotView.scale * factor, event.clientX, event.clientY);
  }

  function onShotImageLoad() {
    if (!state.shotOpen) return;
    els.shotLoader.hidden = true;
    els.shotImage.hidden = false;
    els.shotZoomBar.hidden = false;
    shotReset();
  }

  function openScreenshot() {
    if (!sessionReady()) {
      showToast('Помощник сессии не запущен', 'error');
      return;
    }
    state.shotOpen = true;
    state.shotData = null;
    shotReset(false);
    els.shotImage.style.transform = '';
    els.shotImage.hidden = true;
    els.shotImage.removeAttribute('src');
    els.shotZoomBar.hidden = true;
    els.shotLoader.hidden = false;
    els.shotMeta.textContent = 'Делаю снимок…';
    els.shotBackdrop.hidden = false;
    els.shotModal.hidden = false;
    requestAnimationFrame(() => {
      els.shotBackdrop.classList.add('show');
      els.shotModal.classList.add('show');
    });
    loadScreenshot();
  }

  function closeScreenshot() {
    state.shotOpen = false;
    state.shotData = null;
    shotReset(false);
    els.shotZoomBar.hidden = true;
    els.shotBackdrop.classList.remove('show');
    els.shotModal.classList.remove('show');
    setTimeout(() => {
      if (!state.shotOpen) {
        els.shotBackdrop.hidden = true;
        els.shotModal.hidden = true;
      }
    }, 240);
  }

  async function loadScreenshot() {
    if (state.shotBusy) return;
    state.shotBusy = true;
    shotReset(false);
    els.shotImage.style.transform = '';
    els.shotImage.hidden = true;
    els.shotImage.removeAttribute('src');
    els.shotZoomBar.hidden = true;
    els.shotLoader.hidden = false;
    els.shotMeta.textContent = 'Делаю снимок…';
    renderShotButtons();
    try {
      const data = await apiRequest(activeConfig(), '/screenshot', 'GET', null, 30000);
      if (!data || !data.image) throw new Error('Снимок не получен');
      state.shotData = data;
      els.shotMeta.textContent =
        (data.dimensions || 'экран ПК') + (data.size ? ' · ' + formatBytes(data.size) : '');
      els.shotImage.src = 'data:' + (data.mime || 'image/png') + ';base64,' + data.image;
      vibrate(18);
    } catch (error) {
      els.shotMeta.textContent = error.message || 'Не удалось сделать снимок';
      els.shotLoader.hidden = true;
      els.shotZoomBar.hidden = true;
      showToast(error.message || 'Не удалось сделать снимок', 'error', 4500);
    } finally {
      state.shotBusy = false;
      renderShotButtons();
    }
  }

  function renderShotButtons() {
    if (!els.shotRefresh) return;
    els.shotRefresh.disabled = state.shotBusy;
    els.shotMonitorOff.disabled = state.shotBusy || !state.shotData;
  }

  // ------------------------------------------------------------------
  // Управление ПК: трансляция экрана, курсор, клавиатура, прокрутка
  // ------------------------------------------------------------------

  const REMOTE_STREAM_FPS = 40;
  const REMOTE_STREAM_MAX = 1024;
  const REMOTE_STREAM_QUALITY = 58;
  const REMOTE_SCROLL_FACTOR = 6;
  const REMOTE_ASCII = new TextDecoder('ascii');
  let remoteCtx = null;

  function remoteSupported() {
    return Boolean(
      sessionReady() &&
        state.info &&
        versionAtLeast(state.info.agent_version, '1.1.9') &&
        versionAtLeast(state.info.session && state.info.session.version, '1.1.9')
    );
  }

  function remoteStreamUrl() {
    const config = activeConfig();
    return (
      'http://' +
      config.ip +
      ':' +
      (config.port || 8765) +
      '/screen/stream?fps=' +
      REMOTE_STREAM_FPS +
      '&max=' +
      REMOTE_STREAM_MAX +
      '&quality=' +
      REMOTE_STREAM_QUALITY +
      '&_=' +
      Date.now()
    );
  }

  function renderRemoteHotkeys() {
    if (!els.remoteHotkeys) return;
    els.remoteHotkeys.textContent = '';
    if (!state.hotkeys.length) {
      const empty = document.createElement('span');
      empty.className = 'remote-hotkeys-empty';
      empty.textContent = 'Нет сохранённых сочетаний';
      els.remoteHotkeys.appendChild(empty);
      return;
    }
    state.hotkeys.forEach((hotkey) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'remote-hotkey-btn';
      button.dataset.remoteHotkeyId = hotkey.id;
      const title = document.createElement('strong');
      title.textContent = hotkey.name;
      const combo = document.createElement('small');
      combo.textContent = formatCombo(hotkey.combo);
      button.appendChild(title);
      button.appendChild(combo);
      els.remoteHotkeys.appendChild(button);
    });
  }

  function updateRemoteUi() {
    if (!els.remoteModal) return;
    const r = state.remote;
    const live = Boolean(r.open && r.streaming && r.firstFrameShown);
    const inputDisabled = !live;
    if (els.remoteLiveDot) {
      els.remoteLiveDot.classList.toggle('live', live);
      els.remoteLiveDot.classList.toggle(
        'error',
        Boolean(r.open && r.streamError && !r.streaming)
      );
    }
    if (els.remoteStatus) {
      if (!r.open) {
        els.remoteStatus.textContent = 'Подключение…';
      } else if (live) {
        const dims =
          r.frameWidth && r.frameHeight ? r.frameWidth + '×' + r.frameHeight + ' · ' : '';
        els.remoteStatus.textContent =
          dims + 'поток ' + r.fpsReceived + ' FPS · показ ' + r.fpsDrawn + ' FPS';
      } else if (r.streamError) {
        els.remoteStatus.textContent = r.streamError;
      } else {
        els.remoteStatus.textContent = r.starting
          ? 'Подключаюсь к экрану ПК…'
          : 'Ожидание потока…';
      }
    }
    if (els.remoteLoader) {
      els.remoteLoader.hidden = live || !r.open;
      const failed = Boolean(r.open && r.streamError && !r.streaming);
      els.remoteLoader.classList.toggle('error', failed);
      if (els.remoteLoaderText) {
        els.remoteLoaderText.textContent = failed
          ? r.streamError
          : 'Запускаю трансляцию экрана…';
      }
      if (els.remoteLoaderSub) {
        els.remoteLoaderSub.textContent = failed
          ? 'Проверьте, что ПК и агент 1.1.9 доступны'
          : 'Обычно это занимает меньше секунды';
      }
    }
    if (els.remoteBadge) {
      els.remoteBadge.hidden = !live;
      if (live) {
        els.remoteBadge.textContent = r.fpsDrawn > 0 ? r.fpsDrawn + ' FPS' : 'LIVE';
      }
    }
    [
      els.remoteLeft,
      els.remoteRight,
      els.remoteDouble,
      els.remoteScrollUp,
      els.remoteScrollDown,
      els.remoteSendText,
    ].forEach((button) => {
      if (button) button.disabled = inputDisabled;
    });
    if (els.remoteText) els.remoteText.disabled = inputDisabled;
    document
      .querySelectorAll('#remoteKeys .remote-key, #remoteHotkeys .remote-hotkey-btn')
      .forEach((button) => {
        button.disabled = inputDisabled;
      });
    if (els.remoteRefresh) els.remoteRefresh.disabled = !r.open || r.starting;
  }

  function stopRemoteStream() {
    const r = state.remote;
    r.streamToken += 1;
    if (r.reconnectTimer) {
      clearTimeout(r.reconnectTimer);
      r.reconnectTimer = null;
    }
    if (r.streamAbort) {
      try {
        r.streamAbort.abort();
      } catch (error) {
        // Поток уже закрыт.
      }
      r.streamAbort = null;
    }
    r.starting = false;
    r.streaming = false;
    r.firstFrameShown = false;
    r.latestFrame = null;
    r.streamError = '';
  }

  function remoteStartStats() {
    const r = state.remote;
    if (r.statsTimer) clearInterval(r.statsTimer);
    r.lastReceived = r.received;
    r.lastDrawn = r.drawn;
    r.statsAt = performance.now();
    r.statsTimer = setInterval(() => {
      if (!r.open) return;
      const now = performance.now();
      const elapsed = Math.max(0.1, (now - r.statsAt) / 1000);
      r.statsAt = now;
      const received = r.received;
      const drawn = r.drawn;
      r.fpsReceived = Math.max(0, Math.round((received - r.lastReceived) / elapsed));
      r.fpsDrawn = Math.max(0, Math.round((drawn - r.lastDrawn) / elapsed));
      r.lastReceived = received;
      r.lastDrawn = drawn;
      updateRemoteUi();
    }, 1000);
  }

  function remoteStartStream() {
    const r = state.remote;
    if (!r.open) return;
    if (r.streamAbort) {
      try {
        r.streamAbort.abort();
      } catch (error) {
        // Предыдущий поток уже закрыт.
      }
      r.streamAbort = null;
    }
    if (r.reconnectTimer) {
      clearTimeout(r.reconnectTimer);
      r.reconnectTimer = null;
    }
    const token = ++r.streamToken;
    r.starting = true;
    r.streaming = false;
    r.firstFrameShown = false;
    r.latestFrame = null;
    r.streamError = '';
    r.backend = '';
    r.received = 0;
    r.drawn = 0;
    r.fpsReceived = 0;
    r.fpsDrawn = 0;
    r.lastReceived = 0;
    r.lastDrawn = 0;
    r.statsAt = performance.now();
    updateRemoteUi();
    remoteFetchStream(token);
  }

  async function remoteFetchStream(token) {
    const r = state.remote;
    if (!r.open || r.streamToken !== token) return;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    r.streamAbort = controller;
    let failure = '';
    let failureStatus = 0;
    try {
      const response = await fetch(remoteStreamUrl(), {
        method: 'GET',
        headers: { 'X-Auth-Token': activeConfig().token },
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      });
      if (!r.open || r.streamToken !== token) {
        try {
          if (response.body && response.body.cancel) response.body.cancel();
        } catch (error) {
          // Поток уже не нужен.
        }
        return;
      }
      if (!response.ok) {
        let message = 'Поток недоступен (' + response.status + ')';
        try {
          const data = await response.json();
          if (data && data.error) message = data.error;
        } catch (error) {
          // Ответ без JSON.
        }
        const streamFailure = new Error(message);
        streamFailure.status = response.status;
        throw streamFailure;
      }
      if (!response.body || typeof response.body.getReader !== 'function') {
        throw new Error('Этот WebView не умеет принимать видеопоток');
      }
      r.backend = response.headers.get('X-Capture-Backend') || '';
      r.starting = false;
      r.streaming = true;
      r.firstFrameShown = false;
      r.streamError = '';
      updateRemoteUi();
      remoteDecodeLoop(token);
      const reader = response.body.getReader();
      let buffer = new Uint8Array(0);
      while (r.open && r.streamToken === token) {
        const read = await reader.read();
        if (read.done) break;
        if (!read.value || !read.value.length) continue;
        const merged = new Uint8Array(buffer.length + read.value.length);
        merged.set(buffer, 0);
        merged.set(read.value, buffer.length);
        buffer = remoteConsumeFrames(merged, (frame) => {
          r.latestFrame = frame;
          r.received += 1;
          if (r.decodeWake) {
            const wake = r.decodeWake;
            r.decodeWake = null;
            wake();
          }
        });
      }
      try {
        await reader.cancel();
      } catch (error) {
        // Читатель уже закрыт.
      }
      if (!r.open || r.streamToken !== token) return;
      failure = 'Поток экрана остановлен';
    } catch (error) {
      if (!r.open || r.streamToken !== token) return;
      if (error && error.name === 'AbortError') return;
      failure = (error && error.message) || 'Не удалось открыть поток экрана';
      failureStatus = Number(error && error.status) || 0;
    }
    if (!r.open || r.streamToken !== token) return;
    r.starting = false;
    r.streaming = false;
    r.firstFrameShown = false;
    r.streamError = failure || 'Поток экрана остановлен';
    r.streamAbort = null;
    updateRemoteUi();
    const delay = failureStatus === 409 ? 700 : 1200;
    r.reconnectTimer = setTimeout(() => {
      r.reconnectTimer = null;
      if (state.remote.open && state.remote.streamToken === token) remoteStartStream();
    }, delay);
  }

  function findHeaderEnd(buffer) {
    for (let index = 0; index + 3 < buffer.length; index += 1) {
      if (
        buffer[index] === 13 &&
        buffer[index + 1] === 10 &&
        buffer[index + 2] === 13 &&
        buffer[index + 3] === 10
      ) {
        return index;
      }
    }
    return -1;
  }

  function remoteConsumeFrames(buffer, onFrame) {
    let data = buffer;
    for (;;) {
      const headerEnd = findHeaderEnd(data);
      if (headerEnd < 0) {
        return data.length > 65536 ? data.slice(-4) : data;
      }
      const header = REMOTE_ASCII.decode(data.subarray(0, headerEnd));
      const match = /content-length\s*:\s*(\d+)/i.exec(header);
      if (!match) {
        data = data.slice(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const frameStart = headerEnd + 4;
      const frameEnd = frameStart + length;
      if (!length || length > 8 * 1024 * 1024) {
        data = data.slice(frameStart);
        continue;
      }
      if (data.length < frameEnd) return data;
      const frame = data.slice(frameStart, frameEnd);
      data = data.slice(frameEnd);
      if (data.length >= 2 && data[0] === 13 && data[1] === 10) {
        data = data.slice(2);
      }
      onFrame(frame);
    }
  }

  function remoteDecodeWithImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const image = new Image();
      image.onload = () => {
        URL.revokeObjectURL(url);
        resolve(image);
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Кадр не декодирован'));
      };
      image.src = url;
    });
  }

  function remoteDecodeFrame(bytes) {
    const blob = new Blob([bytes], { type: 'image/jpeg' });
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(blob).catch(() => remoteDecodeWithImage(blob));
    }
    return remoteDecodeWithImage(blob);
  }

  async function remoteDecodeLoop(token) {
    const r = state.remote;
    while (r.open && r.streamToken === token) {
      if (!r.latestFrame) {
        await new Promise((resolve) => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            if (r.decodeWake === finish) r.decodeWake = null;
            resolve();
          };
          const timer = setTimeout(finish, 120);
          r.decodeWake = finish;
        });
        continue;
      }
      const bytes = r.latestFrame;
      r.latestFrame = null;
      let image = null;
      try {
        image = await remoteDecodeFrame(bytes);
      } catch (error) {
        continue;
      }
      if (!r.open || r.streamToken !== token) {
        if (image && image.close) image.close();
        break;
      }
      remoteDrawFrame(image);
      if (image && image.close) image.close();
    }
  }

  function remoteDrawFrame(image) {
    const r = state.remote;
    const width = Number(image.width || image.naturalWidth) || 0;
    const height = Number(image.height || image.naturalHeight) || 0;
    if (!width || !height || !els.remoteCanvas) return;
    const canvas = els.remoteCanvas;
    if (r.frameWidth !== width || r.frameHeight !== height) {
      r.frameWidth = width;
      r.frameHeight = height;
      canvas.width = width;
      canvas.height = height;
      canvas.style.aspectRatio = width + ' / ' + height;
      remoteCtx = null;
    }
    if (!remoteCtx) {
      remoteCtx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    }
    if (!remoteCtx) return;
    try {
      remoteCtx.drawImage(image, 0, 0, width, height);
    } catch (error) {
      return;
    }
    r.drawn += 1;
    if (!r.firstFrameShown) {
      r.firstFrameShown = true;
      r.streamError = '';
      r.fpsReceived = 0;
      r.fpsDrawn = 0;
      r.lastReceived = r.received;
      r.lastDrawn = r.drawn;
      r.statsAt = performance.now();
      updateRemoteUi();
    }
  }

  function remoteQueueInput(payload) {
    const r = state.remote;
    if (!r.open) return;
    if (payload.action === 'move') {
      for (let index = r.inputQueue.length - 1; index >= 0; index -= 1) {
        if (r.inputQueue[index].action === 'move') r.inputQueue.splice(index, 1);
      }
    }
    r.inputQueue.push(payload);
    while (r.inputQueue.length > 80) {
      const moveIndex = r.inputQueue.findIndex((item) => item.action === 'move');
      if (moveIndex >= 0) r.inputQueue.splice(moveIndex, 1);
      else break;
    }
    if (r.inputQueue.length > 80) {
      r.inputQueue.splice(0, r.inputQueue.length - 80);
    }
    remoteDrainInputQueue();
  }

  async function remoteDrainInputQueue() {
    const r = state.remote;
    if (r.inputBusy) return;
    r.inputBusy = true;
    try {
      while (r.inputQueue.length && r.open) {
        const payload = r.inputQueue.shift();
        try {
          const data = await apiRequest(activeConfig(), '/input', 'POST', payload, 5000);
          if (data && data.ok === false && payload.action !== 'move') {
            if (Date.now() - r.inputErrorAt > 1500) {
              r.inputErrorAt = Date.now();
              showToast(data.error || 'Команда ввода не выполнена', 'error', 2600);
            }
          }
        } catch (error) {
          if (payload.action !== 'move' && Date.now() - r.inputErrorAt > 1800) {
            r.inputErrorAt = Date.now();
            showToast(error.message || 'Нет связи с ПК', 'error', 2600);
          }
        }
      }
    } finally {
      r.inputBusy = false;
      if (r.inputQueue.length && r.open) remoteDrainInputQueue();
    }
  }

  function remoteNormFromClient(clientX, clientY) {
    if (!els.remoteCanvas) return null;
    const rect = els.remoteCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const nx = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const ny = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    return {
      x: Math.round(nx * 10000) / 10000,
      y: Math.round(ny * 10000) / 10000,
      nx,
      ny,
    };
  }

  function remoteSetLastPointer(point, showMarker) {
    if (!point) return;
    const r = state.remote;
    r.lastNorm = { x: point.x, y: point.y, nx: point.nx, ny: point.ny };
    if (els.remoteCursor) {
      els.remoteCursor.style.left = (point.nx * 100).toFixed(3) + '%';
      els.remoteCursor.style.top = (point.ny * 100).toFixed(3) + '%';
      els.remoteCursor.hidden = !showMarker;
    }
  }

  function remoteSendClick(button, count) {
    const r = state.remote;
    if (!r.open || !r.streaming || !r.firstFrameShown) return;
    let point = r.lastNorm;
    if (!point) {
      point = { x: 0.5, y: 0.5, nx: 0.5, ny: 0.5 };
      remoteSetLastPointer(point, true);
    }
    remoteQueueInput({
      action: 'click',
      x: point.x,
      y: point.y,
      button: button || 'left',
      count: count || 1,
    });
    vibrate(8);
  }

  function remoteSendScroll(delta, hdelta) {
    const r = state.remote;
    if (!r.open || !r.streaming || !r.firstFrameShown) return;
    remoteQueueInput({
      action: 'scroll',
      delta: Math.max(-900, Math.min(900, Math.round(Number(delta) || 0))),
      hdelta: Math.max(-600, Math.min(600, Math.round(Number(hdelta) || 0))),
    });
    vibrate(5);
  }

  function remoteSendKey(key) {
    const r = state.remote;
    if (!r.open || !r.streaming || !r.firstFrameShown) return;
    remoteQueueInput({ action: 'key', key: String(key || '') });
    vibrate(6);
  }

  function remoteSendTextFromInput() {
    if (!els.remoteText) return;
    const r = state.remote;
    if (!r.open || !r.streaming || !r.firstFrameShown) return;
    const value = els.remoteText.value;
    if (!value) {
      els.remoteText.focus();
      return;
    }
    remoteQueueInput({ action: 'text', text: value });
    els.remoteText.value = '';
    vibrate(8);
    els.remoteText.focus();
  }

  function remoteSendCombo(combo) {
    const r = state.remote;
    if (!r.open || !r.streaming || !r.firstFrameShown) return;
    remoteQueueInput({ action: 'combo', combo });
    vibrate(10);
  }

  function remoteCentroid() {
    const points = Array.from(state.remote.pointers.values());
    if (!points.length) return { x: 0, y: 0 };
    let x = 0;
    let y = 0;
    points.forEach((point) => {
      x += point.x;
      y += point.y;
    });
    return { x: x / points.length, y: y / points.length };
  }

  function onRemotePointerDown(event) {
    const r = state.remote;
    if (!r.open || !r.streaming || !r.firstFrameShown) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    try {
      els.remoteCanvas.setPointerCapture(event.pointerId);
    } catch (error) {
      // Захват не критичен.
    }
    r.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (r.pointers.size === 1) {
      r.gesture = {
        mode: 'tap',
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
        startedAt: Date.now(),
        lastMoveSent: 0,
      };
    } else if (r.pointers.size === 2) {
      r.gesture = {
        mode: 'scroll',
        accumX: 0,
        accumY: 0,
        centroid: remoteCentroid(),
      };
    } else {
      r.gesture = { mode: 'suppress' };
    }
  }

  function onRemotePointerMove(event) {
    const r = state.remote;
    const stored = r.pointers.get(event.pointerId);
    if (!stored) return;
    event.preventDefault();
    stored.x = event.clientX;
    stored.y = event.clientY;
    const gesture = r.gesture;
    if (!gesture) return;
    if (gesture.mode === 'scroll' && r.pointers.size >= 2) {
      const centroid = remoteCentroid();
      const dx = centroid.x - gesture.centroid.x;
      const dy = centroid.y - gesture.centroid.y;
      gesture.centroid = centroid;
      gesture.accumX += dx;
      gesture.accumY += dy;
      const rawDelta = Math.round(gesture.accumY * REMOTE_SCROLL_FACTOR);
      const rawHdelta = Math.round(gesture.accumX * REMOTE_SCROLL_FACTOR);
      if (Math.abs(rawDelta) >= 30 || Math.abs(rawHdelta) >= 30) {
        const delta = Math.max(-720, Math.min(720, rawDelta));
        const hdelta = Math.max(-480, Math.min(480, rawHdelta));
        gesture.accumY -= delta / REMOTE_SCROLL_FACTOR;
        gesture.accumX -= hdelta / REMOTE_SCROLL_FACTOR;
        remoteQueueInput({ action: 'scroll', delta, hdelta });
      }
      return;
    }
    if (gesture.mode === 'tap' && gesture.id === event.pointerId) {
      const dx = event.clientX - gesture.startX;
      const dy = event.clientY - gesture.startY;
      if (!gesture.moved && Math.hypot(dx, dy) > 9) gesture.moved = true;
      if (gesture.moved) {
        const now = Date.now();
        if (now - gesture.lastMoveSent > 28) {
          gesture.lastMoveSent = now;
          const point = remoteNormFromClient(event.clientX, event.clientY);
          if (point) {
            remoteSetLastPointer(point, true);
            remoteQueueInput({ action: 'move', x: point.x, y: point.y });
          }
        }
      }
    }
  }

  function onRemotePointerEnd(event, cancelled) {
    const r = state.remote;
    if (!r.pointers.delete(event.pointerId)) return;
    try {
      els.remoteCanvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // Захват уже снят.
    }
    const gesture = r.gesture;
    if (!gesture) return;
    if (gesture.mode === 'scroll' || gesture.mode === 'suppress') {
      if (r.pointers.size === 0) {
        r.gesture = null;
      } else if (r.pointers.size === 1) {
        r.gesture = { mode: 'suppress' };
      }
      return;
    }
    if (gesture.mode === 'tap' && gesture.id === event.pointerId) {
      r.gesture = r.pointers.size > 0 ? { mode: 'suppress' } : null;
      if (!cancelled && !gesture.moved && r.pointers.size === 0) {
        const point =
          remoteNormFromClient(event.clientX, event.clientY) ||
          remoteNormFromClient(gesture.startX, gesture.startY);
        if (point) {
          remoteSetLastPointer(point, true);
          remoteQueueInput({
            action: 'click',
            x: point.x,
            y: point.y,
            button: 'left',
            count: 1,
          });
          vibrate(8);
        }
      } else if (!cancelled && gesture.moved && r.pointers.size === 0) {
        const point = remoteNormFromClient(event.clientX, event.clientY);
        if (point) {
          remoteSetLastPointer(point, true);
          remoteQueueInput({ action: 'move', x: point.x, y: point.y });
        }
      }
    }
  }

  function onRemoteWheel(event) {
    const r = state.remote;
    if (!r.open || !r.streaming || !r.firstFrameShown) return;
    event.preventDefault();
    const delta = Math.max(-900, Math.min(900, Math.round(-event.deltaY * 1.2)));
    const hdelta = Math.max(-600, Math.min(600, Math.round(-event.deltaX * 1.2)));
    if (delta || hdelta) remoteQueueInput({ action: 'scroll', delta, hdelta });
  }

  function openRemoteControl() {
    if (!sessionReady()) {
      showToast('Помощник сессии не запущен', 'error');
      return;
    }
    if (!remoteSupported()) {
      showToast('Обновите агент и помощника сессии на ПК до версии 1.1.9', 'error', 4500);
      return;
    }
    if (state.shotOpen) closeScreenshot();
    if (state.sheetOpen) showSheet(false);
    if (state.confirmOpen) hideConfirm();
    if (state.appsOpen) closeAppsSheet();
    if (state.hotkeysOpen) closeHotkeysSheet();
    if (state.files.open) closeFilesSheet();
    const r = state.remote;
    r.open = true;
    r.lastNorm = null;
    r.pointers.clear();
    r.gesture = null;
    r.inputQueue = [];
    r.streamError = '';
    r.frameWidth = 0;
    r.frameHeight = 0;
    r.received = 0;
    r.drawn = 0;
    r.fpsReceived = 0;
    r.fpsDrawn = 0;
    r.lastReceived = 0;
    r.lastDrawn = 0;
    r.statsAt = performance.now();
    remoteCtx = null;
    if (els.remoteCursor) els.remoteCursor.hidden = true;
    if (els.remoteLoader) {
      els.remoteLoader.hidden = false;
      els.remoteLoader.classList.remove('error');
    }
    if (els.remoteLoaderText) els.remoteLoaderText.textContent = 'Запускаю трансляцию экрана…';
    if (els.remoteLoaderSub) els.remoteLoaderSub.textContent = 'Обычно это занимает меньше секунды';
    if (els.remoteBadge) els.remoteBadge.hidden = true;
    if (els.remoteText) els.remoteText.value = '';
    if (els.remoteScroll) els.remoteScroll.scrollTop = 0;
    renderRemoteHotkeys();
    if (els.remoteModal) {
      els.remoteModal.hidden = false;
      requestAnimationFrame(() => els.remoteModal.classList.add('show'));
    }
    remoteStartStats();
    remoteStartStream();
    vibrate(15);
  }

  function closeRemoteControl() {
    const r = state.remote;
    if (!r.open) return;
    r.open = false;
    stopRemoteStream();
    if (r.statsTimer) {
      clearInterval(r.statsTimer);
      r.statsTimer = null;
    }
    r.inputQueue = [];
    r.pointers.clear();
    r.gesture = null;
    r.latestFrame = null;
    r.lastNorm = null;
    if (els.remoteText) {
      els.remoteText.value = '';
      els.remoteText.blur();
    }
    if (els.remoteCursor) els.remoteCursor.hidden = true;
    if (els.remoteBadge) els.remoteBadge.hidden = true;
    if (els.remoteModal) {
      els.remoteModal.classList.remove('show');
      setTimeout(() => {
        if (!state.remote.open && els.remoteModal) els.remoteModal.hidden = true;
      }, 190);
    }
    vibrate(8);
    updateRemoteUi();
  }

  async function refreshMonitorState(options = {}) {
    if (!sessionReady()) {
      state.monitor.known = false;
      renderMonitor();
      return null;
    }
    if (state.monitor.checking && !options.force) return null;
    state.monitor.checking = true;
    try {
      const data = await apiRequest(activeConfig(), '/monitor_state');
      state.monitor.known = true;
      state.monitor.on = Boolean(data.monitor_on);
      state.monitor.explicitOff = Boolean(data.explicit_off);
      state.monitor.idleSeconds = Number(data.idle_seconds) || 0;
      state.monitor.timeoutSeconds = Number(data.timeout_seconds) || 900;
      state.monitor.lastAt = Date.now();
      return data;
    } catch (error) {
      return null;
    } finally {
      state.monitor.checking = false;
      renderMonitor();
    }
  }

  function renderMonitor() {
    if (!els.monitorBtn) return;
    const off = state.monitor.known && !state.monitor.on;
    els.monitorSub.textContent = off ? 'Включить монитор' : 'Выключить монитор';
    els.monitorIconOn.hidden = off;
    els.monitorIconOff.hidden = !off;
    els.monitorBtn.classList.toggle('monitor-off', off);
    els.monitorBtn.disabled = !sessionReady() || state.monitor.busy;
    if (els.shotMonitorOff) {
      els.shotMonitorOff.textContent = off ? 'Включить монитор' : 'Выключить монитор';
    }
  }

  async function toggleMonitor() {
    if (state.monitor.busy) return;
    state.monitor.busy = true;
    renderMonitor();
    try {
      if (!state.monitor.known || Date.now() - state.monitor.lastAt > 12000) {
        await refreshMonitorState({ silent: true, force: true });
      }
      const turningOff = state.monitor.known ? state.monitor.on : true;
      const result = await command(
        turningOff ? '/monitor_off' : '/monitor_on',
        {},
        { timeout: 12000, silent: true }
      );
      if (result) {
        state.monitor.known = true;
        state.monitor.on = !turningOff;
        state.monitor.explicitOff = turningOff;
        state.monitor.lastAt = Date.now();
        showToast(turningOff ? 'Монитор выключен' : 'Монитор включён', '', 1800);
        vibrate(18);
        if (turningOff && state.shotOpen) setTimeout(closeScreenshot, 500);
        refreshMonitorState({ silent: true, force: true });
      }
    } finally {
      state.monitor.busy = false;
      renderMonitor();
    }
  }

  // ------------------------------------------------------------------
  // Программы
  // ------------------------------------------------------------------

  function openAppsSheet() {
    if (state.sheetOpen) showSheet(false);
    if (state.hotkeysOpen) closeHotkeysSheet();
    state.appsOpen = true;
    els.appsBackdrop.hidden = false;
    els.appsSheet.hidden = false;
    requestAnimationFrame(() => {
      els.appsBackdrop.classList.add('show');
      els.appsSheet.classList.add('show');
    });
    renderApps();
    if (!state.apps.length || Date.now() - state.appsLoadedAt > 60000) {
      loadApps(false);
    }
    setTimeout(() => {
      if (state.appsOpen) els.appsSearch.focus();
    }, 380);
  }

  function closeAppsSheet() {
    state.appsOpen = false;
    els.appsBackdrop.classList.remove('show');
    els.appsSheet.classList.remove('show');
    setTimeout(() => {
      if (!state.appsOpen) {
        els.appsBackdrop.hidden = true;
        els.appsSheet.hidden = true;
      }
    }, 340);
  }

  async function loadApps(force) {
    if (!state.online) {
      state.apps = [];
      state.appsError = 'ПК не в сети';
      renderApps();
      return;
    }
    const requestId = ++state.appsRequest;
    state.appsBusy = true;
    state.appsError = '';
    renderApps();
    const query = els.appsSearch.value.trim();
    const suffix =
      '?q=' +
      encodeURIComponent(query) +
      (force ? '&refresh=1' : '');
    try {
      const data = await apiRequest(activeConfig(), '/apps' + suffix, 'GET', null, 25000);
      if (requestId !== state.appsRequest) return;
      state.apps = Array.isArray(data.apps) ? data.apps : [];
      state.appsLoadedAt = Date.now();
    } catch (error) {
      if (requestId !== state.appsRequest) return;
      state.apps = [];
      state.appsError = error.message || 'Не удалось получить список программ';
    } finally {
      if (requestId === state.appsRequest) {
        state.appsBusy = false;
        renderApps();
      }
    }
  }

  function renderApps() {
    if (!els.appsList) return;
    if (state.appsBusy) {
      els.appsList.innerHTML = '<div class="apps-placeholder">Ищу программы на ПК…</div>';
      return;
    }
    if (state.appsError) {
      els.appsList.innerHTML =
        '<div class="apps-placeholder error">' + escapeHtml(state.appsError) + '</div>';
      return;
    }
    if (!state.apps.length) {
      els.appsList.innerHTML =
        '<div class="apps-placeholder">Ничего не найдено. Попробуйте другое название или обновите список.</div>';
      return;
    }
    els.appsList.innerHTML = state.apps
      .map((app) => {
        const name = String(app.name || '');
        const letter = name.trim().charAt(0).toUpperCase() || '•';
        const kind = app.kind === 'uwp' ? 'Приложение' : 'Программа';
        return (
          '<button class="app-item" type="button" data-app-id="' +
          escapeHtml(app.id || '') +
          '">' +
          '<span class="app-icon">' +
          escapeHtml(letter) +
          '</span>' +
          '<span class="app-text"><span class="app-name">' +
          escapeHtml(name) +
          '</span><span class="app-kind">' +
          kind +
          '</span></span>' +
          '<span class="app-open">›</span>' +
          '</button>'
        );
      })
      .join('');
  }

  async function launchApp(id) {
    const app = state.apps.find((item) => item.id === id);
    const result = await command('/launch', { id }, { timeout: 20000 });
    if (result) {
      if (app) showToast('Запускаю: ' + app.name);
      setTimeout(closeAppsSheet, 550);
    }
  }

  // ------------------------------------------------------------------
  // Горячие клавиши: интерфейс
  // ------------------------------------------------------------------

  function openHotkeysSheet() {
    if (state.sheetOpen) showSheet(false);
    if (state.appsOpen) closeAppsSheet();
    state.hotkeysOpen = true;
    els.hotkeysBackdrop.hidden = false;
    els.hotkeysSheet.hidden = false;
    requestAnimationFrame(() => {
      els.hotkeysBackdrop.classList.add('show');
      els.hotkeysSheet.classList.add('show');
    });
    resetHotkeyForm();
    renderHotkeys();
  }

  function closeHotkeysSheet() {
    state.hotkeysOpen = false;
    els.hotkeysBackdrop.classList.remove('show');
    els.hotkeysSheet.classList.remove('show');
    setTimeout(() => {
      if (!state.hotkeysOpen) {
        els.hotkeysBackdrop.hidden = true;
        els.hotkeysSheet.hidden = true;
      }
    }, 340);
  }

  function renderHotkeys() {
    if (!els.hotkeysList) return;
    if (!state.hotkeys.length) {
      els.hotkeysList.innerHTML =
        '<div class="apps-placeholder">Нет сохранённых сочетаний. Добавьте первое.</div>';
      return;
    }
    els.hotkeysList.innerHTML = state.hotkeys
      .map(
        (item) =>
          '<div class="hotkey-item" data-hotkey-id="' +
          escapeHtml(item.id) +
          '">' +
          '<button class="hotkey-run" type="button" data-hotkey-act="run">' +
          '<span class="hotkey-name">' +
          escapeHtml(item.name) +
          '</span>' +
          '<span class="hotkey-combo">' +
          escapeHtml(formatCombo(item.combo)) +
          '</span>' +
          '</button>' +
          '<button class="hotkey-mini" type="button" data-hotkey-act="edit" aria-label="Изменить">✎</button>' +
          '<button class="hotkey-mini danger" type="button" data-hotkey-act="del" aria-label="Удалить">✕</button>' +
          '</div>'
      )
      .join('');
  }

  function resetHotkeyForm() {
    state.editingHotkey = '';
    els.hotkeyName.value = '';
    els.hotkeyCombo.value = '';
    els.addHotkey.textContent = 'Добавить';
    els.cancelHotkeyEdit.hidden = true;
  }

  function editHotkey(id) {
    const item = state.hotkeys.find((hotkey) => hotkey.id === id);
    if (!item) return;
    state.editingHotkey = id;
    els.hotkeyName.value = item.name;
    els.hotkeyCombo.value = item.combo;
    els.addHotkey.textContent = 'Сохранить';
    els.cancelHotkeyEdit.hidden = false;
    els.hotkeyName.focus();
  }

  function saveHotkeyForm() {
    const name = els.hotkeyName.value.trim();
    const combo = normalizeCombo(els.hotkeyCombo.value);
    if (!name) {
      showToast('Введите название', 'error');
      els.hotkeyName.focus();
      return;
    }
    const comboError = validateCombo(combo);
    if (comboError) {
      showToast(comboError, 'error');
      els.hotkeyCombo.focus();
      return;
    }
    if (state.editingHotkey) {
      const item = state.hotkeys.find((hotkey) => hotkey.id === state.editingHotkey);
      if (item) {
        item.name = name;
        item.combo = combo;
      }
    } else {
      if (state.hotkeys.length >= 12) {
        showToast('Можно сохранить не больше 12 сочетаний', 'error');
        return;
      }
      state.hotkeys.push({ id: uid(), name, combo });
    }
    saveHotkeys();
    renderHotkeys();
    resetHotkeyForm();
    showToast('Сочетание сохранено');
  }

  async function runHotkey(id) {
    const item = state.hotkeys.find((hotkey) => hotkey.id === id);
    if (!item) return;
    await sendHotkey(item.combo);
  }

  // ------------------------------------------------------------------
  // Файлы
  // ------------------------------------------------------------------

  const filePending = new Map();
  let fileSequence = 0;

  function parseNativePayload(payload) {
    if (payload && typeof payload === 'object') return payload;
    const text = String(payload == null ? '' : payload);
    if (!text) return {};
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (error) {
      // Ошибка приходит обычным текстом.
    }
    return { error: text };
  }

  function nativeError(payload) {
    const data = parseNativePayload(payload);
    return new Error(data.error || data.message || String(payload || 'Неизвестная ошибка'));
  }

  function pickPhoneFile() {
    return new Promise((resolve, reject) => {
      const id = 'pick' + ++fileSequence;
      filePending.set(id, { kind: 'pick', resolve, reject });
      try {
        Bridge.pickFile(id);
      } catch (error) {
        filePending.delete(id);
        reject(new Error('Не удалось открыть выбор файла'));
      }
    });
  }

  function downloadFileFromPc(url, name, id, onProgress) {
    return new Promise((resolve, reject) => {
      filePending.set(id, { kind: 'download', resolve, reject, onProgress });
      try {
        Bridge.downloadPcFile(url, activeConfig().token, name, id);
      } catch (error) {
        filePending.delete(id);
        reject(new Error('Не удалось начать скачивание'));
      }
    });
  }

  function uploadFileToPc(uri, url, id, onProgress) {
    return new Promise((resolve, reject) => {
      filePending.set(id, { kind: 'upload', resolve, reject, onProgress });
      try {
        Bridge.uploadFileToPc(uri, url, activeConfig().token, id);
      } catch (error) {
        filePending.delete(id);
        reject(new Error('Не удалось начать отправку'));
      }
    });
  }

  window.__nativeFilePick = (id, ok, payload) => {
    const request = filePending.get(id);
    if (!request) return;
    filePending.delete(id);
    if (!ok) {
      request.reject(nativeError(payload));
      return;
    }
    request.resolve(parseNativePayload(payload));
  };

  function finishFileTransfer(id, ok, payload) {
    const request = filePending.get(id);
    if (!request) return;
    filePending.delete(id);
    if (!ok) {
      request.reject(nativeError(payload));
      return;
    }
    request.resolve(parseNativePayload(payload));
  }

  window.__nativeFileDownload = (id, ok, payload) => finishFileTransfer(id, ok, payload);
  window.__nativeFileUpload = (id, ok, payload) => finishFileTransfer(id, ok, payload);

  window.__nativeFileProgress = (id, sent, total) => {
    const request = filePending.get(id);
    if (!request || typeof request.onProgress !== 'function') return;
    request.onProgress(Number(sent) || 0, Number(total) || 0);
  };

  function samePath(left, right) {
    const normalize = (value) =>
      String(value || '')
        .replace(/[\\/]+/g, '\\')
        .replace(/\\+$/, '')
        .toLowerCase();
    return normalize(left) === normalize(right);
  }

  function fileBaseName(path) {
    const parts = String(path || '').split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }

  function filesRootLabel() {
    const root = state.files.roots.find((item) => samePath(item.path, state.files.path));
    return root ? root.label : fileBaseName(state.files.path) || 'Файлы';
  }

  function formatFileDate(seconds) {
    const value = Number(seconds) || 0;
    if (!value) return '';
    try {
      return new Date(value * 1000).toLocaleDateString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        year: '2-digit',
      });
    } catch (error) {
      return '';
    }
  }

  function filesSupported() {
    if (!sessionReady() || !state.info) return false;
    const session = state.info.session;
    return (
      versionAtLeast(state.info.agent_version, '1.1.6') &&
      Boolean(session && session.ok && versionAtLeast(session.version, '1.1.6'))
    );
  }

  function openFilesSheet() {
    if (!filesSupported()) {
      showToast('Обновите агент и помощник на ПК до 1.1.6', 'error', 4500);
      return;
    }
    if (state.sheetOpen) showSheet(false);
    if (state.appsOpen) closeAppsSheet();
    if (state.hotkeysOpen) closeHotkeysSheet();
    state.files.open = true;
    els.filesBackdrop.hidden = false;
    els.filesSheet.hidden = false;
    requestAnimationFrame(() => {
      els.filesBackdrop.classList.add('show');
      els.filesSheet.classList.add('show');
    });
    renderFiles();
    loadFiles(state.files.path || '');
  }

  function closeFilesSheet() {
    state.files.open = false;
    els.filesBackdrop.classList.remove('show');
    els.filesSheet.classList.remove('show');
    setTimeout(() => {
      if (!state.files.open) {
        els.filesBackdrop.hidden = true;
        els.filesSheet.hidden = true;
      }
    }, 340);
  }

  async function loadFiles(targetPath, options = {}) {
    if (!sessionReady()) {
      state.files.entries = [];
      state.files.roots = [];
      state.files.error = 'ПК не в сети';
      state.files.loading = false;
      renderFiles();
      return;
    }
    const requestId = ++state.files.requestId;
    state.files.loading = true;
    state.files.error = '';
    if (!options.keepPath) state.files.path = targetPath || state.files.path || '';
    renderFiles();
    try {
      const suffix = '?path=' + encodeURIComponent(targetPath || '');
      const data = await apiRequest(activeConfig(), '/files' + suffix, 'GET', null, 20000);
      if (requestId !== state.files.requestId) return;
      state.files.path = data.path || targetPath || '';
      state.files.parent = data.parent || '';
      if (Array.isArray(data.roots)) state.files.roots = data.roots;
      state.files.entries = Array.isArray(data.entries) ? data.entries : [];
      state.files.truncated = Boolean(data.truncated);
    } catch (error) {
      if (requestId !== state.files.requestId) return;
      state.files.entries = [];
      state.files.parent = '';
      state.files.error = error.message || 'Не удалось открыть папку';
    } finally {
      if (requestId === state.files.requestId) {
        state.files.loading = false;
        renderFiles();
      }
    }
  }

  function visibleFileEntries() {
    if (state.files.showHidden) return state.files.entries;
    return state.files.entries.filter((entry) => !entry.hidden);
  }

  function renderFiles() {
    if (!els.filesList) return;
    const files = state.files;
    els.filesSubtitle.textContent = filesRootLabel();

    els.filesRoots.innerHTML = files.roots
      .map(
        (root) =>
          '<button class="files-root' +
          (samePath(root.path, files.path) ? ' active' : '') +
          '" type="button" data-files-root="' +
          escapeHtml(root.path) +
          '">' +
          escapeHtml(root.label) +
          '</button>'
      )
      .join('');

    els.filesPath.textContent =
      files.path + (files.truncated ? ' · показаны первые 1200 объектов' : '');
    els.filesUp.disabled = !files.parent || files.loading;
    els.filesRefresh.disabled = files.loading;
    els.filesUpload.disabled = files.loading || Boolean(files.transfer);
    els.filesShowHidden.checked = files.showHidden;

    if (files.loading && !files.entries.length) {
      els.filesList.innerHTML = '<div class="apps-placeholder">Читаю папку…</div>';
    } else if (files.error) {
      els.filesList.innerHTML =
        '<div class="apps-placeholder error">' + escapeHtml(files.error) + '</div>';
    } else {
      const entries = visibleFileEntries();
      if (!entries.length) {
        els.filesList.innerHTML =
          '<div class="apps-placeholder">' +
          (files.entries.length ? 'Все файлы скрыты' : 'Папка пуста') +
          '</div>';
      } else {
        els.filesList.innerHTML = entries
          .map((entry) => {
            const isDir = Boolean(entry.is_dir);
            const icon = isDir
              ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5A2.5 2.5 0 0 1 6 5h4l2 2h6a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 18 19H6a2.5 2.5 0 0 1-2.5-2.5z"></path></svg>'
              : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"></path><path d="M14 3v5h5"></path></svg>';
            const meta = isDir
              ? 'Папка'
              : [formatBytes(entry.size), formatFileDate(entry.mtime)].filter(Boolean).join(' · ');
            return (
              '<button class="app-item file-item" type="button" data-file-path="' +
              escapeHtml(entry.path) +
              '" data-file-dir="' +
              (isDir ? '1' : '0') +
              '">' +
              '<span class="app-icon ' +
              (isDir ? 'folder' : 'file') +
              '">' +
              icon +
              '</span>' +
              '<span class="app-text"><span class="app-name">' +
              escapeHtml(entry.name) +
              '</span><span class="app-kind">' +
              escapeHtml(meta) +
              '</span></span>' +
              '<span class="app-open">' +
              (isDir ? '›' : '↓') +
              '</span>' +
              '</button>'
            );
          })
          .join('');
      }
    }

    const selected = files.selected;
    els.filesUploadBox.hidden = !selected || Boolean(files.transfer);
    if (selected) {
      els.filesUploadName.textContent = selected.name;
      els.filesUploadMeta.textContent =
        (selected.size > 0 ? formatBytes(selected.size) + ' · ' : '') +
        'будет сохранён в ' + (filesRootLabel() || 'текущую папку');
    }
    els.filesUploadSend.disabled = Boolean(files.transfer);
    els.filesUploadCancel.disabled = Boolean(files.transfer);

    const result = files.result;
    els.filesResult.hidden = !result;
    if (result) {
      els.filesResult.classList.toggle('error', result.kind === 'error');
      els.filesResultText.textContent = result.text;
      els.filesResultOpen.hidden = !result.uri;
    }

    renderFilesProgress();
  }

  function renderFilesProgress() {
    if (!els.filesProgress) return;
    const transfer = state.files.transfer;
    if (!transfer) {
      els.filesProgress.hidden = true;
      return;
    }
    els.filesProgress.hidden = false;
    const action = transfer.kind === 'upload' ? 'Отправляю' : 'Скачиваю';
    const parts = [action + ': ' + transfer.name];
    if (transfer.total > 0) {
      const percent = Math.max(0, Math.min(100, Math.round((transfer.sent / transfer.total) * 100)));
      parts.push(percent + '%');
      parts.push(formatBytes(transfer.sent) + ' из ' + formatBytes(transfer.total));
    } else if (transfer.sent > 0) {
      parts.push(formatBytes(transfer.sent));
    }
    els.filesProgressText.textContent = parts.join(' · ');
    const track = els.filesProgressBar.parentElement;
    if (transfer.total > 0) {
      track.classList.remove('indeterminate');
      els.filesProgressBar.style.width =
        Math.max(0, Math.min(100, (transfer.sent / transfer.total) * 100)) + '%';
    } else {
      track.classList.add('indeterminate');
      els.filesProgressBar.style.width = '';
    }
  }

  async function choosePhoneFile() {
    if (state.files.transfer) {
      showToast('Дождитесь окончания текущей передачи', 'error');
      return;
    }
    if (!hasNativeBridge) {
      showToast('Выбор файла работает только в приложении', 'error');
      return;
    }
    try {
      const picked = await pickPhoneFile();
      state.files.selected = {
        uri: String(picked.uri || ''),
        name: String(picked.name || 'файл'),
        size: Math.max(0, Number(picked.size) || 0),
      };
      state.files.result = null;
      renderFiles();
      vibrate(16);
    } catch (error) {
      if (/не выбран/i.test(error.message || '')) return;
      showToast(error.message || 'Не удалось выбрать файл', 'error', 4500);
    }
  }

  async function sendSelectedFile() {
    const selected = state.files.selected;
    if (!selected || !selected.uri) return;
    if (state.files.transfer) {
      showToast('Дождитесь окончания текущей передачи', 'error');
      return;
    }
    if (!state.files.path) {
      showToast('Сначала откройте папку на ПК', 'error');
      return;
    }
    const config = activeConfig();
    const id = 'upload' + ++fileSequence;
    const url =
      'http://' +
      config.ip +
      ':' +
      (config.port || 8765) +
      '/file?path=' +
      encodeURIComponent(state.files.path) +
      '&name=' +
      encodeURIComponent(selected.name);
    state.files.transfer = {
      id,
      kind: 'upload',
      name: selected.name,
      sent: 0,
      total: selected.size,
    };
    state.files.result = null;
    renderFiles();
    try {
      const result = await uploadFileToPc(selected.uri, url, id, updateFileProgress);
      state.files.transfer = null;
      state.files.selected = null;
      state.files.result = {
        kind: 'ok',
        text:
          'Отправлено: ' +
          (result.name || selected.name) +
          (result.folder
            ? ' → ' +
              (samePath(result.folder, state.files.path)
                ? filesRootLabel()
                : fileBaseName(result.folder))
            : ''),
        uri: '',
      };
      vibrate(26);
      showToast('Файл отправлен на ПК');
      loadFiles(state.files.path, { keepPath: true });
    } catch (error) {
      state.files.transfer = null;
      const cancelled = /отменено/i.test(error.message || '');
      state.files.result = {
        kind: 'error',
        text: cancelled ? 'Отправка отменена' : error.message || 'Не удалось отправить файл',
        uri: '',
      };
      if (!cancelled) showToast(error.message || 'Не удалось отправить файл', 'error', 4500);
    } finally {
      renderFiles();
    }
  }

  async function downloadFile(entry) {
    if (state.files.transfer) {
      showToast('Дождитесь окончания текущей передачи', 'error');
      return;
    }
    if (!entry || !entry.path) return;
    const config = activeConfig();
    const id = 'download' + ++fileSequence;
    const name = entry.name || fileBaseName(entry.path) || 'файл';
    const url =
      'http://' + config.ip + ':' + (config.port || 8765) + '/file?path=' + encodeURIComponent(entry.path);
    state.files.transfer = {
      id,
      kind: 'download',
      name,
      sent: 0,
      total: Math.max(0, Number(entry.size) || 0),
    };
    state.files.result = null;
    renderFiles();
    try {
      const result = await downloadFileFromPc(url, name, id, updateFileProgress);
      state.files.transfer = null;
      state.files.result = {
        kind: 'ok',
        text:
          'Сохранено: ' +
          (result.name || name) +
          (result.location ? ' · ' + result.location : ''),
        uri: result.uri || '',
        mime: result.mime || 'application/octet-stream',
      };
      vibrate(26);
      showToast(result.location ? ('Файл скачан: ' + result.location) : 'Файл скачан на телефон');
    } catch (error) {
      state.files.transfer = null;
      const cancelled = /отменено/i.test(error.message || '');
      state.files.result = {
        kind: 'error',
        text: cancelled ? 'Скачивание отменено' : error.message || 'Не удалось скачать файл',
        uri: '',
      };
      if (!cancelled) showToast(error.message || 'Не удалось скачать файл', 'error', 4500);
    } finally {
      renderFiles();
    }
  }

  function updateFileProgress(sent, total) {
    const transfer = state.files.transfer;
    if (!transfer) return;
    transfer.sent = Math.max(0, Number(sent) || 0);
    const reported = Number(total);
    if (Number.isFinite(reported) && reported > 0) {
      transfer.total = reported;
    } else if (!(transfer.total > 0)) {
      transfer.total = 0;
    }
    renderFilesProgress();
  }

  function cancelFileTransfer() {
    const transfer = state.files.transfer;
    if (!transfer) return;
    els.filesProgressText.textContent = 'Отменяю…';
    try {
      Bridge.cancelFileTransfer(transfer.id);
    } catch (error) {
      // Отмена не критична.
    }
  }

  function openDownloadedFile() {
    const result = state.files.result;
    if (!result || !result.uri) return;
    try {
      Bridge.openDownloadedFile(result.uri, result.mime || '');
    } catch (error) {
      showToast('Не удалось открыть файл', 'error');
    }
  }

  // ------------------------------------------------------------------
  // Cloudflare WARP / Cloudflare One
  // ------------------------------------------------------------------

  function warpSupported() {
    if (!state.info) return false;
    if (!versionAtLeast(state.info.agent_version, '1.1.8')) return false;
    const session = state.info.session;
    return Boolean(session && session.ok && versionAtLeast(session.version, '1.1.8'));
  }

  function cloudflareModeLabel(mode, fallback) {
    const list = Array.isArray(state.warp.modes) ? state.warp.modes : [];
    const found = list.find((item) => item && item.id === mode);
    if (found && found.label) return found.label;
    return fallback || mode || '';
  }

  function syncWarpModeSelect() {
    if (!els.warpModeSelect) return;
    const modes = Array.isArray(state.warp.modes) ? state.warp.modes : [];
    const current = String(state.warp.mode || '');
    const signature = modes.map((m) => `${m.id}:${m.label}`).join('|');
    if (els.warpModeSelect.dataset.signature !== signature) {
      els.warpModeSelect.innerHTML = '';
      if (!modes.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'Режим недоступен';
        els.warpModeSelect.appendChild(opt);
      } else {
        for (const mode of modes) {
          const opt = document.createElement('option');
          opt.value = String(mode.id || '');
          opt.textContent = String(mode.label || mode.id || '');
          els.warpModeSelect.appendChild(opt);
        }
      }
      els.warpModeSelect.dataset.signature = signature;
    }
    if (current && modes.some((m) => m.id === current)) {
      els.warpModeSelect.value = current;
    } else if (!current && els.warpModeSelect.options.length) {
      els.warpModeSelect.selectedIndex = 0;
    }
  }

  function applyWarpData(data) {
    state.warp.known = true;
    state.warp.installed = Boolean(data.installed || data.available);
    state.warp.connected = Boolean(data.connected);
    state.warp.status = String(data.status || '');
    state.warp.reason = String(data.reason || '');
    state.warp.mode = String(data.mode || '');
    state.warp.modeLabel = String(data.mode_label || cloudflareModeLabel(data.mode, data.mode_raw || ''));
    if (Array.isArray(data.modes) && data.modes.length) {
      state.warp.modes = data.modes.map((m) => ({
        id: String(m.id || ''),
        label: String(m.label || m.id || ''),
      })).filter((m) => m.id);
    }
    state.warp.error = data.error ? String(data.error) : '';
  }

  async function refreshWarp(options = {}) {
    if (!state.online) {
      state.warp.known = false;
      state.warp.installed = false;
      state.warp.connected = false;
      state.warp.status = '';
      state.warp.reason = '';
      state.warp.error = '';
      renderWarp();
      return;
    }
    if (!warpSupported()) {
      state.warp.known = false;
      state.warp.installed = false;
      state.warp.connected = false;
      state.warp.status = '';
      state.warp.reason = '';
      state.warp.error = '';
      renderWarp();
      return;
    }
    if (state.warp.loading || state.warp.busy) return;
    state.warp.loading = true;
    renderWarp();
    try {
      const data = await apiRequest(activeConfig(), '/cloudflare', 'GET', null, 12000);
      applyWarpData(data);
    } catch (error) {
      state.warp.known = false;
      state.warp.installed = false;
      state.warp.connected = false;
      state.warp.status = '';
      state.warp.reason = '';
      state.warp.error = error.message || 'Не удалось проверить Cloudflare WARP';
      if (options.manual) showToast(state.warp.error, 'error', 4000);
    } finally {
      state.warp.loading = false;
      renderWarp();
    }
  }

  async function toggleWarp() {
    if (state.warp.busy || state.warp.loading || !state.online || !warpSupported()) return;
    const action = state.warp.connected ? 'disconnect' : 'connect';
    const previous = state.warp.connected;
    state.warp.busy = true;
    state.warp.pending = action;
    state.warp.connected = action === 'connect';
    state.warp.error = '';
    renderWarp();
    try {
      const data = await apiRequest(activeConfig(), '/cloudflare', 'POST', { action }, 45000);
      applyWarpData(data);
      vibrate(30);
      showToast(
        data.message ||
          (action === 'connect' ? 'Cloudflare WARP подключён' : 'Cloudflare WARP отключён')
      );
    } catch (error) {
      state.warp.connected = previous;
      state.warp.error = error.message || 'Команда Cloudflare WARP не выполнена';
      showToast(state.warp.error, 'error', 4500);
    } finally {
      state.warp.busy = false;
      state.warp.pending = '';
      renderWarp();
    }
  }

  async function setWarpMode(mode) {
    const nextMode = String(mode || '').trim();
    if (!nextMode || state.warp.busy || state.warp.loading || !state.online || !warpSupported()) return;
    if (nextMode === state.warp.mode) return;
    const previous = state.warp.mode;
    state.warp.busy = true;
    state.warp.pending = 'mode';
    state.warp.error = '';
    renderWarp();
    try {
      const data = await apiRequest(
        activeConfig(),
        '/cloudflare',
        'POST',
        { action: 'set_mode', mode: nextMode },
        30000
      );
      applyWarpData(data);
      vibrate(20);
      showToast(data.message || ('Режим: ' + (data.mode_label || nextMode)));
    } catch (error) {
      state.warp.mode = previous;
      state.warp.error = error.message || 'Не удалось изменить режим';
      showToast(state.warp.error, 'error', 4500);
    } finally {
      state.warp.busy = false;
      state.warp.pending = '';
      renderWarp();
    }
  }

  function renderWarp() {
    if (!els.warpToggle) return;
    const supported = warpSupported();
    const warp = state.warp;
    const busy = warp.busy || warp.loading;
    let text = 'Проверяю…';
    let className = 'warp-state';
    if (!state.online) {
      text = 'ПК не отвечает';
      className += ' off';
    } else if (!supported) {
      text = 'Обновите агент на ПК до 1.1.8';
      className += ' warn';
    } else if (warp.error) {
      text = warp.error;
      className += ' error';
    } else if (warp.busy) {
      if (warp.pending === 'connect') text = 'Подключаю…';
      else if (warp.pending === 'disconnect') text = 'Отключаю…';
      else if (warp.pending === 'mode') text = 'Меняю режим…';
      else text = 'Выполняю…';
      className += ' checking';
    } else if (warp.loading && !warp.known) {
      text = 'Проверяю…';
      className += ' checking';
    } else if (!warp.known) {
      text = 'Нет данных';
    } else if (!warp.installed) {
      text = 'Cloudflare WARP не найден на ПК';
      className += ' off';
    } else if (warp.connected) {
      text = 'Подключён';
      if (warp.modeLabel) text += ' · ' + warp.modeLabel;
      className += ' on';
    } else {
      text = warp.status || 'Отключён';
      if (warp.modeLabel) text += ' · ' + warp.modeLabel;
      className += ' off';
    }
    els.warpState.textContent = text;
    els.warpState.className = className;
    els.warpToggle.checked = Boolean(warp.connected);
    els.warpToggle.disabled =
      !supported ||
      busy ||
      !state.online ||
      !warp.known ||
      !warp.installed;
    if (els.warpModeSelect) {
      syncWarpModeSelect();
      els.warpModeSelect.disabled =
        !supported ||
        busy ||
        !state.online ||
        !warp.known ||
        !warp.installed ||
        !Array.isArray(warp.modes) ||
        warp.modes.length === 0;
    }
    if (els.warpPanel) {
      els.warpPanel.classList.toggle('running', supported && Boolean(warp.connected));
    }
  }

  // ------------------------------------------------------------------
  // Bluetooth Audio Receiver
  // ------------------------------------------------------------------

  async function refreshBt(manual, action = 'check') {
    if (!state.online) {
      state.bt.checked = false;
      state.bt.error = '';
      renderBt();
      return;
    }
    if (state.bt.loading) return;
    state.bt.loading = true;
    renderBt();
    try {
      const data = await apiRequest(
        activeConfig(),
        '/bt',
        'POST',
        { action },
        40000
      );
      state.bt.checked = true;
      state.bt.running = Boolean(data.running);
      state.bt.state = String(data.state || '');
      state.bt.openEnabled = Boolean(data.openEnabled);
      state.bt.closeEnabled = Boolean(data.closeEnabled);
      state.bt.error = '';
      state.bt.lastAt = Date.now();
      if (manual) {
        showToast('Проверено', '', 1600);
        vibrate(15);
      }
    } catch (error) {
      state.bt.checked = false;
      state.bt.running = false;
      state.bt.state = '';
      state.bt.openEnabled = false;
      state.bt.closeEnabled = false;
      state.bt.error = error.message || 'Не удалось получить состояние';
      if (manual) showToast(state.bt.error, 'error', 4500);
    } finally {
      state.bt.loading = false;
      renderBt();
    }
  }

  async function btAction(action) {
    if (!state.online) {
      showToast('ПК не в сети', 'error');
      return;
    }
    if (state.bt.loading) return;
    state.bt.loading = true;
    renderBt();
    try {
      const data = await apiRequest(
        activeConfig(),
        '/bt',
        'POST',
        { action },
        45000
      );
      vibrate(25);
      showToast(data.message || (action === 'open' ? 'Соединение открыто' : 'Соединение закрыто'), '', 3200);
      state.bt.loading = false;
      await refreshBt(false, 'status');
    } catch (error) {
      state.bt.loading = false;
      renderBt();
      showToast(error.message || 'Bluetooth-команда не выполнена', 'error', 5000);
    }
  }

  function formatBtState(raw) {
    const text = String(raw || '').trim();
    const match = text.match(/^\[([^\]]+)\]\s*(.+)$/);
    if (match) {
      const device = match[1].trim();
      const status = match[2].trim();
      if (/^connected$/i.test(status)) return 'Подключено: ' + device;
      if (/^disconnected$/i.test(status)) return 'Не подключено: ' + device;
      return device + ': ' + status;
    }
    if (/^connected$/i.test(text)) return 'Подключено';
    if (/^disconnected$/i.test(text)) return 'Не подключено';
    return text;
  }

  function renderBt() {
    if (!els.btState) return;
    const bt = state.bt;
    let text;
    let className = 'bt-state';

    if (!state.online) {
      text = 'ПК не в сети';
      className += ' off';
    } else if (!sessionReady()) {
      text = 'Помощник сессии не запущен';
      className += ' off';
    } else if (bt.loading) {
      text = 'Проверяю…';
      className += ' checking';
    } else if (bt.error) {
      text = bt.error;
      className += ' error';
    } else if (!bt.checked) {
      text = 'Нажмите «Проверить»';
      className += ' off';
    } else if (!bt.running) {
      text = 'Приложение не запущено';
      className += ' off';
    } else if (!bt.state) {
      text = 'Приложение запущено';
      className += ' off';
    } else {
      const raw = bt.state;
      text = formatBtState(raw);
      const connected = /connected|подключ/i.test(raw) && !/disconnected|отключ/i.test(raw);
      className += connected ? ' connected' : '';
    }

    els.btState.textContent = text;
    els.btState.className = className;
    els.btRefresh.classList.toggle('spinning', bt.loading);
    els.btRefresh.disabled = bt.loading || !state.online;

    if (els.btCheckedAt) {
      if (bt.lastAt) {
        const time = new Date(bt.lastAt).toLocaleTimeString('ru-RU', {
          hour: '2-digit',
          minute: '2-digit',
        });
        els.btCheckedAt.textContent =
          (bt.error ? 'Последняя успешная проверка в ' : 'Проверено в ') + time;
        els.btCheckedAt.hidden = false;
      } else {
        els.btCheckedAt.hidden = true;
      }
    }

    const busy = bt.loading || !state.online || !sessionReady() || Boolean(bt.error);
    const openAllowed = busy ? false : !bt.running || bt.openEnabled;
    const closeAllowed = busy
      ? false
      : bt.running &&
        (bt.closeEnabled ||
          (/connected|подключ/i.test(bt.state) && !/disconnected|отключ/i.test(bt.state)));
    els.btOpen.disabled = !openAllowed;
    els.btClose.disabled = !closeAllowed;
  }

  // ------------------------------------------------------------------
  // OTA-обновления
  // ------------------------------------------------------------------

  function loadUpdateCheckTime() {
    try {
      const raw = localStorage.getItem(UPDATE_KEY);
      if (!raw) return 0;
      const parsed = JSON.parse(raw);
      return Number(parsed.checkedAt) || 0;
    } catch (error) {
      return 0;
    }
  }

  function saveUpdateCheckTime() {
    try {
      localStorage.setItem(UPDATE_KEY, JSON.stringify({ checkedAt: Date.now() }));
    } catch (error) {
      // Не критично.
    }
  }

  function renderUpdate() {
    if (!els.updateStatus) return;
    const update = state.update;
    els.currentVersion.textContent = state.currentVersion;
    let text;
    if (!hasNativeBridge) {
      text = 'Обновления доступны только в приложении';
    } else if (update.downloading) {
      text = 'Скачиваю APK и открываю установщик…';
    } else if (update.checking) {
      text = 'Проверяю GitHub…';
    } else if (update.error) {
      text = update.error;
    } else if (update.available && update.info) {
      text = 'Доступна версия ' + (update.info.versionName || 'новее');
      if (update.info.notes) text += ' · ' + update.info.notes;
    } else if (update.checked) {
      text = 'У вас последняя версия';
    } else {
      text = 'Проверка выполняется автоматически при запуске';
    }
    els.updateStatus.textContent = text;
    els.updateStatus.classList.toggle('error', Boolean(update.error));
    els.installUpdateBtn.hidden = !update.available;
    els.installUpdateBtn.disabled = update.downloading;
    els.checkUpdatesBtn.disabled = update.checking || update.downloading;

    els.updateBanner.hidden = !update.available;
    if (update.available && update.info) {
      els.updateBannerTitle.textContent =
        'Доступно обновление ' + (update.info.versionName || '');
    }
  }

  async function checkUpdates(manual) {
    if (!hasNativeBridge) {
      if (manual) showToast('Обновления доступны только в приложении', 'error');
      return;
    }
    if (state.update.checking || state.update.downloading) return;
    state.update.checking = true;
    state.update.error = '';
    renderUpdate();
    try {
      const info = await updateRequest();
      state.update.checked = true;
      state.update.available = Boolean(info.available);
      state.update.info = info.available ? info : null;
      saveUpdateCheckTime();
      if (manual) {
        if (info.available) {
          showToast('Доступно обновление ' + (info.versionName || ''), '', 3500);
        } else {
          showToast('У вас последняя версия ' + (info.currentVersionName || state.currentVersion));
        }
      }
    } catch (error) {
      state.update.error = error.message || 'Не удалось проверить обновления';
      if (manual) showToast(state.update.error, 'error', 4500);
    } finally {
      state.update.checking = false;
      renderUpdate();
    }
  }

  async function installUpdate() {
    if (!state.update.available || !state.update.info) {
      showToast('Сначала проверьте обновления', 'error');
      return;
    }
    if (state.update.downloading) return;
    state.update.downloading = true;
    state.update.error = '';
    renderUpdate();
    try {
      const message = await downloadRequest(state.update.info.versionName || '');
      showToast(message || 'Установщик открыт', '', 4500);
    } catch (error) {
      state.update.error = error.message || 'Не удалось скачать обновление';
      showToast(state.update.error, 'error', 6000);
    } finally {
      state.update.downloading = false;
      renderUpdate();
    }
  }

  // ------------------------------------------------------------------
  // Настройки: открытие, поиск, сохранение
  // ------------------------------------------------------------------

  function openSettings() {
    fillSettingsForm(state.settings);
    els.discoverResults.innerHTML = '';
    updateNetworkNote();
    renderUpdate();
    showSheet(true);
  }

  function fillSettingsForm(settings) {
    els.ipInput.value = settings.ip || '';
    els.macInput.value = settings.mac || '';
    els.portInput.value = settings.port || 8765;
    els.tokenInput.value = settings.token || '';
  }

  function trapSheetFocus(event) {
    if (event.key !== 'Tab') return;
    const focusables = Array.from(
      els.settingsSheet.querySelectorAll(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
      )
    ).filter((element) => !element.hidden && element.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function showSheet(open) {
    state.sheetOpen = open;
    if (open) {
      els.sheetBackdrop.hidden = false;
      els.settingsSheet.hidden = false;
      requestAnimationFrame(() => {
        els.sheetBackdrop.classList.add('show');
        els.settingsSheet.classList.add('show');
      });
      els.closeSettings.focus({ preventScroll: true });
    } else {
      els.sheetBackdrop.classList.remove('show');
      els.settingsSheet.classList.remove('show');
      setTimeout(() => {
        if (!state.sheetOpen) {
          els.sheetBackdrop.hidden = true;
          els.settingsSheet.hidden = true;
          if (!state.appsOpen && !state.hotkeysOpen) {
            els.settingsBtn.focus({ preventScroll: true });
          }
        }
      }, 340);
    }
  }

  function saveSettingsFromForm() {
    const ip = els.ipInput.value.trim();
    const macRaw = els.macInput.value.trim();
    const mac = macRaw ? normalizeMac(macRaw) : '';
    const port = Number(els.portInput.value.trim());
    const token = els.tokenInput.value.trim();

    if (!isValidHost(ip)) {
      showToast('Проверьте адрес ПК', 'error');
      els.ipInput.focus();
      return;
    }
    if (macRaw && !mac) {
      showToast('Проверьте MAC-адрес', 'error');
      els.macInput.focus();
      return;
    }
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      showToast('Проверьте порт', 'error');
      els.portInput.focus();
      return;
    }
    if (!token) {
      showToast('Введите токен доступа', 'error');
      els.tokenInput.focus();
      return;
    }

    const lastIp = isValidIp(ip) ? ip : state.settings.lastIp || '';
    state.activeIp = '';
    saveSettings({ ip, mac, port, token, name: state.settings.name || '', lastIp });
    stopBootWatch();
    state.lastError = '';
    showSheet(false);
    showToast('Настройки сохранены');
    refreshStatus();
  }

  async function testConnection() {
    const candidate = {
      ip: els.ipInput.value.trim(),
      port: Number(els.portInput.value.trim()) || 8765,
      token: els.tokenInput.value.trim(),
    };
    if (!isValidHost(candidate.ip) || !candidate.token) {
      showToast('Введите адрес ПК и токен', 'error');
      return;
    }

    els.testBtn.disabled = true;
    els.testBtn.textContent = 'Проверяю…';
    try {
      let data;
      let usedIp = candidate.ip;
      try {
        data = await apiRequest(candidate, '/status');
      } catch (error) {
        if (state.settings.lastIp && state.settings.lastIp !== candidate.ip) {
          data = await apiRequest({ ...candidate, ip: state.settings.lastIp }, '/status');
          usedIp = state.settings.lastIp;
        } else {
          throw error;
        }
      }
      showToast('Связь есть: ' + (data.hostname || usedIp));
      if (!els.macInput.value.trim() && data.mac) {
        els.macInput.value = normalizeMac(data.mac) || data.mac;
      }
    } catch (error) {
      showToast(error.message || 'ПК не отвечает', 'error', 4500);
    } finally {
      els.testBtn.disabled = false;
      els.testBtn.textContent = 'Проверить подключение';
    }
  }

  async function discover() {
    if (!hasNativeBridge) {
      showToast('Поиск работает только в приложении', 'error');
      return;
    }

    els.discoverBtn.disabled = true;
    const original = els.discoverBtn.innerHTML;
    els.discoverBtn.textContent = 'Ищу ПК в сети…';
    els.discoverResults.innerHTML = '';

    try {
      const found = await discoverRequest();
      if (!Array.isArray(found) || found.length === 0) {
        els.discoverResults.innerHTML =
          '<p class="discover-empty">ПК не найден. Проверьте, что агент запущен на компьютере, и повторите поиск.</p>';
        return;
      }

      found.forEach((item, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'discover-item';
        const name = item.name || 'ПК';
        const ip = item.ip || '';
        button.innerHTML =
          '<span class="discover-name">' +
          escapeHtml(name) +
          '</span><span class="discover-ip">' +
          escapeHtml(ip) +
          '</span>';
        button.addEventListener('click', () => {
          els.ipInput.value = ip;
          if (item.mac) els.macInput.value = normalizeMac(item.mac) || item.mac;
          if (item.port) els.portInput.value = item.port;
          state.settings.name = name;
          els.discoverResults
            .querySelectorAll('.discover-item')
            .forEach((element) => element.classList.remove('selected'));
          button.classList.add('selected');
          showToast('Выбран ' + name);
        });
        els.discoverResults.appendChild(button);
        if (index === 0) button.click();
      });
    } catch (error) {
      els.discoverResults.innerHTML =
        '<p class="discover-empty">' +
        escapeHtml(error.message || 'Не удалось выполнить поиск') +
        '</p>';
    } finally {
      els.discoverBtn.disabled = false;
      els.discoverBtn.innerHTML = original;
    }
  }

  // ------------------------------------------------------------------
  // Вспомогательное
  // ------------------------------------------------------------------

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (character) => {
      switch (character) {
        case '&':
          return '&amp;';
        case '<':
          return '&lt;';
        case '>':
          return '&gt;';
        case '"':
          return '&quot;';
        default:
          return '&#39;';
      }
    });
  }

  function showToast(message, type = '', duration = 3000) {
    if (!els.toast) return;
    els.toast.textContent = message;
    els.toast.className = 'toast show' + (type === 'error' ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.className = 'toast';
    }, duration);
  }

  function vibrate(milliseconds) {
    try {
      Bridge.vibrate(milliseconds);
    } catch (error) {
      // Вибрация не критична.
    }
  }

  // ------------------------------------------------------------------
  // Инициализация
  // ------------------------------------------------------------------

  function cacheElements() {
    const ids = [
      'statusDot',
      'statusText',
      'refreshBtn',
      'pcName',
      'pcMeta',
      'pcBadge',
      'netHint',
      'sessionHint',
      'powerBtn',
      'powerLabel',
      'powerHint',
      'shutdownStatus',
      'shutdownStatusText',
      'settingsBtn',
      'sheetBackdrop',
      'settingsSheet',
      'closeSettings',
      'discoverBtn',
      'discoverResults',
      'ipInput',
      'macInput',
      'portInput',
      'tokenInput',
      'testBtn',
      'networkNote',
      'saveSettings',
      'modalBackdrop',
      'confirmModal',
      'confirmIcon',
      'confirmTitle',
      'confirmText',
      'shutdownTimer',
      'shutdownMinutes',
      'shutdownTimerNote',
      'cancelConfirm',
      'okConfirm',
      'toast',
      'appVersion',
      'screenshotBtn',
      'monitorBtn',
      'monitorSub',
      'monitorIconOn',
      'monitorIconOff',
      'appsBtn',
      'hotkeysBtn',
      'filesBtn',
      'filesBackdrop',
      'filesSheet',
      'closeFiles',
      'filesSubtitle',
      'filesRoots',
      'filesPath',
      'filesList',
      'filesUp',
      'filesRefresh',
      'filesUpload',
      'filesShowHidden',
      'filesUploadBox',
      'filesUploadName',
      'filesUploadMeta',
      'filesUploadSend',
      'filesUploadCancel',
      'filesProgress',
      'filesProgressText',
      'filesProgressBar',
      'filesProgressCancel',
      'filesResult',
      'filesResultText',
      'filesResultOpen',
      'muteBtn',
      'warpPanel',
      'warpState',
      'warpToggle',
      'warpModeSelect',
      'btState',
      'btCheckedAt',
      'btRefresh',
      'btOpen',
      'btClose',
      'shotBackdrop',
      'shotModal',
      'shotImage',
      'shotLoader',
      'shotMeta',
      'shotClose',
      'shotRefresh',
      'shotMonitorOff',
      'shotFrame',
      'shotZoomBar',
      'shotZoomOut',
      'shotZoomIn',
      'shotZoomReset',
      'shotZoomLevel',
      'remoteBtn',
      'remoteModal',
      'remoteClose',
      'remoteStatus',
      'remoteLiveDot',
      'remoteScroll',
      'remoteFrame',
      'remoteCanvas',
      'remoteCursor',
      'remoteBadge',
      'remoteLoader',
      'remoteLoaderText',
      'remoteLoaderSub',
      'remoteLeft',
      'remoteRight',
      'remoteDouble',
      'remoteScrollUp',
      'remoteScrollDown',
      'remoteRefresh',
      'remoteText',
      'remoteSendText',
      'remoteKeys',
      'remoteHotkeys',
      'appsBackdrop',
      'appsSheet',
      'closeApps',
      'appsSearch',
      'appsRefresh',
      'appsList',
      'hotkeysBackdrop',
      'hotkeysSheet',
      'closeHotkeys',
      'hotkeyName',
      'hotkeyCombo',
      'addHotkey',
      'cancelHotkeyEdit',
      'resetHotkeys',
      'hotkeysList',
      'updateBanner',
      'updateBannerTitle',
      'currentVersion',
      'updateStatus',
      'checkUpdatesBtn',
      'installUpdateBtn',
      'updateBox',
    ];
    ids.forEach((id) => {
      els[id] = document.getElementById(id);
    });
  }

  function bindEvents() {
    els.settingsBtn.addEventListener('click', openSettings);
    els.closeSettings.addEventListener('click', () => showSheet(false));
    els.sheetBackdrop.addEventListener('click', () => showSheet(false));
    els.settingsSheet.addEventListener('keydown', trapSheetFocus);
    els.saveSettings.addEventListener('click', saveSettingsFromForm);
    els.testBtn.addEventListener('click', testConnection);
    els.discoverBtn.addEventListener('click', discover);
    els.refreshBtn.addEventListener('click', () => refreshStatus());
    els.powerBtn.addEventListener('click', handlePower);
    els.cancelConfirm.addEventListener('click', hideConfirm);
    els.modalBackdrop.addEventListener('click', hideConfirm);
    els.okConfirm.addEventListener('click', () => {
      const action = state.pendingAction;
      hideConfirm();
      if (action) runAction(action);
    });

    document.querySelectorAll('[data-action]').forEach((button) => {
      button.addEventListener('click', () => {
        const action = button.dataset.action;
        if (action === 'lock') {
          runAction('lock');
          return;
        }
        openConfirm(action);
      });
    });

    document.querySelectorAll('[data-volume]').forEach((button) => {
      button.addEventListener('click', () => sendVolume(Number(button.dataset.volume) || 1));
    });
    document.querySelectorAll('[data-media]').forEach((button) => {
      button.addEventListener('click', () => sendMedia(button.dataset.media));
    });
    els.muteBtn.addEventListener('click', toggleMute);

    els.screenshotBtn.addEventListener('click', openScreenshot);
    els.monitorBtn.addEventListener('click', toggleMonitor);
    els.appsBtn.addEventListener('click', openAppsSheet);
    els.hotkeysBtn.addEventListener('click', openHotkeysSheet);

    els.shotClose.addEventListener('click', closeScreenshot);
    els.shotBackdrop.addEventListener('click', closeScreenshot);
    els.shotRefresh.addEventListener('click', loadScreenshot);
    els.shotMonitorOff.addEventListener('click', toggleMonitor);
    els.shotFrame.addEventListener('pointerdown', onShotPointerDown);
    els.shotFrame.addEventListener('pointermove', onShotPointerMove);
    els.shotFrame.addEventListener('pointerup', (event) => onShotPointerEnd(event, false));
    els.shotFrame.addEventListener('pointercancel', (event) => onShotPointerEnd(event, true));
    els.shotFrame.addEventListener('wheel', onShotWheel, { passive: false });
    els.shotImage.addEventListener('load', onShotImageLoad);
    els.shotImage.addEventListener('error', () => {
      if (!state.shotOpen) return;
      els.shotLoader.hidden = true;
      els.shotZoomBar.hidden = true;
      els.shotMeta.textContent = 'Не удалось показать снимок';
    });
    els.shotZoomIn.addEventListener('click', () => {
      shotZoomCenter(1.5);
      vibrate(8);
    });
    els.shotZoomOut.addEventListener('click', () => {
      shotZoomCenter(1 / 1.5);
      vibrate(8);
    });
    els.shotZoomReset.addEventListener('click', () => {
      shotReset();
      vibrate(8);
    });

    els.remoteBtn.addEventListener('click', openRemoteControl);
    els.remoteClose.addEventListener('click', closeRemoteControl);
    els.remoteRefresh.addEventListener('click', () => {
      if (!state.remote.open) return;
      remoteStartStream();
      vibrate(8);
    });
    els.remoteLeft.addEventListener('click', () => remoteSendClick('left', 1));
    els.remoteRight.addEventListener('click', () => remoteSendClick('right', 1));
    els.remoteDouble.addEventListener('click', () => remoteSendClick('left', 2));
    els.remoteScrollUp.addEventListener('click', () => remoteSendScroll(360, 0));
    els.remoteScrollDown.addEventListener('click', () => remoteSendScroll(-360, 0));
    els.remoteSendText.addEventListener('click', remoteSendTextFromInput);
    els.remoteText.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      if (els.remoteText.value) remoteSendTextFromInput();
      else remoteSendKey('enter');
    });
    els.remoteKeys.addEventListener('click', (event) => {
      const button = event.target.closest('[data-remote-key]');
      if (!button || button.disabled) return;
      remoteSendKey(button.dataset.remoteKey);
    });
    els.remoteHotkeys.addEventListener('click', (event) => {
      const button = event.target.closest('[data-remote-hotkey-id]');
      if (!button || button.disabled) return;
      const hotkey = state.hotkeys.find((item) => item.id === button.dataset.remoteHotkeyId);
      if (hotkey) remoteSendCombo(hotkey.combo);
    });
    els.remoteCanvas.addEventListener('pointerdown', onRemotePointerDown);
    els.remoteCanvas.addEventListener('pointermove', onRemotePointerMove);
    els.remoteCanvas.addEventListener('pointerup', (event) => onRemotePointerEnd(event, false));
    els.remoteCanvas.addEventListener('pointercancel', (event) => onRemotePointerEnd(event, true));
    els.remoteFrame.addEventListener('wheel', onRemoteWheel, { passive: false });
    els.remoteFrame.addEventListener('contextmenu', (event) => event.preventDefault());

    els.shutdownStatus.addEventListener('click', () => openConfirm('abort'));
    document.querySelectorAll('[data-delay]').forEach((button) => {
      button.addEventListener('click', () => {
        selectShutdownDelay(Number(button.dataset.delay) || 0);
        vibrate(8);
      });
    });
    els.shutdownMinutes.addEventListener('input', () => {
      const minutes = Math.max(0, Math.min(1440, Math.floor(Number(els.shutdownMinutes.value) || 0)));
      state.shutdownChoice = minutes * 60;
      document.querySelectorAll('[data-delay]').forEach((button) => {
        button.classList.remove('is-active');
      });
      updateShutdownConfirm();
    });
    els.shutdownMinutes.addEventListener('blur', () => {
      if (!els.shutdownMinutes.value) return;
      const minutes = Math.max(1, Math.min(1440, Math.floor(Number(els.shutdownMinutes.value) || 1)));
      els.shutdownMinutes.value = String(minutes);
      state.shutdownChoice = minutes * 60;
      updateShutdownConfirm();
    });

    els.closeApps.addEventListener('click', closeAppsSheet);
    els.appsBackdrop.addEventListener('click', closeAppsSheet);
    els.appsRefresh.addEventListener('click', () => loadApps(true));
    els.appsSearch.addEventListener('input', () => {
      clearTimeout(appsSearchTimer);
      appsSearchTimer = setTimeout(() => loadApps(false), 320);
    });
    els.appsSearch.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        loadApps(false);
      }
    });
    els.appsList.addEventListener('click', (event) => {
      const item = event.target.closest('[data-app-id]');
      if (item) launchApp(item.dataset.appId);
    });

    els.closeHotkeys.addEventListener('click', closeHotkeysSheet);
    els.hotkeysBackdrop.addEventListener('click', closeHotkeysSheet);
    els.addHotkey.addEventListener('click', saveHotkeyForm);
    els.cancelHotkeyEdit.addEventListener('click', resetHotkeyForm);
    els.resetHotkeys.addEventListener('click', () => {
      state.hotkeys = DEFAULT_HOTKEYS.map((item) => ({ ...item }));
      saveHotkeys();
      renderHotkeys();
      resetHotkeyForm();
      showToast('Список сочетаний восстановлен');
    });
    els.hotkeysList.addEventListener('click', (event) => {
      const item = event.target.closest('[data-hotkey-id]');
      if (!item) return;
      const id = item.dataset.hotkeyId;
      const actionButton = event.target.closest('[data-hotkey-act]');
      const action = actionButton ? actionButton.dataset.hotkeyAct : 'run';
      if (action === 'edit') editHotkey(id);
      else if (action === 'del') {
        state.hotkeys = state.hotkeys.filter((hotkey) => hotkey.id !== id);
        saveHotkeys();
        renderHotkeys();
        if (state.editingHotkey === id) resetHotkeyForm();
        showToast('Сочетание удалено');
      } else {
        runHotkey(id);
      }
    });
    els.hotkeyCombo.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        saveHotkeyForm();
      }
    });

    els.filesBtn.addEventListener('click', openFilesSheet);
    els.closeFiles.addEventListener('click', closeFilesSheet);
    els.filesBackdrop.addEventListener('click', closeFilesSheet);
    els.filesUp.addEventListener('click', () => {
      if (state.files.parent) loadFiles(state.files.parent);
    });
    els.filesRefresh.addEventListener('click', () => loadFiles(state.files.path, { keepPath: true }));
    els.filesUpload.addEventListener('click', choosePhoneFile);
    els.filesUploadSend.addEventListener('click', sendSelectedFile);
    els.filesUploadCancel.addEventListener('click', () => {
      state.files.selected = null;
      renderFiles();
    });
    els.filesProgressCancel.addEventListener('click', cancelFileTransfer);
    els.filesResultOpen.addEventListener('click', openDownloadedFile);
    els.filesShowHidden.addEventListener('change', () => {
      state.files.showHidden = Boolean(els.filesShowHidden.checked);
      renderFiles();
    });
    els.filesRoots.addEventListener('click', (event) => {
      const item = event.target.closest('[data-files-root]');
      if (item) loadFiles(item.dataset.filesRoot);
    });
    els.filesList.addEventListener('click', (event) => {
      const item = event.target.closest('[data-file-path]');
      if (!item) return;
      const path = item.dataset.filePath;
      if (item.dataset.fileDir === '1') {
        loadFiles(path);
        return;
      }
      const entry = state.files.entries.find((file) => file.path === path);
      downloadFile(entry || { path, name: fileBaseName(path), size: 0 });
    });

    els.btRefresh.addEventListener('click', () => refreshBt(true));
    els.btOpen.addEventListener('click', () => btAction('open'));
    els.btClose.addEventListener('click', () => btAction('close'));
    els.warpToggle.addEventListener('change', toggleWarp);
    if (els.warpModeSelect) {
      els.warpModeSelect.addEventListener('change', () => setWarpMode(els.warpModeSelect.value));
    }

    els.updateBanner.addEventListener('click', () => {
      openSettings();
      setTimeout(() => {
        if (els.updateBox) els.updateBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 400);
    });
    els.checkUpdatesBtn.addEventListener('click', () => checkUpdates(true));
    els.installUpdateBtn.addEventListener('click', installUpdate);

    [els.ipInput, els.macInput, els.portInput, els.tokenInput].forEach((input) => {
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          saveSettingsFromForm();
        }
      });
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.appVisible && state.settings.ip && state.settings.token) {
        refreshStatus({ silent: true });
        refreshMonitorState({ silent: true });
        refreshWarp({ silent: true });
      }
    });
  }

  window.__onAppResume = () => {
    state.appVisible = true;
    refreshNetworkInfo();
    if (state.settings.ip && state.settings.token) {
      refreshStatus({ silent: true });
      refreshMonitorState({ silent: true });
      refreshWarp({ silent: true });
    }
  };

  window.__onAppPause = () => {
    state.appVisible = false;
    if (state.remote.open) closeRemoteControl();
  };

  window.__androidBack = () => {
    if (state.remote.open) {
      closeRemoteControl();
      return true;
    }
    if (state.shotOpen) {
      closeScreenshot();
      return true;
    }
    if (state.confirmOpen) {
      hideConfirm();
      return true;
    }
    if (state.files.open) {
      closeFilesSheet();
      return true;
    }
    if (state.appsOpen) {
      closeAppsSheet();
      return true;
    }
    if (state.hotkeysOpen) {
      closeHotkeysSheet();
      return true;
    }
    if (state.sheetOpen) {
      showSheet(false);
      return true;
    }
    return false;
  };

  function init() {
    cacheElements();
    bindEvents();
    refreshNetworkInfo();
    renderShutdownTimer();

    try {
      state.currentVersion = Bridge.getVersion() || '1.1.9';
      state.currentVersionCode = Number(Bridge.getVersionCode() || 0) || 0;
      els.appVersion.textContent = state.currentVersion;
    } catch (error) {
      // Версия не критична.
    }
    renderUpdate();

    if (state.settings.ip && state.settings.token) {
      refreshStatus();
    } else {
      render();
      setTimeout(openSettings, 450);
    }

    state.pollTimer = setInterval(() => {
      if (!state.appVisible || document.hidden || state.busy) return;
      refreshStatus({ silent: true });
      refreshMonitorState({ silent: true });
      refreshWarp({ silent: true });
    }, 10000);

    setInterval(() => {
      if (!state.shutdown.at) return;
      if (state.shutdown.at <= Date.now()) {
        state.shutdown = { at: 0, seconds: 0 };
        saveShutdown();
        renderShutdownTimer();
        return;
      }
      renderShutdownTimer();
    }, 1000);

    if (hasNativeBridge && Date.now() - loadUpdateCheckTime() > 6 * 60 * 60 * 1000) {
      setTimeout(() => checkUpdates(false), 2200);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
