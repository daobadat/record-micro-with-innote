const captionBody = document.getElementById('captionBody');
const langPill = document.getElementById('langPill');
const opacityRange = document.getElementById('opacityRange');
const opacityVal = document.getElementById('opacityVal');
const colorPicker = document.getElementById('colorPicker');
const fontSizeVal = document.getElementById('fontSizeVal');
const btnFontDown = document.getElementById('btnFontDown');
const btnFontUp = document.getElementById('btnFontUp');
const btnClear = document.getElementById('btnClear');
const btnClose = document.getElementById('btnClose');

let fontSize = 16;
let bgOpacity = 0.88;
let textColor = '#f8fafc';
const MAX_ITEMS = 6;
const items = [];

function applyAppearance() {
  const root = document.documentElement;
  root.style.setProperty('--base-size', `${fontSize}px`);
  root.style.setProperty('--bg-alpha', String(bgOpacity));
  root.style.setProperty('--bar-alpha', String(Math.max(0.15, bgOpacity * 0.85)));
  root.style.setProperty('--border-alpha', String(bgOpacity < 0.15 ? 0.1 : 0.25));
  root.style.setProperty('--text-color', textColor);

  fontSizeVal.textContent = `${fontSize}px`;
  opacityRange.value = String(Math.round(bgOpacity * 100));
  opacityVal.textContent = `${Math.round(bgOpacity * 100)}%`;
  colorPicker.value = textColor;
}

function saveAppearance() {
  window.recorderAPI.setConfig({
    captionBgOpacity: bgOpacity,
    captionTextColor: textColor,
    captionFontSize: fontSize,
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderItems() {
  if (items.length === 0) {
    captionBody.innerHTML = '<div class="caption-empty">Đang chờ lời thoại từ cuộc họp...</div>';
    return;
  }

  captionBody.innerHTML = items
    .map((item) => {
      const origHtml =
        item.showOriginal || (!item.translated && !item.translating)
          ? `<div class="line-original">[${escapeHtml(item.timestamp)}] ${escapeHtml(item.original)}</div>`
          : '';
      let transHtml = '';
      if (item.translating) {
        transHtml = '<div class="line-translating">Đang dịch...</div>';
      } else if (item.translated) {
        transHtml = `<div class="line-translated">${escapeHtml(item.translated)}</div>`;
      }
      return `<div class="caption-item">${origHtml}${transHtml}</div>`;
    })
    .join('');

  captionBody.scrollTop = captionBody.scrollHeight;
}

opacityRange.addEventListener('input', () => {
  bgOpacity = Math.max(0, Math.min(0.95, Number(opacityRange.value) / 100));
  applyAppearance();
  saveAppearance();
});

colorPicker.addEventListener('input', () => {
  textColor = colorPicker.value || '#f8fafc';
  applyAppearance();
  saveAppearance();
});

btnFontDown.addEventListener('click', () => {
  fontSize = Math.max(12, fontSize - 2);
  applyAppearance();
  saveAppearance();
});

btnFontUp.addEventListener('click', () => {
  fontSize = Math.min(34, fontSize + 2);
  applyAppearance();
  saveAppearance();
});

btnClear.addEventListener('click', () => {
  items.length = 0;
  renderItems();
});

btnClose.addEventListener('click', () => {
  window.recorderAPI.hideCaptionWindow();
});

window.recorderAPI.onCaptionUpdate((payload) => {
  const { timestamp, original, translated, translating, showOriginal, sourceLang, targetLang } = payload;
  const src = (sourceLang || 'vi').slice(0, 4).toUpperCase();
  const dst = (targetLang || 'en').toUpperCase();
  langPill.textContent = translated || translating ? `${src} → ${dst}` : src;

  const existingIdx = items.findIndex(
    (x) => x.timestamp === timestamp && x.original === original
  );
  if (existingIdx >= 0) {
    items[existingIdx] = { timestamp, original, translated, translating, showOriginal };
  } else {
    items.push({ timestamp, original, translated, translating, showOriginal });
    if (items.length > MAX_ITEMS) {
      items.shift();
    }
  }
  renderItems();
});

async function initCaption() {
  try {
    const cfg = await window.recorderAPI.getConfig();
    if (typeof cfg.captionBgOpacity === 'number') {
      bgOpacity = Math.max(0, Math.min(0.95, cfg.captionBgOpacity));
    }
    if (cfg.captionTextColor) {
      textColor = cfg.captionTextColor;
    }
    if (typeof cfg.captionFontSize === 'number') {
      fontSize = Math.max(12, Math.min(34, cfg.captionFontSize));
    }
  } catch {
    // use defaults
  }
  applyAppearance();
}

initCaption();
