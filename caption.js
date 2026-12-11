const captionBody = document.getElementById('captionBody');
const langPill = document.getElementById('langPill');
const btnFontDown = document.getElementById('btnFontDown');
const btnFontUp = document.getElementById('btnFontUp');
const btnClear = document.getElementById('btnClear');
const btnClose = document.getElementById('btnClose');

let fontSize = 16;
const MAX_ITEMS = 6;
const items = [];

function applyFontSize() {
  document.documentElement.style.setProperty('--base-size', `${fontSize}px`);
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

btnFontDown.addEventListener('click', () => {
  fontSize = Math.max(12, fontSize - 2);
  applyFontSize();
});

btnFontUp.addEventListener('click', () => {
  fontSize = Math.min(28, fontSize + 2);
  applyFontSize();
});

btnClear.addEventListener('click', () => {
  items.length = 0;
  renderItems();
});

btnClose.addEventListener('click', () => {
  window.recorderAPI.hideCaptionWindow();
});

window.recorderAPI.onCaptionUpdate((payload) => {
  const { timestamp, original, translated, translating, showOriginal, targetLang } = payload;
  langPill.textContent = translated || translating ? `Dịch → ${(targetLang || 'vi').toUpperCase()}` : 'Lời gốc';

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

applyFontSize();
